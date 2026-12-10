// Dữ liệu gốc đơn sàn và mốc kéo đơn (#105). Chạy trong `withCompany` của bên gọi.
import { and, eq, inArray, sql } from 'drizzle-orm';
import type { LineSku } from '../../../order/index.ts';
import { getDb, requireCompanyId } from '../../../../shared/db/client.ts';
import { listings, rawOrders, shops } from './schema.ts';

/** `updated_at` của sàn đã lưu ở lần kéo trước, theo mã đơn sàn. */
export async function findRawOrderTimes(shopId: string, externalOrderIds: readonly string[]): Promise<Map<string, Date>> {
  if (!externalOrderIds.length) return new Map();
  const rows = await getDb()
    .select({ id: rawOrders.externalOrderId, at: rawOrders.externalUpdateTime })
    .from(rawOrders)
    .where(and(eq(rawOrders.shopId, shopId), inArray(rawOrders.externalOrderId, [...externalOrderIds])));
  return new Map(rows.filter((r) => r.at).map((r) => [r.id, r.at!]));
}

/** Gian hàng và mã đơn sàn của một đơn trong app (#611); đơn tạo trong app không có dòng nào. */
export async function findRawOrderRef(orderId: string): Promise<{ shopId: string; externalOrderId: string } | null> {
  const [row] = await getDb()
    .select({ shopId: rawOrders.shopId, externalOrderId: rawOrders.externalOrderId })
    .from(rawOrders)
    .where(eq(rawOrders.orderId, orderId))
    .limit(1);
  return row ?? null;
}

export async function saveRawOrder(input: {
  shopId: string;
  orderId: string;
  externalOrderId: string;
  externalStatus: string;
  payload: unknown;
  externalUpdateTime: Date;
}): Promise<void> {
  const { shopId, externalOrderId, ...rest } = input;
  await getDb()
    .insert(rawOrders)
    .values({ companyId: requireCompanyId('saveRawOrder'), shopId, externalOrderId, ...rest })
    .onConflictDoUpdate({
      target: [rawOrders.shopId, rawOrders.externalOrderId],
      set: { ...rest, version: sql`${rawOrders.version} + 1`, updatedAt: sql`now()` },
    });
}

/**
 * Ghép SKU theo SellerSku của gian hàng (listing, #104, spec 237). Cùng SellerSku có cả dòng đã gỡ và dòng hiện hành (đẩy
 * lại sau khi gỡ, #219) thì dòng hiện hành thắng, rồi tới dòng mới hơn. Chọn dòng thắng trước rồi mới đọc ghép: dòng thắng
 * `mapped` → biến thể; `unmanaged` đã duyệt (`approved_by`) → "không quản tồn"; `unmanaged` chỉ chờ duyệt → chưa ghép.
 * Dòng thắng không có biến thể thì không rơi về biến thể của dòng đã gỡ (#220). SellerSku không có listing thì vắng.
 */
export async function variantsBySellerSku(shopId: string, sellerSkus: readonly string[]): Promise<Map<string, LineSku>> {
  if (!sellerSkus.length) return new Map();
  const rows = await getDb()
    .select({ sku: listings.sellerSku, variantId: listings.variantId, mode: listings.mode, approvedBy: listings.approvedBy })
    .from(listings)
    .where(and(eq(listings.shopId, shopId), inArray(listings.sellerSku, [...sellerSkus])))
    // Dòng thắng đứng cuối để `new Map` giữ nó.
    .orderBy(sql`${listings.status} <> 'delisted'`, listings.createdAt);
  const skuOf = (r: (typeof rows)[number]): LineSku =>
    r.mode === 'mapped' && r.variantId
      ? { kind: 'variant', variantId: r.variantId }
      : r.mode === 'unmanaged' && r.approvedBy
        ? { kind: 'untracked' }
        : { kind: 'unmapped' };
  return new Map(rows.map((r) => [r.sku!, skuOf(r)]));
}

/** Đẩy mốc kéo đơn, không lùi (lần kéo tay và việc nền có thể chạy cùng lúc). */
export async function advanceOrderCursor(shopId: string, at: Date): Promise<void> {
  await getDb()
    .update(shops)
    .set({ lastOrderSyncAt: sql`greatest(coalesce(${shops.lastOrderSyncAt}, ${at}), ${at})` })
    .where(eq(shops.id, shopId));
}

/**
 * Gian hàng đã nhận đơn có món mang SellerSku này (`raw_orders.payload.lines[].sellerSku`): ghép của SKU sàn đó "đã có
 * đơn dùng", đổi ghép cần CEO duyệt (#220, 25 §8.1, §11).
 */
export async function hasOrdersWithSellerSku(shopId: string, sellerSku: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: rawOrders.id })
    .from(rawOrders)
    .where(and(eq(rawOrders.shopId, shopId), sql`${rawOrders.payload} -> 'lines' @> ${JSON.stringify([{ sellerSku }])}::jsonb`))
    .limit(1);
  return Boolean(row);
}

/** Mốc kéo yêu cầu trả (#202): chỉ tiến, không lùi. */
export async function advanceReturnCursor(shopId: string, at: Date): Promise<void> {
  await getDb()
    .update(shops)
    .set({ lastReturnSyncAt: sql`greatest(coalesce(${shops.lastReturnSyncAt}, ${at}), ${at})` })
    .where(eq(shops.id, shopId));
}
