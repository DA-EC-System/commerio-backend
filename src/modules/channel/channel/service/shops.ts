// Gian hàng (#103; Documents/21 §18.1, §18.4). Gọi sàn trước, ngoài giao dịch; ghi DB sau trong `withCompany`.
import { randomUUID } from 'node:crypto';
import {
  assertTransition,
  countHeld,
  lastDeadJobs,
  dropHeld,
  getCompanies,
  getStatusHistory,
  lastTransitionsAt,
  recordAudit,
  recordTransition,
  releaseHeld,
  type StatusChange,
} from '../../../core/index.ts';
import { PurposeTokenError, signPurposeToken, verifyPurposeToken } from '../../../../shared/auth/purpose-token.ts';
import { requireCompanyId, withCompany } from '../../../../shared/db/client.ts';
import { pgError } from '../../../../shared/db/pg-error.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import { isUuid } from '../../../../shared/uuid.ts';
import { getEffectiveConfig, vnDate, walletDiffOf } from '../../../finance/index.ts';
import { type SellingReadiness, sellingReadinessOf } from '../domain/selling-readiness.ts';
import { countOpenOrders, oldestOpenOrders, orderCountsByShop } from '../../../order/index.ts';
import { logger } from '../../../../shared/logger.ts';
import {
  assertNoOpenOrders,
  authDeadline,
  reconnectAction,
  type ShopStatus,
  shopMachine,
  tokenExpiringSoon,
} from '../domain/shop.ts';
import { DELISTED_REASON, type ListingStatus, NO_REASON, type RemoteState } from '../domain/listing.ts';
import { currentListingRows, currentUnmanagedRows } from '../repository/listings.ts';
import { remoteLinkCounts } from '../repository/remote-skus.ts';
import {
  countCategoryChangeIssues,
  countListingsOnPlatform,
  findLiveCompanyOf,
  findShopByExternal,
  findShopRow,
  insertShop,
  listShopRows,
  lockShopRow,
  ORDER_PULL_ERROR,
  type ShopRow,
  updateShop,
} from '../repository/shops.ts';
import {
  capabilitiesOf,
  forCompany,
  getAdapter,
  INVALID_AMOUNT,
  type MarketplaceAdapter,
  MarketplaceError,
  type PlatformEntry,
  platformEntries,
  type RemoteCounts,
  type RemoteSku,
  type ShopCapabilities,
  type ShopConnection,
} from './marketplaces/index.ts';
import {
  listingSyncQueue,
  openOrderPullQueue,
  resumeOpenOrderPull,
  sendListingSync,
  sendOrderPull,
  startShopJobs,
  stopShopJobs,
} from './shop-jobs.ts';
import { delistForDisconnect, failPushingForDisconnect, insertListing } from './listing-writes.ts';
import { decryptAccessToken, tokenColumns, withTokenRefresh } from './shop-tokens.ts';
import { setupOf, type ShopSetup } from '../domain/shop-setup.ts';
import { type OpeningStocktakeStatus, stocktakePort } from './stocktake-port.ts';
import { recordShopTransition } from './shop-transition.ts';
import { shopOrdersStale } from './stock-trust.ts';

/** Người làm: `accountId`, `companyId` từ token, quyền và phân hệ từ `getAccess(res)`. */
export interface Actor {
  accountId: string;
  companyId: string;
  permissions: readonly string[];
  enabledModules: readonly string[];
}

export interface Shop {
  id: string;
  companyId: string;
  platform: ShopRow['platform'];
  externalShopId: string;
  shopName: string;
  /** Tên người dùng đặt (#565, 21 §18.7.1), 1–60 ký tự; null thì FE hiện `shopName`. */
  displayName: string | null;
  region: string | null;
  status: ShopStatus;
  accessExpiresAt: Date | null;
  refreshExpiresAt: Date | null;
  /** Hạn uỷ quyền seller chọn trên sàn, null khi sàn không có hạn riêng (21 §18.4). */
  authExpiresAt: Date | null;
  /** Hạn gần hơn trong `authExpiresAt`, `refreshExpiresAt` còn dưới 3 ngày (gian hàng `active`). */
  tokenExpiringSoon: boolean;
  lastOrderSyncAt: Date | null;
  orderCutoffAt: Date | null;
  /** Giờ bắt đầu lượt lấy đơn gần nhất chạy xong trọn (#223, 19 `orders_pulled_ok_at`). */
  ordersPulledOkAt: Date | null;
  /** Lượt kéo đơn còn mở sau thiết lập đã xong (#198, cột `open_orders_pulled_at`); null khi chưa xong. */
  openOrdersPulledAt: Date | null;
  /** Số SKU sàn chưa liên kết, không tính SKU đang chờ CEO duyệt (#565, cùng số `counts.unlinked` của `remote-products`). */
  unlinkedSkuCount: number;
  /** Đơn chưa cập nhật (21 §18.6.6): tồn của SKU bán ở đây tạm không đẩy tăng trên mọi gian hàng của công ty. */
  ordersStale: boolean;
  /** Lỗi của lượt kéo đơn định kỳ gần nhất (`Kéo đơn lỗi: …`), null khi lượt sau chạy trọn. */
  orderPullError: string | null;
  /** Năng lực của sàn (adapter khai, không lưu DB). */
  capabilities: ShopCapabilities;
  /** Hạn trả hàng (ngày), null khi chưa thiết lập hoặc sàn `returnWindow = 'platform_status'`. */
  returnWindowDays: number | null;
  /** Phiếu kiểm kê đầu kỳ đang chờ ghi sổ (chế độ chờ kiểm kê lần đầu, #198). */
  openingStocktake: { documentId: string; number: string; status: OpeningStocktakeStatus } | null;
  /** Tiến độ thiết lập (#198, 21 §18.7.7). */
  setup: ShopSetup | null;
  /** Hàng chờ đẩy khi chưa gọi được sàn: #102 làm, tới đó luôn 0. */
  pendingJobs: number;
  listingCount: number;
  /** Số listing có lượt đổi category `failed` hoặc `mismatch` (21 §18.7.2, #467). */
  categoryChangeIssues: number;
  /** Số đơn chưa `completed` hoặc `cancelled`, cùng cách đếm với `openOrders` của ngắt (§18.7.1). */
  pendingOrderCount: number;
  /** Số đơn đặt trên sàn (`placedAt`) trong 7 × 24 giờ tính lùi từ lúc gọi (§18.7.1). */
  orders7d: number;
  /** Lần đổi `status` gần nhất (lịch sử trạng thái), chưa đổi lần nào thì bằng `createdAt` (§18.7.1). */
  statusChangedAt: Date;
  /** Id cấu hình phí đang áp dụng hôm nay cho gian hàng (`finance.config_versions`); chưa có thì null (onboarding 09/12/2026). */
  feeConfigId: string | null;
  /** Lần kiểm gần nhất gian hàng đã bán được trên sàn chưa; null là chưa kiểm (onboarding 09/12/2026). */
  sellingReadiness: SellingReadiness | null;
  walletMismatch: boolean;
  walletDiff: string | null;
  version: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ShopConnectionResult {
  shop: Shop;
  created: boolean;
  reconnect: { pulledFrom: Date | null; relisted: number; jobsRun: number } | null;
}

/** Một gian hàng của lần nối (§18.7.4): thêm trạng thái ngay trước lần nối, số sản phẩm và số phân loại người bán có trên sàn. */
export interface ShopConnectionItem extends ShopConnectionResult {
  /** null khi `created: true`. */
  previousStatus: ShopStatus | null;
  /**
   * Số sản phẩm trên sàn, không tính sản phẩm đã xoá; nghĩa cố định cho mọi sàn. null khi chưa đọc được: adapter không có
   * `countRemote` lẫn `listSkus`, sàn lỗi hoặc quá `REMOTE_COUNT_MS`.
   */
  remoteProductCount: number | null;
  /**
   * Số phân loại (SKU của sàn) trên sàn, không tính phân loại của sản phẩm đã xoá; nghĩa cố định cho mọi sàn. null khi sàn
   * không trả tổng và BE chưa đọc hết danh sách (Lazada lúc nối; TikTok khi tổng sản phẩm của gian hàng, kể cả sản phẩm
   * đã xoá, vượt một trang (100)), hoặc khi `remoteProductCount` null.
   */
  remoteSkuCount: number | null;
}

/**
 * `shop`, `created`, `reconnect` là của phần tử đầu; `shops` đủ mọi gian hàng của lần nối (Documents/21 §18.4). Gốc không
 * có `previousStatus`, `remoteProductCount`, `remoteSkuCount` (§18.7.4).
 */
export interface ShopCallbackResult extends ShopConnectionResult {
  shops: ShopConnectionItem[];
}

const ENTITY = 'shops';

type Platform = ShopRow['platform'];

export const notFound = () => new AppError(404, 'not_found', 'Không tìm thấy gian hàng');
const unsupported = () => new AppError(422, 'marketplace_unsupported', 'Sàn này chưa hỗ trợ thao tác này');

interface ShopExtras {
  listings: Map<string, number>;
  held: Map<string, number>;
  stocktakeStatus: Map<string, OpeningStocktakeStatus>;
  /** Lúc lỗi gần nhất của việc hết lượt thử, khoá `"<shopId> <hàng>"` (`lastDeadJobs`). */
  dead: Map<string, Date>;
  /** Số đơn theo gian hàng, đọc qua cổng của `order` (§18.7.1). */
  orders: Map<string, { open: number; placed: number }>;
  /** Lần đổi trạng thái gần nhất theo `core.state_transitions`. */
  statusChanged: Map<string, Date>;
  /** Lệch ví của lần đối soát `done` gần nhất có số, đọc qua cổng của `finance` (§21.3, #251). */
  walletDiff: Map<string, string>;
  /** Số SKU sàn theo trạng thái liên kết, đếm từ bản sao `remote_skus` (#220 đợt 2, #565). */
  links: Awaited<ReturnType<typeof remoteLinkCounts>>;
  /** Số listing có lượt đổi category lỗi hay lệch (#467). */
  categoryIssues: Map<string, number>;
  /** Cấu hình phí đang áp dụng hôm nay theo gian hàng, đọc qua cổng của `finance`. */
  feeConfigs: Map<string, string>;
}

const ORDERS_WINDOW_MS = 7 * 24 * 3600_000;

/** Gian hàng đang thiết lập dở (#198): mới cần đọc hàng lỗi cho `setup`. */
const settingUp = (r: ShopRow) => r.openingStockMode !== null && r.status !== 'disconnected' && (!r.openOrdersPulledAt || !r.stockPushedAt);

/** Số đếm và trạng thái phiếu đầu kỳ cho các gian hàng, đọc một lần cho cả danh sách. Gọi trong `withCompany`. */
async function shopExtras(rows: readonly ShopRow[]): Promise<ShopExtras> {
  const ids = rows.map((r) => r.id);
  const docs = rows.flatMap((r) => (r.openingStocktakeId ? [r.openingStocktakeId] : []));
  const today = vnDate(new Date());
  const [listings, held, stocktakeStatus, dead, orders, statusChanged, walletDiff, links, categoryIssues, fees] = await Promise.all([
    countListingsOnPlatform(ids),
    countHeld(ids),
    docs.length ? stocktakePort().openingStocktakeStatusOf(docs) : new Map<string, OpeningStocktakeStatus>(),
    lastDeadJobs(rows.filter(settingUp).map((r) => r.id), [openOrderPullQueue.name, listingSyncQueue.name]),
    orderCountsByShop(ids, new Date(Date.now() - ORDERS_WINDOW_MS)),
    lastTransitionsAt(ENTITY, ids),
    walletDiffOf(ids),
    remoteLinkCounts(ids),
    countCategoryChangeIssues(ids),
    // Mỗi gian hàng một câu: công ty có ít gian hàng, không thêm cổng lô cho finance.
    Promise.all(ids.map(async (id) => [id, (await getEffectiveConfig('fee', id, today))?.id ?? null] as const)),
  ]);
  const feeConfigs = new Map(fees.flatMap(([id, configId]) => (configId ? [[id, configId] as const] : [])));
  return { listings, held, stocktakeStatus, dead, orders, statusChanged, walletDiff, links, categoryIssues, feeConfigs };
}

function toShop(row: ShopRow, extras: ShopExtras): Shop {
  const listingCount = extras.listings.get(row.id) ?? 0;
  const pendingJobs = extras.held.get(row.id) ?? 0;
  const walletDiff = extras.walletDiff.get(row.id) ?? null;
  const links = extras.links.get(row.id) ?? { unlinked: 0, linked: 0, pending: 0 };
  return {
    id: row.id,
    companyId: row.companyId,
    platform: row.platform,
    externalShopId: row.externalShopId,
    shopName: row.shopName,
    displayName: row.displayName,
    region: row.region,
    status: row.status,
    accessExpiresAt: row.accessExpiresAt,
    refreshExpiresAt: row.refreshExpiresAt,
    authExpiresAt: row.authExpiresAt,
    tokenExpiringSoon: tokenExpiringSoon(row.status, authDeadline(row.authExpiresAt, row.refreshExpiresAt)),
    lastOrderSyncAt: row.lastOrderSyncAt,
    orderCutoffAt: row.orderCutoffAt,
    ordersPulledOkAt: row.ordersPulledOkAt,
    openOrdersPulledAt: row.openOrdersPulledAt,
    unlinkedSkuCount: links.unlinked,
    ordersStale: shopOrdersStale(row),
    orderPullError: row.lastError?.startsWith(ORDER_PULL_ERROR) ? row.lastError : null,
    capabilities: capabilitiesOf(row.platform),
    returnWindowDays: row.returnWindowDays,
    openingStocktake:
      row.openingStocktakeId && row.openingStocktakeNumber
        ? {
            documentId: row.openingStocktakeId,
            number: row.openingStocktakeNumber,
            // Phiếu không còn đọc được: báo như đã huỷ để lập lại được (§18.6.2, §18.6.11, #368).
            status: extras.stocktakeStatus.get(row.openingStocktakeId) ?? 'cancelled',
          }
        : null,
    setup: setupOf(
      {
        ...row,
        openOrderPullFailedAt: extras.dead.get(`${row.id} ${openOrderPullQueue.name}`) ?? null,
        listingSyncFailedAt: extras.dead.get(`${row.id} ${listingSyncQueue.name}`) ?? null,
        // Chưa có liên kết hiệu lực: chưa liên kết cộng đang chờ CEO duyệt (như trước #565).
        unmatchedCount: links.unlinked + links.pending,
      },
      new Date(),
    ),
    pendingJobs,
    listingCount,
    categoryChangeIssues: extras.categoryIssues.get(row.id) ?? 0,
    pendingOrderCount: extras.orders.get(row.id)?.open ?? 0,
    orders7d: extras.orders.get(row.id)?.placed ?? 0,
    statusChangedAt: extras.statusChanged.get(row.id) ?? row.createdAt,
    feeConfigId: extras.feeConfigs.get(row.id) ?? null,
    sellingReadiness: sellingReadinessOf(row.sellingReadiness),
    walletMismatch: walletDiff !== null && Number(walletDiff) !== 0,
    walletDiff,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function shopView(row: ShopRow): Promise<Shop> {
  return toShop(row, await shopExtras([row]));
}

function adapterOf(platform: string): MarketplaceAdapter {
  const adapter = getAdapter(platform);
  if (!adapter) throw unsupported();
  return adapter;
}

/**
 * Mã sàn từ URL: phải có adapter, không thì 422 `marketplace_unsupported` (21 §18.4). Sàn có adapter luôn có dòng ở
 * `channel.marketplaces` (worker kiểm lúc khởi động, `verifyMarketplaces`), khoá ngoại chặn mã lạ ở DB.
 */
export function platformOf(platform: string): { platform: Platform; adapter: MarketplaceAdapter } {
  return { platform, adapter: adapterOf(platform) };
}

/** Lỗi sàn đổi sang mã app, giữ mã gốc (Documents/21 §1.1 R8, R9). */
export function toAppError(err: MarketplaceError): AppError {
  const platform = { platformCode: err.platformCode, platformMessage: err.platformMessage };
  // Sàn trả số tiền không đọc được (#349): lỗi của hệ thống, không phải sàn từ chối. Người dùng thấy câu cố định;
  // trường, chứng từ, giá trị gốc ở `platformMessage` cho kỹ thuật.
  if (err.platformCode === INVALID_AMOUNT) {
    return new AppError(502, 'marketplace_invalid_amount', 'Không đọc được số tiền sàn trả về. Đã báo kỹ thuật, thử lại sau.', platform);
  }
  switch (err.kind) {
    case 'unavailable':
      return new AppError(503, 'marketplace_unavailable', 'Sàn đang không phản hồi, thử lại sau', platform);
    case 'unsupported':
      return unsupported();
    case 'unauthorized':
      return new AppError(409, 'marketplace_unauthorized', 'Sàn từ chối token của gian hàng, cần kết nối lại', platform);
    default:
      return new AppError(409, 'marketplace_rejected', err.userMessage ?? 'Sàn từ chối yêu cầu', platform);
  }
}

/** Mất uỷ quyền, gian hàng ngắt: dừng cả lượt của gian hàng, không nuốt thành lỗi của một dòng. */
export const shopStopped = (err: unknown): boolean =>
  err instanceof AppError && (err.code === 'marketplace_unauthorized' || err.code === 'shop_not_connected');

export async function onMarketplace<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    throw err instanceof MarketplaceError ? toAppError(err) : err;
  }
}

/** Gian hàng của công ty đang đặt trong `withCompany`; không có (kể cả `id` sai định dạng) thì 404. */
export async function ownShop(id: string): Promise<ShopRow> {
  requireCompanyId('ownShop');
  const shop = isUuid(id) ? await findShopRow(id) : undefined;
  if (!shop) throw notFound();
  return shop;
}

/** Gian hàng gọi được sàn (`connecting`, `active`) kèm adapter và access token đã giải mã. Gọi trong `withCompany`. */
export async function shopSession(id: string): Promise<{ shop: ShopRow; adapter: MarketplaceAdapter; accessToken: string }> {
  const shop = await ownShop(id);
  if ((shop.status !== 'connecting' && shop.status !== 'active') || !shop.accessTokenEnc) {
    throw new AppError(409, 'shop_not_connected', 'Gian hàng chưa kết nối hoặc cần kết nối lại', { current: shop.status });
  }
  const accessToken = decryptAccessToken(shop)!;
  // Sàn báo `unauthorized` thì làm mới token một lần rồi gọi lại (#201, Documents/16 bài toán 3).
  return { shop, adapter: withTokenRefresh(adapterOf(shop.platform), shop.companyId, shop.id, accessToken), accessToken };
}

export async function listShops(): Promise<{ items: Shop[] }> {
  requireCompanyId('listShops');
  const rows = await listShopRows();
  const extras = await shopExtras(rows);
  return { items: rows.map((r) => toShop(r, extras)) };
}

/**
 * Sàn và cách nối (Documents/21 §18.1, §18.7.3), gồm cả sàn chưa nối được (`connectable: false` kèm `reason`). Cấu hình
 * của máy chủ, giống nhau với mọi công ty; không lộ khoá.
 */
export function shopPlatforms(): { items: PlatformEntry[] } {
  return { items: platformEntries() };
}

export async function getShop(id: string): Promise<Shop & { statusHistory: StatusChange[] }> {
  const row = await ownShop(id);
  return { ...(await shopView(row)), statusHistory: await getStatusHistory(ENTITY, id) };
}

/**
 * URL uỷ quyền; `state` là token ký 10 phút gắn công ty, người bấm và sàn (#103 B1). `shopId` (nút Kết nối lại, #398): gian
 * hàng phải thuộc công ty và đúng sàn, không thì 404; `state` mang theo nó (claim `shp`) để callback chỉ nối lại gian hàng này.
 */
export async function authorizeUrl(raw: string, actor: Actor, shopId?: string): Promise<{ url: string }> {
  const { platform, adapter } = platformOf(raw);
  if (shopId) await reconnectTarget(actor.companyId, platform, shopId);
  const state = await signPurposeToken('oauth', { cid: actor.companyId, sub: actor.accountId, plt: platform, shp: shopId });
  return { url: await onMarketplace(async () => adapter.authorizeUrl(state)) };
}

/** Gian hàng cần nối lại (#398): của công ty, đúng sàn; không thì 404 như gian hàng công ty khác (không lộ gian hàng nào). */
async function reconnectTarget(companyId: string, platform: Platform, shopId: string): Promise<ShopRow> {
  return withCompany(companyId, async () => {
    const row = await ownShop(shopId);
    if (row.platform !== platform) throw notFound();
    return row;
  });
}

/**
 * Callback OAuth: kiểm `state`, adapter đổi `params` (mọi query sàn trả trừ `state`) lấy các gian hàng, tạo hoặc nối lại.
 * Body cũ `{ code, state }` coi như `params = { code }` (21 §18.6.3).
 * `state` có gian hàng cần nối lại (`shp`, #398): sàn trả không có seller đó thì 409 `shop_mismatch`, bỏ token vừa nhận.
 * Thứ tự lỗi: 422 `oauth_state_invalid` → 409 `company_mismatch` → 404 (gian hàng trong `state` không còn) → đổi mã →
 * 409 `shop_mismatch` → 409 `shop_connected_elsewhere`. Ba lỗi đầu ném trước khi đổi mã nên mã uỷ quyền chưa bị tiêu.
 */
export async function connectByCode(
  raw: string,
  actor: Actor,
  input: { state?: string | undefined; params?: Record<string, string> | undefined; code?: string | undefined },
): Promise<ShopCallbackResult> {
  const { platform, adapter } = platformOf(raw);
  const claims = input.state
    ? await verifyPurposeToken('oauth', input.state).catch((err: unknown) => {
        if (err instanceof PurposeTokenError) return null;
        throw err;
      })
    : null;
  if (!claims?.cid || claims.sub !== actor.accountId || claims.plt !== platform) {
    throw new AppError(422, 'oauth_state_invalid', 'Phiên kết nối đã hết hạn hoặc không hợp lệ');
  }
  if (claims.cid !== actor.companyId) throw await companyMismatch(claims.cid, actor.companyId);
  const target = claims.shp ? await reconnectTarget(actor.companyId, platform, claims.shp) : null;
  const params = input.params ?? { code: input.code! };
  // Lời gọi sàn lúc nối (đổi mã, đếm sản phẩm) tính vào phần hạn mức của công ty đang nối (#215).
  return forCompany(actor.companyId, async () => {
    const connections = await onMarketplace(async () => atLeastOne(await adapter.exchangeCode(params)));
    await assertTarget(actor.companyId, platform, target, connections);
    return attachAll(platform, actor, connections, 'oauth', target);
  });
}

/** Có gian hàng cần nối lại mà sàn trả không có seller đó: 409 `shop_mismatch` (#398). Gọi ngoài giao dịch, trước `attachAll`. */
async function assertTarget(companyId: string, platform: Platform, target: ShopRow | null, connections: ShopConnection[]): Promise<void> {
  if (target && !connections.some((c) => c.externalShopId === target.externalShopId)) {
    throw await shopMismatch(companyId, platform, target, connections);
  }
}

/**
 * Nối lại gian hàng `target` mà sàn trả seller khác (đăng nhập nhầm tài khoản trên sàn, 21 §18.4, #398): bỏ token vừa nhận,
 * không ghi gì. `actual` là gian hàng đầu sàn trả; tên đọc trong công ty đang nối nên seller chưa có, hay đang gắn công ty
 * khác, đều là `null`. Lỗi của người dùng nên log `warn`, không ghi token hay `params`.
 */
async function shopMismatch(
  companyId: string,
  platform: Platform,
  target: ShopRow,
  connections: ShopConnection[],
): Promise<AppError> {
  const first = connections[0]!;
  const known = await withCompany(companyId, () => findShopByExternal(platform, first.externalShopId));
  logger.warn(
    { companyId, shopId: target.id, expected: target.externalShopId, actual: connections.map((c) => c.externalShopId) },
    'Nối lại gian hàng nhưng sàn trả seller khác',
  );
  return new AppError(409, 'shop_mismatch', 'Tài khoản sàn vừa uỷ quyền không phải gian hàng đang kết nối lại', {
    expected: { name: target.shopName, externalShopId: target.externalShopId },
    actual: { name: known?.shopName ?? null, externalShopId: first.externalShopId },
  });
}

/**
 * Người bấm đổi công ty giữa lúc mở trang uỷ quyền và lúc sàn trả về (21 §18.7.4): `expected` là công ty trong `state`,
 * `actual` là công ty trong token. Ném trước khi đổi `code`, nên không nhận token sàn nào, không ghi gian hàng nào.
 */
async function companyMismatch(expectedId: string, actualId: string): Promise<AppError> {
  const names = await getCompanies([expectedId, actualId]);
  const ref = (id: string) => ({ id, name: names.get(id)?.name ?? '' });
  return new AppError(409, 'company_mismatch', 'Phiên kết nối được mở ở công ty khác công ty đang chọn', {
    expected: ref(expectedId),
    actual: ref(actualId),
  });
}

/**
 * Nối gian hàng bằng token lấy trên console của sàn (#103 B2, shop thử không đi OAuth được); adapter tự làm mới nếu cần.
 * `shopId` (Kết nối lại, #398) kiểm như `authorize-url` trước khi gọi sàn (404); token của seller khác thì 409 `shop_mismatch`.
 */
export async function connectByToken(
  raw: string,
  actor: Actor,
  input: { accessToken: string; refreshToken?: string | undefined; shopId?: string | undefined },
): Promise<ShopCallbackResult> {
  const { platform, adapter } = platformOf(raw);
  const target = input.shopId ? await reconnectTarget(actor.companyId, platform, input.shopId) : null;
  return forCompany(actor.companyId, async () => {
    const connections = await onMarketplace(async () =>
      atLeastOne(await adapter.connectWithToken({ accessToken: input.accessToken, refreshToken: input.refreshToken ?? null })),
    );
    await assertTarget(actor.companyId, platform, target, connections);
    return attachAll(platform, actor, connections, 'token', target);
  });
}

/** Uỷ quyền mà không ra gian hàng nào: ném trong `onMarketplace` để thành 409 `marketplace_rejected`, không 500. */
function atLeastOne(connections: ShopConnection[]): ShopConnection[] {
  if (connections.length === 0) throw new MarketplaceError('rejected', 'no_shop', 'Sàn không trả gian hàng nào cho lần uỷ quyền này');
  return connections;
}

const connectedElsewhere = () => new AppError(409, 'shop_connected_elsewhere', 'Gian hàng này đã kết nối ở công ty khác');

/** Cách nối của một lần ghi gian hàng, ghi vào nhật ký nối lại (#398). */
type ConnectVia = 'oauth' | 'token';

/**
 * Nối mọi gian hàng của một lần uỷ quyền, tất cả hoặc không (#200): kiểm "đã gắn công ty khác" cho từng gian hàng ngoài
 * giao dịch (role chủ bảng, RLS không che), ghi tất cả trong một `withCompany`, rồi mới chạy việc sau commit.
 * `target` (gian hàng cần nối lại, #398) bị khoá đầu giao dịch ghi: mất giữa lúc gọi sàn và lúc ghi thì 404, bỏ token vừa
 * nhận, không tạo gian hàng mới cho seller đó.
 */
async function attachAll(
  platform: Platform,
  actor: Actor,
  connections: ShopConnection[],
  via: ConnectVia,
  target: ShopRow | null,
): Promise<ShopCallbackResult> {
  const unique = [...new Map(connections.map((c) => [c.externalShopId, c])).values()];
  for (const c of unique) {
    const owner = await findLiveCompanyOf(platform, c.externalShopId);
    if (owner && owner !== actor.companyId) throw connectedElsewhere();
  }
  const adapter = adapterOf(platform);
  const counts = await Promise.all(unique.map((c) => remoteCounts(adapter, c)));
  let results: ShopConnectionItem[];
  try {
    results = await withCompany(actor.companyId, async () => {
      if (target) await lockShopOr404(target.id);
      const out: ShopConnectionItem[] = [];
      for (const [i, c] of unique.entries()) {
        const { productCount, skuCount } = counts[i]!;
        out.push({ ...(await writeShop(platform, actor, c, via)), remoteProductCount: productCount, remoteSkuCount: skuCount });
      }
      return out;
    });
  } catch (err) {
    if (pgError(err).constraint === 'shops_platform_external_live_uq') throw connectedElsewhere();
    throw err;
  }
  // Sau commit: gian hàng đã `active` (nối lại) thì chạy việc đang giữ và bật lại lịch (#102 A5).
  for (const result of results) {
    if (result.shop.status !== 'active') continue;
    const jobsRun = await releaseHeld(result.shop.id);
    await startShopJobs(result.shop.companyId, result.shop.id);
    await resumeOpenOrderPull(result.shop.companyId, result.shop.id);
    // Nối lại gian hàng đã thiết lập: kéo đơn ngay từ lần kéo thành công cuối (US-GH-14 dòng 1), không chờ vòng 5 phút.
    if (result.reconnect) await sendOrderPull(result.shop.companyId, result.shop.id);
    // Tồn chờ đẩy lúc mất uỷ quyền: lượt đồng bộ lấy đơn, đối chiếu rồi mới đẩy (25 E28, #223).
    if (result.reconnect) await sendListingSync(result.shop.companyId, result.shop.id);
    result.shop.pendingJobs = 0;
    if (result.reconnect) {
      result.reconnect.jobsRun = jobsRun;
      // Gian hàng ngắt rồi nối lại: đưa lên lại listing gỡ do ngắt theo trạng thái sàn (#219 A6).
      result.reconnect.relisted = await relistAfterReconnect(result.shop.companyId, result.shop.id);
    }
  }
  const { shop, created, reconnect } = results[0]!;
  return { shop, created, reconnect, shops: results };
}

/**
 * Cách đếm cho `remoteProductCount`, `remoteSkuCount`: `countRemote` của adapter (tổng sàn trả) nếu có; không thì đọc hết
 * SKU bằng `listSkus` (bỏ nhãn biến thể: thêm lời gọi, không đổi số), bỏ SKU `deleted`, đếm SKU và số `externalProductId`
 * khác nhau. Đã đọc hết danh sách nên có cả hai số.
 */
function countRemote(adapter: MarketplaceAdapter): ((accessToken: string) => Promise<RemoteCounts>) | null {
  if (adapter.countRemote) return adapter.countRemote.bind(adapter);
  const { listSkus } = adapter;
  if (!listSkus) return null;
  return async (accessToken) => {
    const skus = (await listSkus.call(adapter, accessToken, { labels: false })).filter((r) => r.state !== 'deleted');
    return { productCount: new Set(skus.map((r) => r.externalProductId)).size, skuCount: skus.length };
  };
}

/** Hạn tổng cho việc đếm hàng trên sàn lúc nối (§18.7.4): quá hạn thì cả hai số `null`, việc nối vẫn xong. */
const REMOTE_COUNT_MS = 10_000;

/** Chưa đọc được: cả hai số `null` (không trả 0 thay cho lỗi, 0 trông như gian hàng rỗng thật). */
const NO_COUNTS = { productCount: null, skuCount: null } as const;

/**
 * Số sản phẩm và số phân loại (SKU của sàn) người bán có trên sàn lúc nối (§18.7.4), không tính hàng đã xoá trên sàn. Hai
 * số có nghĩa cố định cho mọi sàn; `skuCount` null khi sàn không trả tổng số SKU và adapter không đọc hết danh sách.
 * Adapter có `countRemote` thì dùng, không thì đếm bằng `listSkus` như gợi ý ghép của thiết lập.
 * Gọi sàn ngoài giao dịch, các gian hàng của một lần nối đếm song song. Chỉ để hiện trên màn kết quả nên không chặn việc
 * nối: adapter không có cả hai hàm, gọi lỗi (mọi lỗi) hoặc quá `REMOTE_COUNT_MS` thì cả hai `null` (chưa đọc được), ghi log.
 * Lời gọi không nhận `AbortSignal` nên lời gọi quá hạn vẫn chạy nốt ở nền, kết quả bị bỏ.
 */
async function remoteCounts(
  adapter: MarketplaceAdapter,
  c: ShopConnection,
): Promise<{ productCount: number | null; skuCount: number | null }> {
  const count = countRemote(adapter);
  if (!count) return NO_COUNTS;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), REMOTE_COUNT_MS);
  });
  try {
    const result = await Promise.race([count(c.tokens.accessToken), timeout]);
    if (result === 'timeout') {
      logger.warn({ externalShopId: c.externalShopId, timeoutMs: REMOTE_COUNT_MS }, 'Đếm sản phẩm, phân loại trên sàn lúc nối quá hạn');
      return NO_COUNTS;
    }
    return result;
  } catch (err) {
    if (err instanceof MarketplaceError) {
      logger.warn({ externalShopId: c.externalShopId, kind: err.kind, platformCode: err.platformCode }, 'Không đếm được sản phẩm, phân loại trên sàn lúc nối');
    } else {
      logger.error({ err, externalShopId: c.externalShopId }, 'Lỗi khi đếm sản phẩm, phân loại trên sàn lúc nối');
    }
    return NO_COUNTS;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Tạo hoặc nối lại một gian hàng; gọi trong `withCompany`. Ghi đè gian hàng đã có (mọi trạng thái trước) thì ghi một dòng
 * nhật ký `update` `channel.shops` cùng giao dịch (#398): trạng thái, tên, hai hạn token trước và sau, kèm cách nối.
 * Không ghi token.
 */
async function writeShop(
  platform: Platform,
  actor: Actor,
  c: ShopConnection,
  via: ConnectVia,
): Promise<ShopConnectionResult & { previousStatus: ShopStatus | null }> {
  const existing = await findShopByExternal(platform, c.externalShopId);
  if (!existing) {
    const id = randomUUID();
    const row = await insertShop({
      id,
      companyId: actor.companyId,
      platform,
      externalShopId: c.externalShopId,
      shopName: c.shopName,
      region: c.region,
      status: 'connecting',
      ...tokenColumns(id, c.tokens),
    });
    await recordShopTransition({ shopId: id, from: null, to: 'connecting', action: 'connect', actorId: actor.accountId });
    return { shop: await shopView(row), created: true, reconnect: null, previousStatus: null };
  }

  const action = reconnectAction(existing.status, existing.orderCutoffAt);
  const to = action ? assertTransition(shopMachine, existing.status, action, { actor }).to : existing.status;
  const row = await updateShop(
    existing.id,
    { version: existing.version, status: existing.status },
    { ...tokenColumns(existing.id, c.tokens), shopName: c.shopName, status: to, disconnectedAt: null, lastError: null },
  );
  if (!row) throw new AppError(409, 'version_conflict', 'Gian hàng vừa được cập nhật, thử lại');
  await recordAudit({
    companyId: actor.companyId,
    actorId: actor.accountId,
    action: 'update',
    entityType: 'channel.shops',
    entityId: existing.id,
    // Không `operation`: Documents/21 M5 chưa có mã cho nối lại; `after.connectedVia` phân biệt với lần sửa thường.
    label: row.shopName,
    before: connectionAudit(existing),
    after: { ...connectionAudit(row), connectedVia: via },
  });
  if (action) {
    await recordShopTransition({ shopId: row.id, from: existing.status, to, action, actorId: actor.accountId });
  }
  // `relisted`, `jobsRun` điền sau khi commit (`attachAll`).
  const reconnect = action === 'reconnect' ? { pulledFrom: row.lastOrderSyncAt ?? row.orderCutoffAt, relisted: 0, jobsRun: 0 } : null;
  return { shop: await shopView(row), created: false, reconnect, previousStatus: existing.status };
}

/** Phần gian hàng ghi vào nhật ký nối lại: không có token. */
function connectionAudit(row: ShopRow) {
  return {
    status: row.status,
    shopName: row.shopName,
    accessExpiresAt: row.accessExpiresAt,
    refreshExpiresAt: row.refreshExpiresAt,
  };
}

/** Khoá dòng gian hàng tới hết giao dịch; id sai định dạng hoặc không thấy là 404. */
export async function lockShopOr404(id: string): Promise<ShopRow> {
  const row = isUuid(id) ? await lockShopRow(id) : undefined;
  if (!row) throw notFound();
  return row;
}

/** 409 `version_conflict` kèm `current` là gian hàng hiện tại. */
export async function versionConflict(row: ShopRow): Promise<AppError> {
  return new AppError(409, 'version_conflict', `Gian hàng "${row.shopName}" vừa được người khác cập nhật`, { current: await shopView(row) });
}

/**
 * Kiểm ngắt được theo thứ tự Documents/21 §18.6.1: 404, `invalid_transition`, `version_conflict`, `shop_has_open_orders`.
 * Khoá dòng gian hàng tới hết giao dịch của bên gọi, nên đơn đang về (`order-pull.ts` khoá chia sẻ) không lọt.
 * Route gọi riêng một lần trước khi đẩy tồn 0; `disconnectShop` gọi lại trong giao dịch ngắt.
 */
export async function checkDisconnect(actor: Actor, id: string, version: number): Promise<{ row: ShopRow; to: ShopStatus }> {
  requireCompanyId('checkDisconnect');
  const row = await lockShopOr404(id);
  const { to } = assertTransition(shopMachine, row.status, 'disconnect', { actor });
  if (row.version !== version) throw await versionConflict(row);
  const openOrders = await countOpenOrders(id);
  if (openOrders > 0) assertNoOpenOrders(openOrders, await oldestOpenOrders(id, OPEN_ORDERS_LISTED));
  return { row, to };
}

/** Số đơn liệt kê ở 409 `shop_has_open_orders` (§18.7.8). */
const OPEN_ORDERS_LISTED = 20;

/** Đẩy tồn 0 (`zeroStock`) do route gọi trước, ngoài giao dịch (`listing-sync.ts` `pushZeroStock`). */
export async function disconnectShop(actor: Actor, id: string, input: { version: number }): Promise<Shop> {
  const { row, to } = await checkDisconnect(actor, id, input.version);
  // Dòng đã khoá và đã kiểm `version`, `status` nên cập nhật luôn trúng.
  const updated = (await updateShop(
    id,
    { version: input.version, status: row.status },
    {
      status: to,
      accessTokenEnc: null,
      refreshTokenEnc: null,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      authExpiresAt: null,
      disconnectedAt: new Date(),
      // Ngắt là bỏ lần thiết lập dở: nối lại cùng gian hàng thì làm lại từ đầu (Documents/21 §18.7.5 "Vòng đời nháp").
      setupDraft: null,
      setupDraftVersion: 0,
    },
  ))!;
  await recordShopTransition({ shopId: id, from: row.status, to, action: 'disconnect', actorId: actor.accountId });
  for (const listing of await delistForDisconnect(id)) {
    const to = listing.pending === 'deleted' ? listing.from : 'delisted';
    if (listing.pending !== 'deleted') {
      await recordTransition({ entityType: 'listings', entityId: listing.id, from: listing.from, to, action: 'delist', actorId: actor.accountId, reason: 'Ngắt gian hàng' });
    }
    if (listing.pending) {
      await recordTransition({ entityType: 'listings', entityId: listing.id, from: to, to, action: 'reject_mapping', actorId: actor.accountId, reason: DELISTED_REASON });
    }
  }
  for (const listing of await failPushingForDisconnect(id)) {
    await recordTransition({
      entityType: 'listings',
      entityId: listing.id,
      from: 'pushing',
      to: 'push_failed',
      action: 'fail',
      actorId: null,
      reason: 'Gian hàng đã ngắt',
    });
  }
  // Ngắt thì bỏ lịch và việc đang giữ (§18.1). Giao dịch lỗi sau bước này thì gian hàng còn `active` mà thiếu lịch:
  // worker khởi động lại sẽ đặt lại (`reconcileShopJobs`).
  await stopShopJobs(id);
  await dropHeld(id);
  return shopView(updated);
}

/** Trạng thái của listing mới khi nối lại, theo trạng thái sàn (#219 A6); `deleted` thì không tạo. */
const RELIST_STATUS: Record<RemoteState, ListingStatus | null> = {
  live: 'live',
  review: 'under_review',
  hold: 'platform_hold',
  // Seller tắt sản phẩm trên sàn trong lúc gian hàng ngắt.
  inactive: 'hidden',
  rejected: 'rejected',
  deleted: null,
};

/**
 * Nối lại gian hàng đã ngắt (25 §6.1, #219 A6): listing gỡ do ngắt (`delisted_by_disconnect`, còn là dòng hiện hành của
 * biến thể) mà sàn còn sản phẩm thì tạo dòng mới theo trạng thái sàn, trỏ dòng cũ (`replaces_listing_id`), chép SellerSku,
 * ảnh, mã sàn, chờ đẩy giá và tồn. Gọi sau commit của lần nối, ngoài giao dịch; mỗi dòng một giao dịch. Trả số dòng đã
 * tạo. Lỗi (sàn, token) chỉ ghi log và trả 0: không chặn việc nối, người dùng đẩy lại tay được.
 */
async function relistAfterReconnect(companyId: string, shopId: string): Promise<number> {
  const inCompany = <T>(fn: () => Promise<T>) => withCompany(companyId, fn);
  try {
    // Dòng "không quản tồn" (không có biến thể) lấy theo mã SKU sàn; giữ quyết định duyệt cũ vì cùng SKU sàn, CEO đã
    // duyệt, ngắt không phải người dùng đổi ý (#220 đợt 2, Thành chốt 12/11/2026).
    const rows = (await inCompany(async () => [...(await currentListingRows(shopId)), ...(await currentUnmanagedRows(shopId))])).filter(
      (r) => r.status === 'delisted' && r.delistedByDisconnect && r.sellerSku,
    );
    if (!rows.length) return 0;
    const { adapter, accessToken } = await inCompany(() => shopSession(shopId));
    const remote = await onMarketplace(() => adapter.getSkus(accessToken, rows.map((r) => r.sellerSku!)));
    let relisted = 0;
    for (const row of rows) {
      const r = remoteOf(remote, row.externalSkuId, row.sellerSku!);
      const status = r ? RELIST_STATUS[r.state] : null;
      if (!r || !status) continue;
      try {
        await inCompany(async () => {
          const created = await insertListing({
            companyId,
            shopId,
            mode: row.mode,
            variantId: row.variantId,
            approvedBy: row.approvedBy,
            mappingRequestedBy: row.mappingRequestedBy,
            mappingSelfApproved: row.mappingSelfApproved,
            sellerSku: row.sellerSku,
            status,
            externalProductId: r.externalProductId,
            externalSkuId: r.externalSkuId,
            externalImageUrls: row.externalImageUrls,
            hiddenBy: status === 'hidden' ? 'platform' : null,
            rejectReason: status === 'rejected' ? (r.rejectReason ?? NO_REASON) : null,
            platformStock: r.quantity,
            replacesListingId: row.id,
            contentSource: row.contentSource,
            // Mốc tên trên sàn giữ của dòng cũ (#396): người bán đổi tên trong lúc ngắt thì cờ vẫn bật ở lượt đọc sau.
            remoteTitleAtMatch: row.remoteTitleAtMatch,
            remoteTitleEnAtMatch: row.remoteTitleEnAtMatch,
            remoteTitleMatchedAt: row.remoteTitleMatchedAt,
            remoteTitleChangedAt: row.remoteTitleChangedAt,
          });
          await recordTransition({ entityType: 'listings', entityId: created.id, from: null, to: status, action: 'relist', actorId: null, reason: 'Kết nối lại gian hàng' });
        });
        relisted++;
      } catch (err) {
        // Người dùng vừa đẩy biến thể này (đã có dòng chưa gỡ): giữ dòng đó.
        const constraint = pgError(err).constraint;
        if (constraint !== 'listings_shop_variant_uq' && constraint !== 'listings_shop_external_sku_uq') throw err;
      }
    }
    return relisted;
  } catch (err) {
    if (err instanceof MarketplaceError || err instanceof AppError) {
      logger.warn({ shopId, code: err instanceof AppError ? err.code : err.kind }, 'Không đưa lên lại listing gỡ do ngắt khi nối lại');
    } else {
      logger.error({ err, shopId }, 'Lỗi khi đưa lên lại listing gỡ do ngắt');
    }
    return 0;
  }
}

/** SKU trên sàn của listing cũ: đúng mã SKU sàn nếu có, không thì theo SellerSku; ưu tiên bản chưa xoá. */
function remoteOf(remote: readonly RemoteSku[], externalSkuId: string | null, sellerSku: string): RemoteSku | undefined {
  const same = remote.filter((s) => (externalSkuId ? s.externalSkuId === externalSkuId : s.sellerSku === sellerSku));
  return same.find((s) => s.state !== 'deleted') ?? same[0];
}

// Mất uỷ quyền và làm mới token ở `shop-tokens.ts` (#201); giữ đường import cũ cho `index.ts`, `background.ts`.
export { loseShopAuth, markNeedsReauth, refreshShopToken } from './shop-tokens.ts';
