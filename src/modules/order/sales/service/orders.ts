// Xem đơn (Documents/21 §19.1): danh sách có giai đoạn, cờ suy ra; chi tiết kèm dòng, kiện, lịch sử.
import { Decimal } from 'decimal.js';
import { findAccountSummaries, getStatusHistory } from '../../../core/index.ts';
import { getVariants } from '../../../product/index.ts';
import { findPackagesOfOrders, type PackageOrderRef, packageVariantsOf, type PackageViewRow, toPackageSummary } from '../../fulfillment/index.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import type { MarketplaceReturns } from './marketplace-returns.ts';
import { policyOf, returnPoliciesFor } from './return-policy.ts';
import type { ModuleContext } from '../../../../shared/module.ts';
import { isUuid } from '../../../../shared/uuid.ts';
import {
  cancelInitiatorsOf,
  codUnconfirmed,
  completionBlocker,
  lastDeliveredAt,
  type OrderFlag,
  type OrderStage,
  type PaymentStatus,
  type ReturnPolicy,
  returnWindowEndsAt,
  shipByFlag,
  stageOf,
} from '../domain/order.ts';
import {
  findOrder,
  findOrderLines,
  findOrderPage,
  lineFacts,
  type OrderFilter,
  type OrderLineRow,
  type OrderViewRow,
  openReturnCounts,
} from '../repository/order-views.ts';

export interface ShopRef {
  shopName: string;
  platform: string;
}

/** Thao tác đơn trên sàn của channel; gọi ngoài giao dịch, lỗi sàn đã là `AppError`. */
export interface MarketplaceOrders {
  cancelReasons(companyId: string, shopId: string, externalOrderId: string, lineIds: readonly string[]): Promise<{ id: string; label: string }[]>;
  cancel(companyId: string, shopId: string, externalOrderId: string, lineIds: readonly string[], reasonId: string): Promise<void>;
  /** `rejectReasonId`: lý do từ chối của sàn (#227); sàn bắt buộc mà thiếu thì 422 `errors.rejectReasonId`. */
  decideCancel(companyId: string, shopId: string, externalOrderId: string, accept: boolean, rejectReasonId?: string): Promise<void>;
  /** Lý do từ chối yêu cầu huỷ sàn cho phép (#227); sàn không có thì rỗng. */
  cancelRejectReasons(companyId: string, shopId: string, externalOrderId: string): Promise<{ id: string; label: string }[]>;
}

/** Hàm module lớp trên tiêm qua `src/wiring.ts`: tên gian hàng, thao tác đơn trên sàn của channel. */
export interface SalesContext extends ModuleContext {
  readonly shopsOf?: (ids: readonly string[]) => Promise<Map<string, ShopRef>>;
  readonly marketplaceOrders?: MarketplaceOrders;
  /** Thao tác yêu cầu trả trên sàn (#202). */
  readonly marketplaceReturns?: MarketplaceReturns;
  /** Trạng thái thanh toán theo sổ tiền của finance (#234); đơn finance chưa có dòng là `none`. */
  readonly paymentStatusOf?: (orderIds: readonly string[]) => Promise<Map<string, PaymentStatus>>;
  /** Chính sách hạn trả của gian hàng (#236); gian hàng không thấy thì vắng, sales điền mặc định 7 ngày. */
  readonly returnPoliciesOf?: (shopIds: readonly string[]) => Promise<Map<string, ReturnPolicy>>;
}

const toInt = (money: string | null) => (money === null ? 0 : new Decimal(money).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toNumber());
const isoOrNull = (d: Date | null) => d?.toISOString() ?? null;
const intOrNull = (money: string | null) => (money === null ? null : toInt(money));

type StoredAddress = { name: string; phone: string; address: string; ward?: string | null; postCode?: string | null } | null;

/** Nhãn thuộc tính của biến thể trong app ("Đỏ / M"), theo id. */
export async function variantLabels(variantIds: (string | null)[]): Promise<Map<string, string>> {
  const ids = [...new Set(variantIds.filter((id): id is string => id !== null))];
  if (!ids.length) return new Map();
  return new Map((await getVariants(ids)).map((v) => [v.id, v.attributes.map((a) => a.value).join(' / ')]));
}

/** Thuộc tính sàn trả (`variation`), không có thì của biến thể đã ghép (#260). */
const attributesOf = (l: Pick<OrderLineRow, 'attributesLabel' | 'variantId'>, labels: Map<string, string>) =>
  l.attributesLabel ?? (l.variantId ? (labels.get(l.variantId) ?? '') : '');

interface Facts {
  packages: PackageViewRow[];
  lineCount: number;
  totalQty: number;
  unmapped: boolean;
  first: OrderLineRow | null;
  openReturns: number;
  paymentStatus: PaymentStatus;
}

async function factsOf(ctx: SalesContext, orderIds: string[]): Promise<Map<string, Facts>> {
  const [packages, lines, returns, payments] = await Promise.all([
    findPackagesOfOrders(orderIds),
    lineFacts(orderIds),
    openReturnCounts(orderIds),
    // Thiếu `paymentStatusOf` (ctx dựng tay trong test) thì mọi đơn là `none`; `AppContext` khai Required nên app thật luôn có.
    ctx.paymentStatusOf && orderIds.length ? ctx.paymentStatusOf(orderIds) : new Map<string, PaymentStatus>(),
  ]);
  return new Map(
    orderIds.map((id) => [
      id,
      {
        packages: packages.filter((p) => p.orderId === id),
        lineCount: lines.get(id)?.lineCount ?? 0,
        totalQty: lines.get(id)?.totalQty ?? 0,
        unmapped: lines.get(id)?.unmapped ?? false,
        first: lines.get(id)?.first ?? null,
        openReturns: returns.get(id) ?? 0,
        paymentStatus: payments.get(id) ?? 'none',
      },
    ]),
  );
}

function flagsOf(o: OrderViewRow, f: Facts, now: number): OrderFlag[] {
  const statuses = f.packages.map((p) => p.status);
  const open = o.status === 'unpaid' || o.status === 'processing';
  const flags: OrderFlag[] = [];
  if (o.needsAttention) flags.push('needs_attention');
  if (f.unmapped) flags.push('unmapped_sku');
  if (o.cancelRequested) flags.push('cancel_requested');
  // Suy ra (`cancellingSql`): lệnh huỷ chờ sàn, hoặc còn kiện chờ mở vì món đã huỷ.
  if (o.cancelling) flags.push('cancelling');
  if (o.platformCancelled) flags.push('platform_cancelled');
  // Hạn bàn giao (#432): đơn sàn đã huỷ cả đơn (còn kiện chờ mở để huỷ) không phải giao nên không mang; đơn mới gửi lệnh
  // huỷ (`cancel_pending`) vẫn mang vì sàn có thể từ chối (review #546). Cùng điều kiện với `flagCondition`.
  const shipFlag = open && !o.platformCancelledAwaitingOpen ? shipByFlag({ shipBy: o.shipBy, startAt: o.placedAt ?? o.createdAt, packages: statuses, now }) : null;
  if (shipFlag) flags.push(shipFlag);
  if (f.openReturns > 0) flags.push('return_requested');
  if (o.shopDisconnected) flags.push('shop_disconnected');
  if (f.paymentStatus === 'mismatch') flags.push('payment_mismatch');
  return flags;
}

function stage(o: OrderViewRow, f: Facts, flags: OrderFlag[]): OrderStage {
  return stageOf({ status: o.status, source: o.source, paymentMethod: o.paymentMethod, flags, packages: f.packages.map((p) => p.status) });
}

function summary(o: OrderViewRow, f: Facts, shops: Map<string, ShopRef>, labels: Map<string, string>, now: number) {
  const flags = flagsOf(o, f, now);
  const live = f.packages.filter((p) => p.status !== 'cancelled');
  const shop = o.shopId ? shops.get(o.shopId) : undefined;
  return {
    id: o.id,
    code: o.code,
    source: o.source,
    shop: shop && o.shopId ? { id: o.shopId, ...shop } : null,
    customer: o.customer,
    status: o.status,
    display: { stage: stage(o, f, flags), delivered: live.filter((p) => p.status === 'delivered').length, packages: live.length },
    flags,
    outcome: o.outcome,
    rawMarketplaceStatus: o.rawMarketplaceStatus,
    paymentMethod: o.paymentMethod,
    paymentStatus: f.paymentStatus,
    platformPaymentMethod: o.platformPaymentMethod,
    externalOrderId: o.externalOrderId,
    recipientName: o.source === 'marketplace' && !o.customer ? (o.shippingAddress as StoredAddress)?.name || null : null,
    shipBy: isoOrNull(o.shipBy),
    total: toInt(o.total),
    lineCount: f.lineCount,
    totalQty: f.totalQty,
    itemsPreview: f.first && {
      productName: f.first.productName,
      attributesLabel: attributesOf(f.first, labels),
      thumbnailUrl: f.first.thumbnailUrl,
      quantity: f.first.quantity,
    },
    createdAt: o.createdAt.toISOString(),
    // Đơn sàn do sàn tạo; người lập đơn tay thêm cùng issue đơn tay (#105 A6).
    createdBy: null,
    version: o.version,
  };
}

/** Thông tin đơn cho `PackageSummary` của fulfillment (khách, SKU, tên sản phẩm, nhãn biến thể theo dòng đơn). */
export function packageOrderRef(o: OrderViewRow, lines: readonly OrderLineRow[], labels: Map<string, string>): PackageOrderRef {
  return {
    id: o.id,
    code: o.code,
    status: o.status,
    source: o.source,
    shopId: o.shopId,
    customerName: (o.shippingAddress as StoredAddress)?.name ?? o.customer?.name ?? null,
    paymentMethod: o.paymentMethod,
    cancelling: o.cancelling,
    platformCancelled: o.platformCancelled,
    cancelRequested: o.cancelRequested,
    lines: new Map(
      lines
        .filter((l) => l.orderId === o.id)
        .map((l) => [
          l.id,
          { sku: l.sku ?? l.externalSku ?? '', productName: l.productName, attributesLabel: attributesOf(l, labels), externalSku: l.externalSku },
        ]),
    ),
  };
}

const shopsOf = (ctx: SalesContext, ids: (string | null)[]) => {
  const unique = [...new Set(ids.filter((id): id is string => id !== null))];
  return ctx.shopsOf && unique.length ? ctx.shopsOf(unique) : Promise.resolve(new Map<string, ShopRef>());
};

/** Lọc theo giai đoạn suy từ kiện phải tính trong bộ nhớ: chỉ xét chừng này đơn chưa dừng mới nhất. */
const DERIVED_SCAN = 1000;

export async function listOrders(
  ctx: SalesContext,
  q: Omit<OrderFilter, 'flag' | 'openOnly'> & {
    page: number;
    pageSize: number;
    stage?: OrderStage | undefined;
    // `payment_mismatch` suy từ finance, không lọc ở đây (#234).
    flag?: Exclude<OrderFlag, 'payment_mismatch'> | undefined;
  },
) {
  const now = Date.now();
  const offset = (q.page - 1) * q.pageSize;
  // Giai đoạn `completed`, `cancelled` chính là trạng thái; còn lại chỉ có ở đơn chưa dừng.
  const stageIsStatus = q.stage === 'completed' || q.stage === 'cancelled';
  const derived = q.stage !== undefined && !stageIsStatus;
  if (stageIsStatus && q.status && q.status !== q.stage) return { items: [], total: 0, page: q.page, pageSize: q.pageSize };
  const filter: OrderFilter = {
    ...q,
    status: stageIsStatus ? (q.stage as 'completed' | 'cancelled') : q.status,
    openOnly: derived,
    // Cùng mốc với `flags` của từng đơn: `flag=due_soon|overdue` không lệch với cờ trả về.
    now: new Date(now),
  };

  const { rows, total } = derived ? await findOrderPage(filter, DERIVED_SCAN, 0) : await findOrderPage(filter, q.pageSize, offset);
  const facts = await factsOf(ctx, rows.map((r) => r.id));
  const [shops, labels] = await Promise.all([
    shopsOf(ctx, rows.map((r) => r.shopId)),
    variantLabels([...facts.values()].map((f) => (f.first && !f.first.attributesLabel ? f.first.variantId : null))),
  ]);
  const items = rows.map((r) => summary(r, facts.get(r.id)!, shops, labels, now));
  if (!derived) return { items, total, page: q.page, pageSize: q.pageSize };
  const matched = items.filter((s) => s.display.stage === q.stage);
  return { items: matched.slice(offset, offset + q.pageSize), total: matched.length, page: q.page, pageSize: q.pageSize };
}

const notFound = () => new AppError(404, 'not_found', 'Không tìm thấy đơn');

export async function getOrder(ctx: SalesContext, id: string) {
  if (!isUuid(id)) throw notFound();
  const o = await findOrder(id);
  if (!o) throw notFound();
  const open = o.status === 'processing';
  const [facts, lines, shops, history, policies] = await Promise.all([
    factsOf(ctx, [id]),
    findOrderLines([id]),
    shopsOf(ctx, [o.shopId]),
    getStatusHistory('orders', id),
    // Chỉ đơn đang xử lý tính hạn theo chính sách hiện hành: đơn khác không đọc channel, để channel lỗi không làm hỏng
    // chi tiết đơn đã dừng hay chưa trả (và các luồng gọi `getOrder` như huỷ đơn, tách kiện).
    open ? returnPoliciesFor(ctx, [o.shopId]) : new Map<string, ReturnPolicy>(),
  ]);
  const f = facts.get(id)!;
  const reporters = [...new Set(f.packages.flatMap((p) => (p.lostReportedBy ? [p.lostReportedBy] : [])))];
  const [labels, accounts, packageVariants] = await Promise.all([
    variantLabels(lines.map((l) => l.variantId)),
    // Tên người báo thất lạc của mọi kiện, một câu (spec #238 §5.3); đơn không có báo cáo thì không truy vấn.
    findAccountSummaries(reporters),
    // Biến thể app mà dòng kiện giữ (Documents/21 §19.2), một câu cho mọi kiện của đơn.
    packageVariantsOf(f.packages),
  ]);
  const names = new Map(accounts.map((a) => [a.id, a.fullName]));
  const now = Date.now();
  const base = summary(o, f, shops, labels, now);
  const lastDelivered = lastDeliveredAt(f.packages);
  // Đơn đã hoàn tất trả hạn đã lưu lúc hoàn tất, không tính lại theo cấu hình mới (#236 D12). Đơn chưa trả, đơn đã huỷ:
  // không có hạn (đơn đi qua cờ Đang huỷ có thể còn mốc sàn báo `CANCELLED` ghi lúc còn xử lý, #236 PR 2).
  const endsAt = open
    ? returnWindowEndsAt(policyOf(policies, o.shopId), lastDelivered, o.returnWindowEndsAt)
    : o.status === 'completed'
      ? o.returnWindowEndsAt
      : null;
  const blocker = open
    ? completionBlocker({
        packages: f.packages.map((p) => p.status),
        lastDeliveredAt: lastDelivered,
        returnWindowEndsAt: endsAt,
        openReturnRequests: f.openReturns,
        codUnconfirmed: codUnconfirmed(f.packages),
        now: Date.now(),
      })
    : null;
  const address = o.shippingAddress as StoredAddress;
  return {
    ...base,
    shippingAddress: address && {
      name: address.name,
      phone: address.phone,
      address: address.address,
      ward: address.ward ?? null,
      postCode: address.postCode ?? null,
    },
    subtotal: toInt(o.subtotal),
    shippingFee: toInt(o.shippingFee),
    shippingFeeOriginal: intOrNull(o.shippingFeeOriginal),
    shippingFeeDiscountSeller: intOrNull(o.shippingFeeDiscountSeller),
    shippingFeeDiscountPlatform: intOrNull(o.shippingFeeDiscountPlatform),
    note: '',
    buyerNote: o.buyerNote,
    cancelReason: o.cancelReason,
    cancelInitiators: cancelInitiatorsOf(lines),
    invoiceNumber: o.invoiceNumber,
    lines: lines.map((l) => ({
      id: l.id,
      variantId: l.variantId,
      untracked: l.stockUntracked,
      sku: l.sku ?? l.externalSku ?? '',
      productName: l.productName,
      attributesLabel: attributesOf(l, labels),
      quantity: l.quantity,
      cancelledQty: l.cancelledQty,
      cancelledAt: isoOrNull(l.cancelledAt),
      unitPrice: toInt(l.unitPrice),
      lineTotal: toInt(l.lineTotal),
      externalSku: l.externalSku,
      thumbnailUrl: l.thumbnailUrl,
      externalSkuId: l.externalSkuId,
      externalShopSku: l.externalShopSku,
      externalProductId: l.externalProductId,
      paidPrice: intOrNull(l.paidPrice),
      taxAmount: intOrNull(l.taxAmount),
      cancelReason: l.cancelReason,
      cancelReasonDetail: l.cancelReasonDetail,
      cancelInitiator: l.cancelInitiator,
      cancelKind: l.cancelKind,
      reverseOrderId: l.reverseOrderId,
      returnStatus: l.returnStatus,
    })),
    packages: f.packages.map((p) => toPackageSummary(p, packageOrderRef(o, lines, labels), base.shop, now, packageVariants, names)),
    returnWindowEndsAt: isoOrNull(endsAt),
    completionBlocker: blocker,
    statusHistory: history.map((h) => ({ ...h, at: h.at.toISOString() })),
  };
}
