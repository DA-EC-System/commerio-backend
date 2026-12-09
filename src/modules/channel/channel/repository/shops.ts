// Gian hàng (#103). Chạy trong `withCompany` của bên gọi, trừ `findLiveCompanyOf`.
import { and, asc, count, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { getDb, requireCompanyId } from '../../../../shared/db/client.ts';
import { type DraftConfirmed, draftConfirmedOf, draftOf, reconcileWithRemote, type SetupDraft } from '../domain/setup-draft.ts';
import { type SellingReadiness, sellingReadinessOf } from '../domain/selling-readiness.ts';
import type { ShopStatus } from '../domain/shop.ts';
import { listings, priceCalculations, rawOrders, remoteSkus, shopProducts, shops } from './schema.ts';

export type ShopRow = typeof shops.$inferSelect;
type Platform = ShopRow['platform'];

/** Listing còn trên sàn: bị gỡ khi ngắt (§18.1) và tính vào `listingCount`. */
export const ON_PLATFORM = ['live', 'hidden', 'under_review', 'platform_hold'] as const;

export async function listShopRows(): Promise<ShopRow[]> {
  return getDb().select().from(shops).orderBy(asc(shops.createdAt));
}

export async function findShopRow(id: string): Promise<ShopRow | undefined> {
  const [row] = await getDb().select().from(shops).where(eq(shops.id, id));
  return row;
}

/**
 * Như `findShopRow` nhưng khoá dòng tới hết giao dịch: ngắt gian hàng (#207). `NO KEY UPDATE` đủ chặn `FOR SHARE` của
 * `lockShopForOrders`, không chặn các lệnh chèn có khoá ngoại tới gian hàng (`listings`, `raw_orders`).
 */
export async function lockShopRow(id: string): Promise<ShopRow | undefined> {
  const [row] = await getDb().select().from(shops).where(eq(shops.id, id)).for('no key update');
  return row;
}

/**
 * Trạng thái gian hàng, khoá chia sẻ tới hết giao dịch nhận đơn (#207): đơn đang chèn thì ngắt (`lockShopRow`) chờ rồi
 * đếm thấy; ngắt đã khoá trước thì bên nhận chờ rồi thấy `disconnected`.
 */
export async function lockShopForOrders(
  id: string,
): Promise<{ status: ShopStatus; openingStocktakeId: string | null; orderCutoffAt: Date | null } | undefined> {
  const [row] = await getDb()
    .select({ status: shops.status, openingStocktakeId: shops.openingStocktakeId, orderCutoffAt: shops.orderCutoffAt })
    .from(shops)
    .where(eq(shops.id, id))
    .for('share');
  return row;
}

export async function findShopByExternal(platform: Platform, externalShopId: string): Promise<ShopRow | undefined> {
  const [row] = await getDb()
    .select()
    .from(shops)
    .where(and(eq(shops.platform, platform), eq(shops.externalShopId, externalShopId)));
  return row;
}

/**
 * Công ty đang gắn seller này (chưa ngắt), **của mọi công ty**: gọi ngoài `withCompany` (role chủ bảng, RLS không
 * FORCE), chỉ để báo `shop_connected_elsewhere` (#103 B3), như tra mã thanh toán của payment.
 */
export async function findLiveCompanyOf(platform: Platform, externalShopId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ companyId: shops.companyId })
    .from(shops)
    .where(and(eq(shops.platform, platform), eq(shops.externalShopId, externalShopId), ne(shops.status, 'disconnected')));
  return row?.companyId ?? null;
}

/**
 * Gian hàng đang hoạt động **của mọi công ty**, cho việc nền (kéo quyết toán #117, dựng lại lịch #102): gọi ngoài `withCompany` (role chủ
 * bảng), mỗi gian hàng xử lý tiếp trong `withCompany` của nó.
 */
export async function findActiveShopsAnyCompany(): Promise<
  { id: string; companyId: string; platform: Platform; orderCutoffAt: Date | null; openOrdersPulledAt: Date | null }[]
> {
  return getDb()
    .select({
      id: shops.id,
      companyId: shops.companyId,
      platform: shops.platform,
      orderCutoffAt: shops.orderCutoffAt,
      openOrdersPulledAt: shops.openOrdersPulledAt,
    })
    .from(shops)
    .where(eq(shops.status, 'active'));
}

export async function insertShop(values: typeof shops.$inferInsert): Promise<ShopRow> {
  const [row] = await getDb().insert(shops).values(values).returning();
  return row!;
}

/**
 * Sửa gian hàng khi còn đúng `version` (và đúng trạng thái `from` khi chuyển trạng thái), tăng `version`.
 * Không trúng dòng thì trả `undefined`, bên gọi đọc lại để báo 409.
 */
export async function updateShop(
  id: string,
  expected: { version: number; status?: ShopStatus; draftVersion?: number },
  patch: Partial<typeof shops.$inferInsert>,
): Promise<ShopRow | undefined> {
  const [row] = await getDb()
    .update(shops)
    .set({ ...patch, version: sql`${shops.version} + 1`, updatedAt: sql`now()` })
    .where(
      and(
        eq(shops.id, id),
        eq(shops.version, expected.version),
        expected.status ? eq(shops.status, expected.status) : undefined,
        expected.draftVersion !== undefined ? eq(shops.setupDraftVersion, expected.draftVersion) : undefined,
      ),
    )
    .returning();
  return row;
}

/**
 * Lưu token vừa làm mới (#201) khi gian hàng còn gọi được sàn (`connecting`, `active`) **và** `access_token_enc` vẫn là bản
 * bên gọi đọc lúc bắt đầu làm mới (`expectedAccessEnc`, compare-and-set). Không khớp nghĩa là người dùng vừa nối lại gian
 * hàng (`attachAll` ghi cặp token mới ngoài khoá làm mới): bỏ cặp vừa lấy, giữ cặp của lần nối. Không xét và không tăng
 * `version`: việc nền đổi token không phải thay đổi người dùng phải tải lại. Bên gọi giữ khoá `channel.token:<id>` nên không
 * có hai lần làm mới đè nhau. Trả `false` khi gian hàng đã ngắt, mất uỷ quyền hay vừa được nối lại trong lúc gọi sàn.
 */
export async function saveRefreshedTokens(
  id: string,
  expectedAccessEnc: Buffer | null,
  tokens: Pick<typeof shops.$inferInsert, 'accessTokenEnc' | 'refreshTokenEnc' | 'accessExpiresAt' | 'refreshExpiresAt' | 'authExpiresAt'>,
): Promise<boolean> {
  const sameToken = expectedAccessEnc ? eq(shops.accessTokenEnc, expectedAccessEnc) : isNull(shops.accessTokenEnc);
  const rows = await getDb()
    .update(shops)
    .set({ ...tokens, updatedAt: sql`now()` })
    .where(and(eq(shops.id, id), inArray(shops.status, ['connecting', 'active']), sameToken))
    .returning({ id: shops.id });
  return rows.length > 0;
}

/** Số listing còn trên sàn theo gian hàng. */
export async function countListingsOnPlatform(shopIds: readonly string[]): Promise<Map<string, number>> {
  if (shopIds.length === 0) return new Map();
  const rows = await getDb()
    .select({ shopId: listings.shopId, n: count() })
    .from(listings)
    .where(and(inArray(listings.shopId, [...shopIds]), inArray(listings.status, [...ON_PLATFORM])))
    .groupBy(listings.shopId);
  return new Map(rows.map((r) => [r.shopId, r.n]));
}

/** Số listing của gian hàng có lượt đổi category `failed` hoặc `mismatch` (`Shop.categoryChangeIssues`, #467). */
export async function countCategoryChangeIssues(shopIds: readonly string[]): Promise<Map<string, number>> {
  if (shopIds.length === 0) return new Map();
  const rows = await getDb()
    .select({ shopId: listings.shopId, n: count() })
    .from(listings)
    .where(and(inArray(listings.shopId, [...shopIds]), sql`${listings.categoryChange} ->> 'status' in ('failed', 'mismatch')`))
    .groupBy(listings.shopId);
  return new Map(rows.map((r) => [r.shopId, r.n]));
}

/**
 * Gian hàng khác của công ty (RLS lọc công ty): đã có gian hàng xong thiết lập chưa (có mốc, không chờ kiểm kê; kể cả đã
 * ngắt), và phiếu kiểm kê đầu kỳ đang chờ nếu có (#198 A1, A12).
 */
export async function setupStateOfCompany(exceptShopId: string): Promise<{ hasSetUpShop: boolean; awaitingStocktake: string | null }> {
  const rows = await getDb()
    .select({ cutoff: shops.orderCutoffAt, stocktake: shops.openingStocktakeNumber })
    .from(shops)
    .where(and(ne(shops.id, exceptShopId), sql`${shops.orderCutoffAt} is not null`));
  return {
    hasSetUpShop: rows.some((r) => r.stocktake === null),
    awaitingStocktake: rows.find((r) => r.stocktake !== null)?.stocktake ?? null,
  };
}

/** Khoá thiết lập của công ty tới hết giao dịch: hai lần thiết lập gian hàng cùng công ty chạy lần lượt (#198 A12). */
export async function lockCompanySetup(companyId: string): Promise<void> {
  await getDb().execute(sql`select pg_advisory_xact_lock(hashtext('channel.setup'), hashtext(${companyId}))`);
}

/**
 * Nhận `fulfillment.allocation_done` có `cause.documentId` (Documents/21 §11.2, §18.6.11): gian hàng đang chờ phân hàng
 * theo đúng phiếu này thì thoát chờ (`allocation_stocktake_id = null`). Sự kiện do `settleOpeningStocktake` phát trong
 * giao dịch thoát chờ kiểm kê nên chỉ tới sau khi giao dịch đó commit; nhận trùng thì cột đã null, không trúng dòng nào
 * (Documents/19 `shops`). Trả các gian hàng vừa thoát chờ. Không tăng `version` (việc nền, như `markStockPushed`). Gọi
 * trong `withCompany`.
 */
export async function settleStocktakeAllocation(
  documentId: string,
): Promise<{ id: string; status: ShopStatus; openOrdersPulledAt: Date | null }[]> {
  return getDb()
    .update(shops)
    .set({ allocationStocktakeId: null, updatedAt: sql`now()` })
    .where(eq(shops.allocationStocktakeId, documentId))
    .returning({ id: shops.id, status: shops.status, openOrdersPulledAt: shops.openOrdersPulledAt });
}

/** Đánh dấu lượt đẩy tồn đầu tiên sau thiết lập đã chạy (§18.7.7 `push_stock`). Không tăng `version`. */
export async function markStockPushed(id: string): Promise<void> {
  await getDb()
    .update(shops)
    .set({ stockPushedAt: sql`now()` })
    .where(and(eq(shops.id, id), sql`${shops.stockPushedAt} is null`));
}

/** Lỗi của lượt kéo đơn định kỳ ghi vào `last_error` bắt đầu bằng câu này; lượt chạy trọn thì xoá đúng lỗi đó (#223). */
export const ORDER_PULL_ERROR = 'Kéo đơn lỗi';

/**
 * Lượt lấy đơn bắt đầu lúc `startedAt` đã chạy xong trọn (#223): đặt `orders_pulled_ok_at`, không lùi. Chỉ khi gian hàng
 * còn `active` và còn đúng `version` đọc lúc bắt đầu lượt: mất uỷ quyền hay nối lại giữa lượt (đều tăng `version`) thì lượt
 * này không chứng minh được đơn lúc đứt đã về, bỏ mốc. Không tăng `version` (việc nền, như `markStockPushed`).
 */
export async function markOrdersPulled(id: string, version: number, startedAt: Date): Promise<boolean> {
  const rows = await getDb()
    .update(shops)
    .set({
      ordersPulledOkAt: sql`greatest(coalesce(${shops.ordersPulledOkAt}, ${startedAt}), ${startedAt})`,
      lastError: sql`case when ${shops.lastError} like ${`${ORDER_PULL_ERROR}%`} then null else ${shops.lastError} end`,
    })
    .where(and(eq(shops.id, id), eq(shops.version, version), eq(shops.status, 'active')))
    .returning({ id: shops.id });
  return rows.length > 0;
}

/**
 * Ghi lỗi của lượt kéo đơn định kỳ (#223): kéo đơn lỗi mãi thì "đơn chưa cập nhật" chặn đẩy tăng tồn trên mọi gian hàng,
 * người dùng phải thấy lý do. Không đè lỗi khác đang có (lượt kéo đơn còn mở). Không tăng `version`.
 */
export async function recordOrderPullError(id: string, message: string): Promise<void> {
  await getDb()
    .update(shops)
    .set({ lastError: `${ORDER_PULL_ERROR}: ${message}` })
    .where(and(eq(shops.id, id), sql`(${shops.lastError} is null or ${shops.lastError} like ${`${ORDER_PULL_ERROR}%`})`));
}

/** Lỗi lượt kéo đơn còn mở ghi vào `last_error` bắt đầu bằng câu này; lượt xong thì xoá đúng lỗi đó (#198 P3). */
export const OPEN_ORDER_PULL_ERROR = 'Lượt kéo đơn còn mở chưa xong';

/** Lượt kéo đơn còn mở xong (#198 A10): từ giờ `syncListings` mới đẩy tồn. `skipped`: số đơn bỏ vì trần. Không tăng `version`. */
export async function markOpenOrdersPulled(id: string, skipped: number): Promise<void> {
  await getDb()
    .update(shops)
    .set({
      openOrdersPulledAt: sql`coalesce(${shops.openOrdersPulledAt}, now())`,
      openOrdersSkipped: skipped,
      lastError: sql`case when ${shops.lastError} like ${`${OPEN_ORDER_PULL_ERROR}%`} then null else ${shops.lastError} end`,
    })
    .where(eq(shops.id, id));
}

/** Ghi lỗi của lượt kéo đơn còn mở để người dùng thấy gian hàng chưa đẩy tồn (#198 P3). Không tăng `version`. */
export async function recordOpenOrderPullError(id: string, message: string): Promise<void> {
  await getDb()
    .update(shops)
    .set({ lastError: `${OPEN_ORDER_PULL_ERROR}: ${message}` })
    .where(and(eq(shops.id, id), sql`${shops.openOrdersPulledAt} is null`));
}

/**
 * Gian hàng chưa ngắt của công ty đang chọn (cũ trước) và số trong đó đã hoàn tất thiết lập (#461 onboarding).
 * Cổng cho insight onboarding (Documents/21 §11.3, mục 23). `current`: gian hàng đang thiết lập (cũ nhất, chưa có
 * `order_cutoff_at`, `connecting` hoặc `needs_reauth`: mất uỷ quyền giữa wizard không làm mất bước), `draftConfirmed`
 * đọc từ `setup_draft` (§18.7.5, #569).
 */
export async function shopSetupState(): Promise<{
  connected: { id: string; status: ShopStatus }[];
  setUp: number;
  current: { id: string; status: ShopStatus; draftConfirmed: DraftConfirmed; sellingReadiness: SellingReadiness | null } | null;
}> {
  const companyId = requireCompanyId('shopSetupState');
  const rows = await getDb()
    .select({
      id: shops.id,
      status: shops.status,
      orderCutoffAt: shops.orderCutoffAt,
      setupDraft: shops.setupDraft,
      sellingReadiness: shops.sellingReadiness,
    })
    .from(shops)
    .where(and(eq(shops.companyId, companyId), ne(shops.status, 'disconnected')))
    .orderBy(asc(shops.createdAt), asc(shops.id));
  const current = rows.find((r) => !r.orderCutoffAt && (r.status === 'connecting' || r.status === 'needs_reauth'));
  return {
    connected: rows.map(({ id, status }) => ({ id, status })),
    setUp: rows.filter((r) => r.orderCutoffAt).length,
    current: current
      ? {
          id: current.id,
          status: current.status,
          draftConfirmed: draftConfirmedOf(current.setupDraft),
          sellingReadiness: sellingReadinessOf(current.sellingReadiness),
        }
      : null,
  };
}

/**
 * Gian hàng trong `ids` đang chờ kiểm kê đầu kỳ (có phiếu đầu kỳ chưa ghi sổ), cho fulfillment (spec 199b §5.6).
 * `lock`: khoá `FOR SHARE` tới hết giao dịch, cùng loại với `lockShopForOrders`, để gian hàng không thoát chờ giữa chừng.
 */
export async function awaitingStocktakeShops(ids: readonly string[], opts: { lock?: boolean } = {}): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const query = getDb()
    .select({ id: shops.id })
    .from(shops)
    .where(and(inArray(shops.id, [...new Set(ids)]), sql`${shops.openingStocktakeId} is not null`))
    .orderBy(asc(shops.id));
  const rows = opts.lock ? await query.for('share') : await query;
  return new Set(rows.map((r) => r.id));
}

/**
 * Xoá dữ liệu channel của gian hàng bị xoá (#398), con trước cha: listing (trỏ lần tính giá, trỏ nhau qua
 * `replaces_listing_id`, cùng gian hàng nên một câu) → lần tính giá → đơn gốc → SKU sàn. Trả số dòng mỗi bảng.
 */
export async function purgeShopRows(shopId: string) {
  const db = getDb();
  const l = await db.delete(listings).where(eq(listings.shopId, shopId)).returning({ id: listings.id });
  // Sản phẩm sàn theo gian hàng (#295) sau listing (khoá ngoại); không đếm vào kết quả (Documents/21 §18.7, `ShopDeleteResult`).
  await db.delete(shopProducts).where(eq(shopProducts.shopId, shopId));
  const p = await db.delete(priceCalculations).where(eq(priceCalculations.shopId, shopId)).returning({ id: priceCalculations.id });
  const r = await db.delete(rawOrders).where(eq(rawOrders.shopId, shopId)).returning({ id: rawOrders.id });
  const s = await db.delete(remoteSkus).where(eq(remoteSkus.shopId, shopId)).returning({ id: remoteSkus.id });
  return { listings: l.length, priceCalculations: p.length, rawOrders: r.length, remoteSkus: s.length };
}

/** Xoá dòng gian hàng; thư báo uỷ quyền đi theo khoá ngoại `ON DELETE CASCADE` (#398). */
export async function deleteShopRow(shopId: string): Promise<void> {
  await getDb().delete(shops).where(eq(shops.id, shopId));
}

// ---- Nháp thiết lập (#569, Documents/21 §18.7.5) ----

/**
 * Nháp thiết lập của gian hàng và `setup_draft_version`, kèm trạng thái và mốc kéo đơn (để biết gian hàng đang thiết lập
 * dở). `lock` khoá dòng tới hết giao dịch: bên ghi nháp phải khoá để hai lần ghi không đè nhau.
 */
export async function readSetupDraft(id: string, lock = false) {
  const q = getDb()
    .select({ status: shops.status, orderCutoffAt: shops.orderCutoffAt, raw: shops.setupDraft, version: shops.setupDraftVersion })
    .from(shops)
    .where(eq(shops.id, id));
  const [row] = lock ? await q.for('no key update') : await q;
  return row ? { status: row.status, orderCutoffAt: row.orderCutoffAt, draft: draftOf(row.raw), version: row.version } : undefined;
}

/** Ghi kết quả kiểm bán được của gian hàng; không tăng `version` (số đo của sàn, không phải dữ liệu người dùng sửa). */
export async function writeSellingReadiness(id: string, value: SellingReadiness): Promise<void> {
  await getDb().update(shops).set({ sellingReadiness: value }).where(eq(shops.id, id));
}

/** Ghi nháp và tăng `setup_draft_version`; chỉ khi gian hàng còn `connecting` và còn đúng `expected`. Trả version mới. */
export async function writeSetupDraftRow(id: string, expected: number, draft: SetupDraft): Promise<number | undefined> {
  const [row] = await getDb()
    .update(shops)
    .set({ setupDraft: draft, setupDraftVersion: sql`${shops.setupDraftVersion} + 1` })
    .where(and(eq(shops.id, id), eq(shops.status, 'connecting'), eq(shops.setupDraftVersion, expected)))
    .returning({ version: shops.setupDraftVersion });
  return row?.version;
}

/**
 * Bản sao SKU sàn của gian hàng vừa đổi (gọi cuối `upsertRemoteSkus`, `dropRemoteSkusNotSeen`, cùng giao dịch): nháp của
 * gian hàng `connecting` bỏ quyết định của SKU không còn trên sàn, và xoá mốc nếu tập SKU khác `baseline`. Gian hàng không
 * ở `connecting` hoặc chưa có nháp thì chỉ tốn một câu đọc.
 */
export async function reconcileSetupDraft(shopId: string): Promise<void> {
  const peek = await readSetupDraft(shopId);
  if (!peek || peek.status !== 'connecting' || !peek.draft) return;
  const cur = await readSetupDraft(shopId, true);
  if (!cur?.draft || cur.status !== 'connecting') return;
  const rows = await getDb()
    .select({ sku: remoteSkus.externalSkuId, product: remoteSkus.externalProductId })
    .from(remoteSkus)
    .where(eq(remoteSkus.shopId, shopId));
  const next = reconcileWithRemote(
    cur.draft,
    rows.map((r) => r.sku),
    new Map(rows.map((r) => [r.sku, r.product])),
  );
  if (JSON.stringify(next) !== JSON.stringify(cur.draft)) await writeSetupDraftRow(shopId, cur.version, next);
}
