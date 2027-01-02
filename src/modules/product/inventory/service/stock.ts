// Tồn và ngưỡng tồn (Documents/21 mục 15.1, 15.2; D10; plan #16 A2–A4, A15, A17).
import { withCompany } from '../../../../shared/db/client.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import { logger } from '../../../../shared/logger.ts';
import { recordAudit } from '../../../core/index.ts';
import type { VariantSummary } from '../../catalog/index.ts';
import { getVariants } from '../../catalog/index.ts';
import { areaOf, documentKind } from '../domain/moves.ts';
import { toDong } from '../domain/stock.ts';
import { allLevels, findLevel, latestMoves, levelsOf, type LockedLevel, lockLevel, type MoveRow, setMinQty } from '../repository/levels.ts';
import { documentHeads } from '../repository/move-sources.ts';
import { recheckThresholds } from './thresholds.ts';
import { lockedOf } from './port.ts';
import {
  type IncomingLookup,
  namesOf,
  notFound,
  type PurchaseNumberLookup,
  toStockLevel,
  type Viewer,
} from './views.ts';

const MOVES_LIMIT = 100;

/**
 * Danh sách tồn: lọc và phân trang trong bộ nhớ sau `getVariants()` (D10). Gồm biến thể chưa lưu trữ và biến thể đã
 * lưu trữ còn hàng (A2); `summary` tính trên toàn bộ danh sách đó, `totalValue` là tổng các `stockValue` đã làm tròn (A4).
 */
export async function listStock(
  incomingOf: IncomingLookup,
  viewer: Viewer,
  q: {
    page: number;
    pageSize: number;
    search?: string | undefined;
    groupId?: string | undefined;
    productId?: string | undefined;
    belowMin?: boolean | undefined;
    quarantine?: boolean | undefined;
    negative?: boolean | undefined;
  },
) {
  return withCompany(viewer.companyId, async () => {
    // Cùng một kết nối của giao dịch: đọc tuần tự (Promise.all không nhanh hơn, node-pg cảnh báo).
    const variants = await getVariants();
    const levels = await allLevels();
    const incoming = await incomingOf();
    const locks = await lockedOf();
    const all = variants
      .filter((v) => !v.archived || (levels.get(v.id)?.onHand ?? 0) !== 0 || (levels.get(v.id)?.quarantine ?? 0) !== 0)
      .map((v) => toStockLevel(v, levels.get(v.id), viewer, incoming.get(v.id) ?? 0, locks.get(v.id) ?? 0))
      .sort((a, b) => a.productName.localeCompare(b.productName, 'vi') || a.sku.localeCompare(b.sku, 'vi'));
    const search = q.search?.toLowerCase();
    const items = all.filter(
      (l) =>
        (!search || l.productName.toLowerCase().includes(search) || l.sku.toLowerCase().includes(search)) &&
        (!q.groupId || l.group.id === q.groupId) &&
        (!q.productId || l.productId === q.productId) &&
        (!q.belowMin || l.belowMin) &&
        (!q.quarantine || l.quarantine > 0) &&
        (!q.negative || l.negative),
    );
    const start = (q.page - 1) * q.pageSize;
    return {
      items: items.slice(start, start + q.pageSize),
      total: items.length,
      page: q.page,
      pageSize: q.pageSize,
      summary: {
        variantCount: all.length,
        belowMinCount: all.filter((l) => l.belowMin).length,
        quarantineCount: all.filter((l) => l.quarantine > 0).length,
        negativeCount: all.filter((l) => l.negative).length,
        totalValue: viewer.canCost ? all.reduce((s, l) => s + l.stockValue!, 0) : null,
      },
    };
  });
}

/** Biến thể của công ty (kể cả đã lưu trữ); công ty khác hay id sai → 404 (C4, V6; `getVariants` bỏ id không phải uuid). */
async function ownVariant(variantId: string): Promise<VariantSummary> {
  const [variant] = await getVariants([variantId]);
  if (!variant) throw notFound('biến thể');
  return variant;
}

/** Hàm tra cứu của purchasing mà chi tiết tồn cần; route lấy từ `ctx` (`incomingLookupOf`, `purchaseNumbersOf`). */
export interface StockLookups {
  readonly incomingOf: IncomingLookup;
  readonly purchaseNumbers: PurchaseNumberLookup;
}

/** Tồn một biến thể và 100 dòng thẻ kho mới nhất, mỗi dòng kèm số phiếu, loại và nhóm chứng từ gốc. */
export async function getStock(lookups: StockLookups, viewer: Viewer, variantId: string) {
  return withCompany(viewer.companyId, async () => {
    const variant = await ownVariant(variantId);
    const incoming = (await lookups.incomingOf([variant.id])).get(variant.id) ?? 0;
    const locked = (await lockedOf([variant.id])).get(variant.id) ?? 0;
    const level = toStockLevel(variant, (await findLevel(variant.id)) ?? undefined, viewer, incoming, locked);
    const moves = await latestMoves(variant.id, MOVES_LIMIT);
    const names = await namesOf(moves.map((m) => m.doneBy));
    const documentOf = await moveDocuments(moves, lookups.purchaseNumbers);
    return {
      level,
      moves: moves.map((m) => ({
        id: String(m.id),
        qtyChange: m.qtyChange,
        area: areaOf(m.bucket),
        onHandAfter: m.balanceAfter,
        document: documentOf(m),
        unitCost: viewer.canCost && m.unitCost !== null ? toDong(m.unitCost) : null,
        doneAt: m.doneAt.toISOString(),
        doneBy: m.doneBy ? (names.get(m.doneBy) ?? null) : null,
      })),
    };
  });
}

/**
 * Chứng từ gốc của các dòng thẻ kho, tra theo lô: một câu cho phiếu kho, một lần tra purchasing cho phiếu nhận và
 * phiếu trả NCC, mỗi loại chỉ khi có id. Dòng trỏ chứng từ không tồn tại là dữ liệu hỏng (`source_id` không có khoá
 * ngoại): báo 500, không bịa số phiếu trên sổ.
 */
async function moveDocuments(moves: readonly MoveRow[], purchaseNumbers: PurchaseNumberLookup) {
  const idsOf = (type: MoveRow['sourceType']) => [
    ...new Set(moves.filter((m) => m.sourceType === type).map((m) => m.sourceId)),
  ];
  const purchaseIds = { goodsReceipts: idsOf('goods_receipt'), supplierReturns: idsOf('supplier_return') };
  const heads = await documentHeads(idsOf('stock_document')); // không có id thì trả Map rỗng, không chạy câu nào
  const numbers =
    purchaseIds.goodsReceipts.length || purchaseIds.supplierReturns.length
      ? await purchaseNumbers(purchaseIds)
      : { goodsReceipts: new Map<string, string>(), supplierReturns: new Map<string, string>() };
  // Lỗi nghiệp vụ không được middleware ghi log: ghi ở đây để id dòng hỏng có trong log server, không chỉ ở trình duyệt.
  const orphan = (m: MoveRow) => {
    logger.error({ moveId: m.id, sourceType: m.sourceType, sourceId: m.sourceId }, 'thẻ kho trỏ chứng từ không tồn tại');
    return new AppError(500, 'internal_error', `Thẻ kho ${m.id} trỏ chứng từ ${m.sourceId} không tồn tại`);
  };

  return (m: MoveRow) => {
    if (m.sourceType === 'stock_document') {
      const head = heads.get(m.sourceId);
      if (!head) throw orphan(m);
      const kind = documentKind({ type: 'stock_document', kind: head.kind, isOpening: head.isOpening, sourceType: head.sourceType });
      return { id: m.sourceId, number: head.number, type: head.kind, kind };
    }
    const number = (m.sourceType === 'goods_receipt' ? numbers.goodsReceipts : numbers.supplierReturns).get(m.sourceId);
    if (number === undefined) throw orphan(m);
    return { id: m.sourceId, number, type: m.sourceType, kind: documentKind({ type: m.sourceType }) };
  };
}

/**
 * Đặt hoặc bỏ ngưỡng. Khoá dòng tồn trước nên hai người đặt cùng lúc xếp hàng và người sau nhận 409. `version` là
 * `version` của dòng tồn (`reorderVersion`).
 */
export async function setReorderRule(
  incomingOf: IncomingLookup,
  viewer: Viewer,
  variantId: string,
  input: { minQty: number | null; version: number },
) {
  return withCompany(viewer.companyId, async () => {
    const variant = await ownVariant(variantId);
    const incoming = (await incomingOf([variant.id])).get(variant.id) ?? 0;
    const locked = (await lockedOf([variant.id])).get(variant.id) ?? 0;
    // Chưa có dòng tồn thì `reorderVersion` là 0 (FE gửi 0); dòng vừa tạo để khoá mang `version` 1.
    const level = await lockLevel(variant.id);
    const currentVersion = level.created ? 0 : level.version;
    if (currentVersion !== input.version) {
      throw new AppError(409, 'version_conflict', 'Ngưỡng tồn vừa được người khác sửa. Xem lại số mới rồi lưu lại', {
        current: toStockLevel(variant, level, viewer, incoming, locked),
      });
    }
    if (level.minQty !== input.minQty) {
      await setMinQty(variant.id, input.minQty);
      await recordAudit({
        companyId: viewer.companyId,
        actorId: viewer.accountId,
        action: level.minQty === null ? 'create' : input.minQty === null ? 'delete' : 'update',
        entityType: 'product.stock_levels.min_qty',
        entityId: variant.id,
        label: `${variant.productName} · ${variant.sku}`,
        before: level.minQty === null ? null : { minQty: level.minQty },
        after: input.minQty === null ? null : { minQty: input.minQty },
      });
      // Đặt ngưỡng khi đã ở dưới thì báo ngay; bỏ ngưỡng thì tắt cờ (V31).
      await recheckThresholds([variant.id]);
    }
    return toStockLevel(variant, (await findLevel(variant.id)) ?? undefined, viewer, incoming, locked);
  });
}

/** Ngưỡng và `reorderVersion` của các SKU (sửa hàng loạt, #242); SKU chưa có dòng tồn thì `{ minQty: null, version: 0 }`. */
export async function reorderRulesOf(variantIds: readonly string[]): Promise<Map<string, { minQty: number | null; version: number }>> {
  const levels = await levelsOf(variantIds);
  return new Map(variantIds.map((id) => [id, { minQty: levels.get(id)?.minQty ?? null, version: levels.get(id)?.version ?? 0 }]));
}

/**
 * Ngưỡng tồn theo SKU cho nhãn độ hoàn thiện của catalog (#204, `missing.minQty`); catalog nhận qua `ctx`
 * (`product/index.ts`). Chưa có dòng tồn hay chưa đặt thì null; Map đủ mọi id; không khoá, không tạo dòng.
 */
export async function minQtyOf(variantIds: readonly string[]): Promise<Map<string, number | null>> {
  const ids = [...new Set(variantIds)];
  const levels = await levelsOf(ids);
  return new Map(ids.map((id) => [id, levels.get(id)?.minQty ?? null]));
}

/**
 * Như `setReorderRule` nhưng chạy trong giao dịch `withCompany` của bên gọi và không dựng view (sửa hàng loạt gọi cho
 * từng dòng, #242). `stale` khi `version` không còn đúng: bên gọi tự báo lỗi và huỷ giao dịch của dòng.
 */
export async function applyReorderRule(
  actor: { companyId: string; accountId: string },
  variantId: string,
  /** `label`: nhãn nhật ký "<tên SP> · <SKU>" bên gọi đã có (#352), không đọc lại mỗi dòng. */
  input: { minQty: number | null; version: number; label: string },
): Promise<'unchanged' | 'updated' | 'stale'> {
  const result = await writeReorderRule(actor, await lockLevel(variantId), input);
  if (result === 'updated') await recheckThresholds([variantId]);
  return result;
}

/**
 * Ghi ngưỡng lên dòng tồn đã khoá, kèm nhật ký. Không xét lại cảnh báo: bên gọi gọi `recheckThresholds` khi tồn đã là số
 * cuối (kiểm kê đầu kỳ đặt ngưỡng rồi mới ghi sổ, xét ngay thì báo oan vì tồn còn 0).
 */
export async function writeReorderRule(
  actor: { companyId: string; accountId: string },
  level: LockedLevel,
  input: { minQty: number | null; version: number; label: string },
): Promise<'unchanged' | 'updated' | 'stale'> {
  const variantId = level.variantId;
  if ((level.created ? 0 : level.version) !== input.version) return 'stale';
  if (level.minQty === input.minQty) return 'unchanged';
  await setMinQty(variantId, input.minQty);
  await recordAudit({
    companyId: actor.companyId,
    actorId: actor.accountId,
    action: level.minQty === null ? 'create' : input.minQty === null ? 'delete' : 'update',
    entityType: 'product.stock_levels.min_qty',
    entityId: variantId,
    label: input.label,
    before: level.minQty === null ? null : { minQty: level.minQty },
    after: input.minQty === null ? null : { minQty: input.minQty },
  });
  return 'updated';
}
