// Đọc đơn cho danh sách, chi tiết (Documents/21 §19.1). Chạy trong `withCompany` của bên gọi.
import { and, count, desc, eq, exists, gte, ilike, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { getDb } from '../../../../shared/db/client.ts';
import { PRE_HANDOVER } from '../../fulfillment/index.ts';
import { DUE_SOON_PARTS } from '../domain/order.ts';
import { OPEN_RETURN_STATUSES } from '../domain/return.ts';
import { cancellingSql, platformCancelledAwaitingOpenSql, unmappedLine } from './orders.ts';
import { customers, orderLines, orders, returnRequests } from './schema.ts';

const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export interface OrderFilter {
  search?: string | undefined;
  status?: (typeof orders.$inferSelect)['status'] | undefined;
  source?: (typeof orders.$inferSelect)['source'] | undefined;
  shopId?: string | undefined;
  paymentMethod?: 'prepaid' | 'cod' | undefined;
  customerId?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
  /** Chỉ đơn chưa dừng (`unpaid`, `processing`). */
  openOnly?: boolean | undefined;
  /** Cờ lọc được bằng SQL: cờ lưu, `cancelling`, `unmapped_sku`, `return_requested`, `due_soon`, `overdue`. */
  flag?: SqlFlag | undefined;
  /** Mốc giờ của cờ hạn bàn giao, cùng mốc service dùng tính `flags`; vắng thì giờ hiện tại. */
  now?: Date | undefined;
}

export type SqlFlag =
  | 'needs_attention'
  | 'cancel_requested'
  | 'cancelling'
  | 'platform_cancelled'
  | 'shop_disconnected'
  | 'unmapped_sku'
  | 'return_requested'
  | 'due_soon'
  | 'overdue'
  | 'cod_mismatch';

// Yêu cầu còn mở: `requested`, `awaiting_return`, `received`; `refund_only` không tính (Documents/21 §19.1, §20).
const openReturn = () => inArray(returnRequests.status, [...OPEN_RETURN_STATUSES]);

/**
 * Phần chung của `due_soon`, `overdue` (#432), cùng điều kiện với `shipByFlag` và `flagsOf`: đơn còn mở, có hạn,
 * không Đang huỷ, còn kiện chưa bàn giao (`PRE_HANDOVER`).
 */
const shipByOpen = sql`${orders.status} in ('unpaid', 'processing') and ${orders.shipBy} is not null and not ${platformCancelledAwaitingOpenSql}
  and exists (select 1 from "order".packages p where p.order_id = ${orders.id}
    and p.status in (${sql.join(
      PRE_HANDOVER.map((s) => sql`${s}`),
      sql`, `,
    )}))`;

function flagCondition(flag: SqlFlag, now: Date): SQL {
  const db = getDb();
  switch (flag) {
    case 'needs_attention':
      return eq(orders.needsAttention, true);
    case 'cancel_requested':
      return eq(orders.cancelRequested, true);
    case 'cancelling':
      return cancellingSql;
    case 'platform_cancelled':
      return eq(orders.platformCancelled, true);
    case 'shop_disconnected':
      return eq(orders.shopDisconnected, true);
    case 'unmapped_sku':
      return exists(
        db
          .select({ one: sql`1` })
          .from(orderLines)
          .where(and(eq(orderLines.orderId, orders.id), unmappedLine(orderLines))),
      );
    case 'return_requested':
      return exists(
        db
          .select({ one: sql`1` })
          .from(returnRequests)
          .where(and(eq(returnRequests.orderId, orders.id), openReturn())),
      );
    case 'overdue':
      return sql`(${shipByOpen} and ${orders.shipBy} <= ${now.toISOString()}::timestamptz)`;
    case 'due_soon': {
      const at = sql`${now.toISOString()}::timestamptz`;
      // Còn ≤ 1/DUE_SOON_PARTS khoảng từ lúc đặt (thiếu thì lúc app nhận đơn) tới hạn.
      return sql`(${shipByOpen} and ${orders.shipBy} > ${at}
        and ${DUE_SOON_PARTS} * (${orders.shipBy} - ${at}) <= ${orders.shipBy} - coalesce(${orders.placedAt}, ${orders.createdAt}))`;
    }
    case 'cod_mismatch':
      // Chưa có nguồn (đối soát COD đơn tay): không đơn nào mang cờ này.
      return sql`false`;
  }
}

/** `cancelling`: cờ Đang huỷ suy ra (`cancellingSql`), không phải cột. */
export type OrderViewRow = typeof orders.$inferSelect & {
  customer: { id: string; name: string; phone: string } | null;
  cancelling: boolean;
  /** Sàn đã huỷ cả đơn, còn kiện chờ mở để huỷ (`platformCancelledAwaitingOpenSql`): không mang cờ hạn bàn giao. */
  platformCancelledAwaitingOpen: boolean;
};

// Đơn sàn không có `payment_method` (sàn thu hộ): COD theo `is_cod`, còn lại là trả trước.
const paymentCondition = (m: 'prepaid' | 'cod') =>
  m === 'cod'
    ? or(eq(orders.paymentMethod, 'cod'), eq(orders.isCod, true))
    : or(eq(orders.paymentMethod, 'prepaid'), and(eq(orders.source, 'marketplace'), eq(orders.isCod, false)));

function where(f: OrderFilter): SQL | undefined {
  const pattern = f.search ? containsPattern(f.search) : undefined;
  return and(
    pattern ? or(ilike(orders.code, pattern), ilike(orders.externalOrderId, pattern)) : undefined,
    f.status ? eq(orders.status, f.status) : undefined,
    f.source ? eq(orders.source, f.source) : undefined,
    f.shopId ? eq(orders.shopId, f.shopId) : undefined,
    f.paymentMethod ? paymentCondition(f.paymentMethod) : undefined,
    f.customerId ? eq(orders.customerId, f.customerId) : undefined,
    f.from ? gte(orders.createdAt, f.from) : undefined,
    f.to ? lt(orders.createdAt, f.to) : undefined,
    f.openOnly ? inArray(orders.status, ['unpaid', 'processing']) : undefined,
    f.flag ? flagCondition(f.flag, f.now ?? new Date()) : undefined,
  );
}

async function select(condition: SQL | undefined, limit = 1, offset = 0): Promise<OrderViewRow[]> {
  const rows = await getDb()
    .select({
      order: orders,
      cancelling: cancellingSql,
      platformCancelledAwaitingOpen: platformCancelledAwaitingOpenSql,
      customer: { id: customers.id, name: customers.name, phone: customers.phone } })
    .from(orders)
    .leftJoin(customers, eq(customers.id, orders.customerId))
    .where(condition)
    .orderBy(desc(orders.createdAt), desc(orders.id))
    .limit(limit)
    .offset(offset);
  return rows.map((r) => ({
    ...r.order,
    cancelling: r.cancelling === true,
    platformCancelledAwaitingOpen: r.platformCancelledAwaitingOpen === true,
    customer: r.customer?.id ? { id: r.customer.id, name: r.customer.name ?? '', phone: r.customer.phone ?? '' } : null,
  }));
}

/** Một trang đơn khớp bộ lọc, mới trước, kèm tổng số. */
export async function findOrderPage(f: OrderFilter, limit: number, offset: number): Promise<{ rows: OrderViewRow[]; total: number }> {
  const condition = where(f);
  const [rows, [total]] = await Promise.all([
    select(condition, limit, offset),
    getDb().select({ n: count() }).from(orders).where(condition),
  ]);
  return { rows, total: Number(total!.n) };
}

export async function findOrder(id: string): Promise<OrderViewRow | undefined> {
  return (await select(eq(orders.id, id)))[0];
}

/** Các đơn theo id (một câu); id không thấy (công ty khác, RLS) vắng mặt. */
export async function findOrders(ids: readonly string[]): Promise<OrderViewRow[]> {
  return ids.length ? select(inArray(orders.id, [...ids]), ids.length) : [];
}

export type OrderLineRow = typeof orderLines.$inferSelect;

/**
 * Thứ tự dòng của đơn. Dòng sàn chèn trong một câu lệnh có cùng `created_at`, nên sắp tiếp theo mã món sàn (số,
 * so độ dài trước) cho ổn định; dòng tạo tay không có mã thì theo `id`.
 */
const LINE_ORDER = [orderLines.createdAt, sql`length(${orderLines.externalLineId})`, orderLines.externalLineId, orderLines.id];

export async function findOrderLines(orderIds: readonly string[]): Promise<OrderLineRow[]> {
  if (!orderIds.length) return [];
  return getDb()
    .select()
    .from(orderLines)
    .where(inArray(orderLines.orderId, [...orderIds]))
    .orderBy(...LINE_ORDER);
}

export interface LineFacts {
  lineCount: number;
  totalQty: number;
  unmapped: boolean;
  /** Dòng đầu (cũ nhất) để hiện ở danh sách (#260). */
  first: OrderLineRow;
}

/** Số dòng, tổng số lượng, có dòng chưa ghép SKU và dòng đầu, theo đơn. */
export async function lineFacts(orderIds: readonly string[]): Promise<Map<string, LineFacts>> {
  if (!orderIds.length) return new Map();
  const db = getDb();
  const ids = [...orderIds];
  const [counts, unmapped, firsts] = await Promise.all([
    db
      .select({ orderId: orderLines.orderId, n: count(), qty: sql<string>`sum(${orderLines.quantity})` })
      .from(orderLines)
      .where(inArray(orderLines.orderId, ids))
      .groupBy(orderLines.orderId),
    db
      .selectDistinct({ orderId: orderLines.orderId })
      .from(orderLines)
      .where(and(inArray(orderLines.orderId, ids), unmappedLine(orderLines))),
    db
      .selectDistinctOn([orderLines.orderId])
      .from(orderLines)
      .where(inArray(orderLines.orderId, ids))
      .orderBy(orderLines.orderId, ...LINE_ORDER),
  ]);
  const unmappedIds = new Set(unmapped.map((r) => r.orderId));
  const first = new Map(firsts.map((l) => [l.orderId, l]));
  return new Map(
    counts.map((r) => [
      r.orderId,
      { lineCount: Number(r.n), totalQty: Number(r.qty), unmapped: unmappedIds.has(r.orderId), first: first.get(r.orderId)! },
    ]),
  );
}

/** Số yêu cầu trả còn mở theo đơn (`requested`, `awaiting_return`, `received`). */
export async function openReturnCounts(orderIds: readonly string[]): Promise<Map<string, number>> {
  if (!orderIds.length) return new Map();
  const rows = await getDb()
    .select({ orderId: returnRequests.orderId, n: count() })
    .from(returnRequests)
    .where(and(inArray(returnRequests.orderId, [...orderIds]), openReturn()))
    .groupBy(returnRequests.orderId);
  return new Map(rows.map((r) => [r.orderId, Number(r.n)]));
}
