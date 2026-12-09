// Thiết lập lần đầu (#104, #198; Documents/21 §18.2, §18.6.2): ghép listing có sẵn trên sàn, gian hàng
// `connecting → active`. Mốc kéo đơn do BE đặt bằng lúc thiết lập (không nhận từ người dùng, §18.7.6). Gian hàng đầu tiên
// của công ty buộc kiểm kê đầu kỳ (`stocktake`): lập phiếu qua cổng inventory, gian hàng ở chế độ chờ kiểm kê tới khi
// phiếu ghi sổ. Gọi sàn ngoài giao dịch.
import { Decimal } from 'decimal.js';
import { assertTransition, canSelfApprove, recordTransition } from '../../../core/index.ts';
import { withCompany } from '../../../../shared/db/client.ts';
import { moduleOfPermission } from '../../../../shared/auth/company-access.ts';
import { pgError } from '../../../../shared/db/pg-error.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import { missingSteps, type SetupDecision, type SetupDraft, changedOf } from '../domain/setup-draft.ts';
import { setupGate } from '../domain/selling-readiness.ts';
import { returnWindowError, shopMachine } from '../domain/shop.ts';
import { listListingRows, nameSimilarities } from '../repository/listings.ts';
import { listRemoteSkuRows, remoteSkuIdsOf, upsertRemoteSkus } from '../repository/remote-skus.ts';
import { lockCompanySetup, readSetupDraft, setupStateOfCompany, updateShop } from '../repository/shops.ts';
import { insertListing } from './listing-writes.ts';
import { requestRemoteSkusRefresh } from './remote-skus.ts';
import { refreshState } from '../domain/remote-skus-refresh.ts';
import type { ShopRow } from '../repository/shops.ts';
import { stocktakePort } from './stocktake-port.ts';
import { syncListings } from './listing-sync.ts';
import { capabilitiesOf } from './marketplaces/index.ts';
import type { RemoteSku, RemoteState } from './marketplaces/common.ts';
import { sendOpenOrderPull, startShopJobs } from './shop-jobs.ts';
import { recordShopTransition } from './shop-transition.ts';
import { sendSpecFromMatch } from './spec-from-match.ts';
import { PLATFORM_SKU_MAX, type PlatformProductInput } from '../../../product/index.ts';
import { getEffectiveConfig, vnDate } from '../../../finance/index.ts';
import { refreshSellingReadiness } from './selling-readiness.ts';
import { targetForPrice } from '../domain/price-filter.ts';
import { foldVi } from '../domain/fold-vi.ts';
import { shopPriceConfig } from './price-inputs.ts';
import type { ListingVariant, ProductPort } from './product-port.ts';
import { type Actor, onMarketplace, ownShop, type Shop, shopSession, shopView } from './shops.ts';

export interface SetupSuggestion {
  externalSkuId: string;
  title: string;
  /** `sku`: SKU người bán trùng SKU Commerio; `name`: tên giống từ `NAME_MATCH_MIN`; `none`: không tìm được (§18.7.5). */
  match: 'sku' | 'name' | 'none';
  /** Độ giống tên 0..1, chỉ có khi `match = 'name'`. */
  score: number | null;
  variantId: string | null;
  sku: string | null;
  available: number | null;
  platformStock: number;
  /** URL ảnh đầu tiên của sản phẩm trên sàn; null khi sàn không trả hay adapter không đọc được (§18.7.5, #282). */
  imageUrl: string | null;
  /** Trạng thái sản phẩm trên sàn đã chuẩn hoá (`RemoteSku.state`); SKU đã xoá không có trong gợi ý (§18.7.5, #282). */
  status: Exclude<RemoteState, 'deleted'>;
  /** Tạo được SKU kho từ SKU sàn này (#500, §18.7.5): có SKU người bán hợp lệ chưa là SKU kho, người xem có quyền tạo sản phẩm. */
  canCreate: boolean;
  /** Lý do không tạo được, có khi và chỉ khi `canCreate = false`. */
  cannotCreateReason: CannotCreateReason | null;
}

export type CannotCreateReason = 'no_seller_sku' | 'sku_too_long' | 'sku_taken' | 'no_permission';

type Suggestion = SetupSuggestion & {
  externalProductId: string;
  sellerSku: string;
  /** Tên sản phẩm trên sàn (bỏ phần nhãn biến thể của `title`), nhãn, giá: dùng khi tạo SKU kho (#500). */
  productName: string;
  variantLabel: string | null;
  price: string | null;
};

/** Quyền tạo sản phẩm của catalog (#500): tạo SKU kho từ SKU sàn không vòng qua quyền này. */
const PRODUCT_MANAGE = 'catalog.product.manage';
export const canManageProducts = (actor: Actor) =>
  actor.permissions.includes(PRODUCT_MANAGE) && actor.enabledModules.includes(moduleOfPermission(PRODUCT_MANAGE));

/**
 * Lý do không tạo được SKU kho từ SKU sàn có SKU người bán này (#500, §18.7.5); null là tạo được. `variants`: mọi biến thể
 * của công ty, kể cả lưu trữ (SKU lưu trữ vẫn chiếm mã).
 */
export function createBlocker(variants: readonly { sku: string }[], actor: Actor) {
  const allSkus = new Set(variants.map((v) => v.sku));
  const mayCreate = canManageProducts(actor);
  return (sellerSku: string): CannotCreateReason | null =>
    !sellerSku
      ? 'no_seller_sku'
      : sellerSku.length > PLATFORM_SKU_MAX
        ? 'sku_too_long'
        : allSkus.has(sellerSku)
          ? 'sku_taken'
          : mayCreate
            ? null
            : 'no_permission';
}

/** `title` của SKU thuộc sản phẩm nhiều SKU là "tên - nhãn" (TikTok, #282): bỏ đuôi để có tên sản phẩm. */
export function productNameOf(r: { title: string; variantLabel?: string | null | undefined; sellerSku: string; externalSkuId: string }) {
  for (const tail of [r.variantLabel, r.sellerSku, r.externalSkuId]) {
    if (tail && r.title.endsWith(` - ${tail}`)) return r.title.slice(0, -(tail.length + 3));
  }
  return r.title;
}

/** Ngưỡng `similarity()` của pg_trgm để nhận gợi ý theo tên (Documents/21 §18.7.5). */
const NAME_MATCH_MIN = 0.4;
// Ghép tên so mọi cặp (SKU sàn × biến thể), không dùng được index. Trần số cặp và thời gian để một gian hàng lớn không
// giữ CPU của DB: đo 06/11/2026 trên PG 17 cục bộ, 1e6 cặp ≈ 3,2 giây, 9e6 cặp ≈ 30 giây (#198 worklog).
const NAME_PAIRS_MAX = 1_000_000;
const NAME_MATCH_TIMEOUT_MS = 10_000;
// Trần số cặp qua ngưỡng trả về Node: tên gần giống hàng loạt thì 1e6 cặp đều qua, giữ hết sẽ tốn hàng trăm MB (review).
const NAME_ROWS_MAX = 50_000;

/** Tên biến thể kho để so: tên sản phẩm cộng nhãn thuộc tính, bỏ dấu, chữ thường (#565, Documents/21 §18.12). */
const variantName = (v: ListingVariant) => foldVi([v.productName, v.attributesLabel].filter(Boolean).join(' '));

/**
 * Tên SKU sàn để so (#565): tên sản phẩm (bỏ đuôi " - nhãn" TikTok đã ghép) cộng `variantLabel`, bỏ dấu, chữ thường; không
 * có nhãn thì tiêu đề. Lazada trả cùng tên sản phẩm cho mọi SKU, nhãn (`saleProp`) mới phân biệt được.
 */
const remoteName = (r: MatchCandidate) => {
  const label = r.variantLabel?.trim();
  if (!label) return foldVi(r.title.trim());
  const base = r.title.endsWith(` - ${label}`) ? r.title.slice(0, -(label.length + 3)) : r.title;
  return foldVi(`${base.trim()} ${label}`);
};

/**
 * Các giá trị của một nhãn biến thể: bỏ dấu, chữ thường, bỏ dấu câu, tách theo chữ và số ("Trắng, M", "trang / m" như nhau).
 */
const labelTokens = (label: string | null | undefined) =>
  [...new Set(foldVi(label ?? '').split(/[^\p{L}\p{N}]+/u).filter(Boolean))].sort().join(' ');

/** Phần SKU sàn mà lõi ghép cần (`RemoteSku` khi gọi sàn, dòng `remote_skus` khi đọc bản sao). */
export interface MatchCandidate {
  title: string;
  sellerSku: string;
  externalProductId: string;
  /** Nhãn biến thể sàn trả (bản sao lưu từ #565); thiếu thì SKU của sản phẩm sàn nhiều SKU không ghép theo tên. */
  variantLabel?: string | null | undefined;
}

/**
 * Lõi gợi ý ghép (#198, Documents/21 §18.7.5), dùng chung cho thiết lập và trang Liên kết SKU (§18.9 R2): `remote[i]` →
 * biến thể trong `open`, theo SKU trước rồi theo tên (`score` null là ghép theo SKU). Gọi trong `withCompany`.
 */
export async function suggestMatches(
  remote: readonly MatchCandidate[],
  open: readonly ListingVariant[],
  /**
   * Số SKU mỗi sản phẩm sàn trên cả gian hàng, khi `remote` chỉ là một phần (SKU chưa liên kết của một trang, #565): sản
   * phẩm 3 SKU đã liên kết 2 thì SKU còn lại vẫn là SKU của sản phẩm nhiều SKU. Không truyền thì đếm trong `remote`.
   */
  productSkuTotals?: ReadonlyMap<string, number>,
) {
  const chosen = new Map<number, { variant: ListingVariant; score: number | null }>();
  const taken = new Set<string>();
  const bySku = new Map(open.map((v) => [v.sku, v]));
  remote.forEach((r, i) => {
    const v = bySku.get(r.sellerSku);
    if (!v || taken.has(v.id)) return;
    chosen.set(i, { variant: v, score: null });
    taken.add(v.id);
  });
  // Tên chỉ phân biệt được biến thể khi tiêu đề là của riêng một SKU: Lazada trả tên sản phẩm cho mọi SKU của nó, nên
  // nhiều SKU cùng tiêu đề sẽ hoà điểm và ghép nhầm màu, cỡ (#198 diff-review P2). SKU không có SKU người bán thì kéo đơn
  // không tra được biến thể, không gợi ý. SKU của sản phẩm nhiều SKU mà sàn không cho nhãn biến thể (`variantLabel`) thì
  // tiêu đề chỉ khác nhau ở SKU người bán, không nói màu, cỡ nào: cũng không ghép theo tên (#282 diff-review).
  const titleCount = new Map<string, number>();
  const productSkuCount = new Map<string, number>();
  // Đếm trên tên kèm nhãn đã bỏ dấu: SKU Lazada cùng sản phẩm trùng tiêu đề nhưng khác nhãn thì vẫn ghép được (#565).
  const names = remote.map(remoteName);
  for (const [i, r] of remote.entries()) {
    titleCount.set(names[i]!, (titleCount.get(names[i]!) ?? 0) + 1);
    productSkuCount.set(r.externalProductId, (productSkuCount.get(r.externalProductId) ?? 0) + 1);
  }
  const unlabeledVariant = (r: MatchCandidate) =>
    (productSkuTotals?.get(r.externalProductId) ?? productSkuCount.get(r.externalProductId)!) > 1 && !r.variantLabel?.trim();
  const restRemote = remote.flatMap((r, i) =>
    chosen.has(i) || !r.sellerSku || titleCount.get(names[i]!)! > 1 || unlabeledVariant(r) ? [] : [i],
  );
  const restVariants = open.filter((v) => !taken.has(v.id));
  let nameMatchSkipped = restRemote.length * restVariants.length > NAME_PAIRS_MAX;
  const pairs =
    restRemote.length && restVariants.length && !nameMatchSkipped
      ? await nameSimilarities(
          restRemote.map((i) => names[i]!),
          restVariants.map(variantName),
          NAME_MATCH_MIN,
          NAME_MATCH_TIMEOUT_MS,
          NAME_ROWS_MAX,
        )
      : [];
  if (pairs === null) nameMatchSkipped = true;
  else {
    // SKU sàn có nhãn biến thể thật (`variantLabel`) chỉ ghép theo tên với biến thể có cùng các giá trị thuộc tính: nhãn cỡ
    // một ký tự gần như không đổi điểm trigram, "Áo thun basic - Trắng, M" với "Áo thun basic Trắng / L" vẫn 0.83 (#282
    // review chéo I-1).
    const fitting = pairs.filter((p) => {
      const label = remote[restRemote[p.left]!]!.variantLabel;
      return !label || labelTokens(label) === labelTokens(restVariants[p.right]!.attributesLabel);
    });
    // Ngược chiều: sản phẩm của biến thể giống nhất có từ hai biến thể qua ngưỡng thì tên sàn không chỉ ra được màu, cỡ
    // nào; không gợi ý, để người dùng chọn (#198 diff-review vòng 2). `pairs` xếp điểm giảm dần nên cặp đầu của mỗi SKU là
    // cặp giống nhất.
    const bestProduct = new Map<number, string>();
    const perProduct = new Map<string, number>();
    for (const p of fitting) {
      const product = restVariants[p.right]!.productId;
      if (!bestProduct.has(p.left)) bestProduct.set(p.left, product);
      perProduct.set(`${p.left} ${product}`, (perProduct.get(`${p.left} ${product}`) ?? 0) + 1);
    }
    const ambiguous = (left: number) => perProduct.get(`${left} ${bestProduct.get(left)}`)! > 1;
    for (const p of fitting) {
      const i = restRemote[p.left]!;
      const v = restVariants[p.right]!;
      if (chosen.has(i) || taken.has(v.id) || ambiguous(p.left)) continue;
      chosen.set(i, { variant: v, score: p.score });
      taken.add(v.id);
    }
  }
  return { chosen, taken, nameMatchSkipped };
}

/**
 * Gợi ý ghép (#198, Documents/21 §18.7.5): mọi SKU người bán trên sàn (bỏ sản phẩm đã xoá), mỗi SKU một dòng. Ghép theo
 * SKU trước, phần còn lại theo tên sản phẩm kèm nhãn biến thể bằng `similarity()` của pg_trgm, nhận từ 0.4, tham lam theo
 * điểm giảm dần; mỗi biến thể gợi ý một lần. Số cặp vượt `NAME_PAIRS_MAX`, cặp qua ngưỡng vượt `NAME_ROWS_MAX` hay câu quá giờ thì bỏ ghép theo tên
 * (`nameMatchSkipped`). Biến thể lưu trữ hay đã có listing ở gian hàng này không được gợi ý. Sàn
 * chưa có `listSkus` thì chỉ đọc được SKU trùng SKU Commerio (`getSkus`).
 */
async function suggestions(port: ProductPort, actor: Actor, shopId: string) {
  const inCompany = <T>(fn: () => Promise<T>) => withCompany(actor.companyId, fn);
  const { shop, adapter, accessToken } = await inCompany(async () => {
    const session = await shopSession(shopId);
    assertTransition(shopMachine, session.shop.status, 'finish_setup', { actor });
    return session;
  });
  const { variants, listed } = await inCompany(async () => ({
    variants: await port.variants(),
    listed: new Set((await listListingRows(shop.id)).map((l) => l.variantId)),
  }));
  const open = variants.filter((v) => !v.archived && !listed.has(v.id));
  // Sàn đọc được cả gian hàng (`listSkus`): lấy SKU sàn từ bản sao `remote_skus`, không gọi sàn trong request. Đọc trọn shop
  // lớn (Lazada lật mọi trang `/products/get`, rồi đọc kho) quá 15 giây FE chờ (staging 03/12/2026, gian hàng thật); bản sao
  // làm mới ở bước Liên kết SKU sàn (`remote-products`, nút Tải lại) và việc nền (#361). Người dùng đã quyết định trên chính
  // bản sao này, nháp so `baseline` với nó (`changed`). Sàn chưa có `listSkus` thì chỉ tra SKU trùng SKU Commerio (vài lời
  // gọi) và lưu phần đó như trước.
  let remote: RemoteSku[];
  if (adapter.listSkus) {
    remote = await snapshotSkus(actor, shop);
  } else {
    const startedAt = new Date();
    const fetched = open.length ? await onMarketplace(() => adapter.getSkus(accessToken, open.map((v) => v.sku))) : [];
    await inCompany(() => upsertRemoteSkus(shop.id, fetched, startedAt));
    remote = fetched.filter((r) => r.state !== 'deleted');
  }

  const { chosen, taken, nameMatchSkipped } = await inCompany(() => suggestMatches(remote, open));
  const available = taken.size ? await inCompany(() => port.availableOf([...taken])) : new Map<string, number>();
  const cannotCreate = createBlocker(variants, actor);
  const offered: Suggestion[] = remote.map((r, i) => {
    const c = chosen.get(i);
    // Gợi ý theo tên chỉ là đoán: người dùng bỏ gợi ý thì vẫn tạo được (gợi ý theo SKU thì SKU đã có, `sku_taken`).
    const reason = cannotCreate(r.sellerSku);
    return {
      externalProductId: r.externalProductId,
      externalSkuId: r.externalSkuId,
      sellerSku: r.sellerSku,
      title: r.title,
      match: !c ? 'none' : c.score === null ? 'sku' : 'name',
      score: c?.score ?? null,
      variantId: c?.variant.id ?? null,
      sku: c?.variant.sku ?? null,
      available: c ? (available.get(c.variant.id) ?? 0) : null,
      platformStock: r.quantity,
      imageUrl: r.imageUrl ?? null,
      status: r.state as Exclude<RemoteState, 'deleted'>,
      canCreate: reason === null,
      cannotCreateReason: reason,
      productName: productNameOf(r),
      variantLabel: r.variantLabel ?? null,
      price: r.price ?? null,
    };
  });
  return { offered, variants, listed, nameMatchSkipped };
}

/**
 * SKU sàn của gian hàng từ bản sao `remote_skus` (bản sao không giữ SKU đã xoá). Chưa có bản sao (chưa lần đọc trọn nào
 * xong) thì xếp lượt tải nền nếu chưa có lượt chờ (giao dịch riêng, để lượt vẫn còn khi request trả lỗi) rồi 409
 * `remote_skus_not_synced`: hoàn tất trên danh sách rỗng sẽ bỏ sót mọi SKU đang bán.
 */
async function snapshotSkus(actor: Actor, shop: ShopRow): Promise<RemoteSku[]> {
  if (!shop.remoteSkusSyncedAt) {
    if (refreshState(shop, new Date()).status === 'idle') await withCompany(actor.companyId, () => requestRemoteSkusRefresh(shop));
    throw new AppError(
      409,
      'remote_skus_not_synced',
      'Commerio đang tải danh sách SKU trên sàn. Mở bước Liên kết SKU sàn, chờ tải xong rồi hoàn tất thiết lập',
    );
  }
  const rows = await withCompany(actor.companyId, () => listRemoteSkuRows(shop.id));
  return rows.map((r) => ({
    externalProductId: r.externalProductId,
    externalSkuId: r.externalSkuId,
    sellerSku: r.sellerSku,
    title: r.title,
    state: r.state,
    rejectReason: null,
    quantity: r.quantity,
    variantLabel: r.variantLabel,
    imageUrl: r.imageUrl,
    ...(r.price !== null ? { price: r.price } : {}),
  }));
}

interface Picked {
  externalSkuId: string;
  externalProductId: string;
  sellerSku: string;
  title: string;
  variantId: string;
  platformStock: number;
}

interface SetupChoice {
  externalSkuIds?: string[] | undefined;
  decisions?:
    | { externalSkuId: string; variantId: string | null; create?: boolean | undefined; unmanaged?: boolean | undefined }[]
    | undefined;
  /** Nhóm hàng cho sản phẩm tạo từ SKU sàn; bắt buộc khi có dòng `create` (#500). */
  createGroupId?: string | undefined;
  /** Từ nháp (#569): danh mục sản phẩm theo từng sản phẩm sàn có dòng `create`; thay `createGroupId`. */
  createGroups?: ReadonlyMap<string, string> | undefined;
}

export const CANNOT_CREATE: Record<CannotCreateReason, string> = {
  no_seller_sku: 'Sàn chưa có SKU người bán. Đặt SKU trên sàn rồi Tải lại',
  sku_too_long: `SKU người bán dài quá ${PLATFORM_SKU_MAX} ký tự`,
  sku_taken: 'SKU người bán đã là SKU kho, chọn liên kết thay vì tạo',
  no_permission: 'Bạn không có quyền tạo sản phẩm',
};

/**
 * SKU sàn sẽ thành listing. `decisions` (§18.7.5): biến thể người dùng chọn, `null` bỏ qua; lỗi theo dòng ghi vào
 * `errors["decisions.<i>"]`. `externalSkuIds` (cũ, giữ tới hết đợt 2): nhận biến thể gợi ý. Gửi cả hai là lỗi.
 */
function pickListings(
  { offered, variants, listed }: Awaited<ReturnType<typeof suggestions>>,
  input: SetupChoice,
  errors: Record<string, string>,
  toCreate: { index: number; suggestion: Suggestion }[] = [],
  unmanaged: Suggestion[] = [],
): Picked[] {
  if (input.decisions && input.externalSkuIds) {
    errors.decisions = 'Chỉ gửi một trong `decisions` hoặc `externalSkuIds`';
    return [];
  }
  if (!input.decisions) {
    const ids = new Set(input.externalSkuIds ?? []);
    const picked = offered.flatMap((s) => (s.variantId && ids.has(s.externalSkuId) ? [{ ...s, variantId: s.variantId }] : []));
    if (picked.length !== ids.size) errors.externalSkuIds = 'Có SKU sàn không còn để liên kết';
    return picked;
  }
  const byExternal = new Map(offered.map((s) => [s.externalSkuId, s]));
  const byId = new Map(variants.map((v) => [v.id, v]));
  const seenSkus = new Set<string>();
  const seenVariants = new Set<string>();
  const seenCreateSkus = new Set<string>();
  const picked: Picked[] = [];
  input.decisions.forEach((d, i) => {
    const s = byExternal.get(d.externalSkuId);
    if (d.unmanaged) {
      // Không quản tồn (§18.7.5 `unmanaged`): listing `unmanaged`, không biến thể.
      const error = !s ? 'SKU sàn không có trong gợi ý' : d.variantId !== null ? 'Không quản tồn thì không chọn biến thể' : seenSkus.has(d.externalSkuId) ? 'SKU sàn bị chọn hai lần' : null;
      seenSkus.add(d.externalSkuId);
      if (error) errors[`decisions.${i}`] = error;
      else unmanaged.push(s!);
      return;
    }
    if (d.create) {
      const error = !s
        ? 'SKU sàn không có trong gợi ý'
        : d.variantId !== null
          ? 'Tạo SKU kho thì không chọn biến thể'
          : seenSkus.has(d.externalSkuId)
            ? 'SKU sàn bị chọn hai lần'
            : !s.canCreate
              ? CANNOT_CREATE[s.cannotCreateReason!]
              : seenCreateSkus.has(s.sellerSku)
                ? 'Hai SKU sàn cùng SKU người bán'
                : null;
      seenSkus.add(d.externalSkuId);
      if (error) errors[`decisions.${i}`] = error;
      else {
        seenCreateSkus.add(s!.sellerSku);
        toCreate.push({ index: i, suggestion: s! });
      }
      return;
    }
    const v = d.variantId === null ? undefined : byId.get(d.variantId);
    const error = !s
      ? 'SKU sàn không có trong gợi ý'
      : d.variantId !== null && !s.sellerSku
        ? 'SKU sàn chưa có SKU người bán, đặt trên sàn trước rồi liên kết'
        : seenSkus.has(d.externalSkuId)
        ? 'SKU sàn bị chọn hai lần'
        : d.variantId === null
          ? null
          : !v
            ? 'Biến thể không thuộc công ty'
            : v.archived
              ? 'Biến thể đã lưu trữ'
              : listed.has(v.id)
                ? 'Variant đã liên kết listing khác của gian hàng này'
                : seenVariants.has(v.id)
                  ? 'Biến thể đã chọn cho SKU sàn khác'
                  : null;
    seenSkus.add(d.externalSkuId);
    if (error) errors[`decisions.${i}`] = error;
    else if (s && v) {
      seenVariants.add(v.id);
      picked.push({ ...s, variantId: v.id });
    }
  });
  if (toCreate.length && !input.createGroupId && !input.createGroups) errors.createGroupId = 'Chọn danh mục sản phẩm cho sản phẩm tạo từ sàn';
  return picked;
}

/** Công ty chưa có gian hàng nào xong thiết lập (có mốc, không chờ kiểm kê) thì gian hàng này là đầu tiên (#198 A1). */
export async function companySetupState(actor: Actor, shopId: string) {
  const state = await withCompany(actor.companyId, () => setupStateOfCompany(shopId));
  return { firstShopOfCompany: !state.hasSetUpShop, awaitingStocktake: state.awaitingStocktake };
}

export const awaitingError = (number: string) => `Công ty đang chờ phiếu kiểm kho đầu kỳ ${number} hoàn thành`;

/**
 * SKU sàn và gợi ý ghép mà `POST /setup` kiểm `decisions` trên đó (đọc bản sao, `suggestions`), dạng gợi ý của §18.7.5.
 * Không có route riêng (FE đọc `GET remote-products`, cùng lõi `suggestMatches`); test integration kiểm luật gợi ý qua đây.
 */
export async function setupCandidates(port: ProductPort, actor: Actor, shopId: string) {
  const { offered, nameMatchSkipped } = await suggestions(port, actor, shopId);
  const items = offered.map(({ externalProductId: _p, sellerSku: _s, productName: _n, variantLabel: _l, price: _c, ...s }) => s);
  return { suggestions: items, unmatchedRemote: items.filter((s) => s.match === 'none').length, nameMatchSkipped };
}

/**
 * `GET /setup` (21 §18.7.5): mốc kéo đơn dự kiến, gian hàng đầu tiên, nháp. Chỉ đọc DB, không gọi sàn, không tính gợi ý:
 * danh sách SKU sàn và gợi ý ghép ở `GET remote-products` (§18.12). Kiểm như lúc hoàn tất: gian hàng phải `connecting` còn
 * token (409 `shop_not_connected`, `invalid_transition`).
 */
export async function setupPreview(actor: Actor, shopId: string) {
  await withCompany(actor.companyId, async () => {
    const { shop } = await shopSession(shopId);
    assertTransition(shopMachine, shop.status, 'finish_setup', { actor });
  });
  const { firstShopOfCompany } = await companySetupState(actor, shopId);
  // Nháp thiết lập (#569, §18.7.5): `draft` null và `draftVersion` 0 khi chưa có; `changed` so SKU sàn lúc xác nhận với bản vừa đọc.
  const saved = await withCompany(actor.companyId, () => readSetupDraft(shopId));
  const draft = saved?.draft ?? null;
  // `changed` so với toàn bộ bản sao SKU sàn (lọc SKU đã liên kết sẽ báo "đã xoá" nhầm).
  const remoteSkuIds = draft ? await withCompany(actor.companyId, () => remoteSkuIdsOf(shopId)) : [];
  return {
    proposedCutoffAt: new Date(),
    firstShopOfCompany,
    draft: draft ? { ...draft, changed: changedOf(draft.baseline, remoteSkuIds) } : null,
    draftVersion: saved?.version ?? 0,
  };
}

type LegacySetupInput = SetupChoice & {
  openingStock: 'push' | 'stocktake';
  returnWindowDays?: number | null | undefined;
  /** Có khi hoàn tất từ nháp: kiểm lại dưới khoá dòng gian hàng trong giao dịch ghi (§18.7.5). */
  draftVersion?: number;
};

/** Nháp phải đủ ba mốc và đúng `draftVersion` bên gọi giữ; dùng cả lúc đọc đầu và lúc kiểm lại dưới khoá. */
function assertDraftReady(saved: { draft: SetupDraft | null; version: number }, draftVersion: number): SetupDraft {
  const missing = saved.draft ? missingSteps(saved.draft) : (['link_skus', 'assign_groups', 'stock_sync'] as const);
  if (!saved.draft || missing.length) {
    throw new AppError(409, 'setup_draft_incomplete', 'Chưa xác nhận đủ các bước thiết lập', { missing });
  }
  if (draftVersion !== saved.version) {
    throw new AppError(409, 'version_conflict', 'Bản nháp thiết lập vừa được cập nhật, tải lại', {
      current: { draft: saved.draft, draftVersion: saved.version },
    });
  }
  return saved.draft;
}

/** Hoàn tất từ nháp (#569, §18.7.5 `POST /setup { draftVersion }`): đủ ba mốc, đúng `draftVersion`, rồi chạy luật trên nội dung nháp. */
async function inputOfDraft(actor: Actor, shopId: string, draftVersion: number): Promise<LegacySetupInput> {
  const saved = await withCompany(actor.companyId, async () => {
    await ownShop(shopId);
    return readSetupDraft(shopId);
  });
  if (!saved) throw new AppError(404, 'not_found', 'Không tìm thấy gian hàng');
  if (saved.status !== 'connecting') {
    throw new AppError(409, 'invalid_transition', 'Gian hàng không ở bước thiết lập', { current: saved.status });
  }
  const draft = assertDraftReady(saved, draftVersion);
  return {
    draftVersion,
    decisions: draft.decisions.map((d: SetupDecision) => ({
      externalSkuId: d.externalSkuId,
      variantId: d.action === 'link' ? d.variantId : null,
      ...(d.action === 'create' ? { create: true } : {}),
      ...(d.action === 'unmanaged' ? { unmanaged: true } : {}),
    })),
    createGroups: new Map(draft.createGroups.map((g) => [g.externalProductId, g.groupId])),
    openingStock: draft.openingStock!,
    returnWindowDays: draft.returnWindowDays,
  };
}

/** `POST /setup`: có `draftVersion` thì hoàn tất từ nháp, không thì body cũ (bỏ ở PR sau của #569). */
export async function finishSetup(
  port: ProductPort,
  actor: Actor,
  shopId: string,
  body: Partial<LegacySetupInput> & { draftVersion?: number | undefined },
) {
  return finishSetupWith(port, actor, shopId, body.draftVersion !== undefined ? await inputOfDraft(actor, shopId, body.draftVersion) : (body as LegacySetupInput));
}

async function finishSetupWith(
  port: ProductPort,
  actor: Actor,
  shopId: string,
  input: LegacySetupInput,
): Promise<{ shop: Shop; matched: number; created: number; stocktakeNumber: string | null }> {
  const wantsCreate = !!input.decisions?.some((d) => d.create);
  // Tạo sản phẩm là việc của catalog (#500): thiếu quyền thì 403, không vòng qua quyền catalog.
  if (wantsCreate && !canManageProducts(actor)) throw new AppError(403, 'forbidden', 'Bạn không có quyền tạo sản phẩm');
  // SKU sàn từ bản sao (nhãn biến thể đã có, cần cho dòng tạo SKU kho #500); không gọi sàn trong request.
  const candidates = await suggestions(port, actor, shopId);
  const current = await withCompany(actor.companyId, () => ownShop(shopId));
  const { returnWindow } = capabilitiesOf(current.platform);
  const { firstShopOfCompany, awaitingStocktake } = await companySetupState(actor, shopId);
  const errors: Record<string, string> = {};
  if (awaitingStocktake) errors.openingStock = awaitingError(awaitingStocktake);
  else if (firstShopOfCompany && input.openingStock === 'push') errors.openingStock = 'Gian hàng đầu tiên của công ty phải kiểm kê đầu kỳ';
  const toCreate: { index: number; suggestion: Suggestion }[] = [];
  const unmanaged: Suggestion[] = [];
  const picked = pickListings(candidates, input, errors, toCreate, unmanaged);
  if (toCreate.length && !port.createFromPlatform) errors.decisions = 'Chưa tạo được SKU kho từ SKU sàn';
  const returnWindowInvalid = returnWindowError(returnWindow, input.returnWindowDays);
  if (returnWindowInvalid) errors.returnWindowDays = returnWindowInvalid;
  if (Object.keys(errors).length) throw new AppError(422, 'validation_failed', 'Dữ liệu không hợp lệ', { errors });
  // Hỏi sàn ngoài giao dịch (gian hàng có thể vừa sửa trên Seller Center), sau mọi lỗi rẻ; sàn lỗi thì không chặn. Gian hàng
  // không ở `connecting` thì `assertTransition` dưới trả 409, không gọi sàn.
  const readiness = current.status === 'connecting' ? await refreshSellingReadiness(actor.companyId, shopId) : null;

  const stocktake = await withCompany(actor.companyId, async () => {
    // Kiểm lại dưới khoá của công ty: thiết lập của gian hàng khác (vd vừa vào chế độ chờ kiểm kê) chạy song song thì
    // lần sau thấy kết quả của lần trước (A12, #198 diff-review N2). Index một phần vẫn chặn hai phiếu.
    await lockCompanySetup(actor.companyId);
    const now = await setupStateOfCompany(shopId);
    const raced = now.awaitingStocktake
      ? awaitingError(now.awaitingStocktake)
      : !now.hasSetUpShop && input.openingStock === 'push'
        ? 'Gian hàng đầu tiên của công ty phải kiểm kê đầu kỳ'
        : null;
    if (raced) throw new AppError(422, 'validation_failed', 'Dữ liệu không hợp lệ', { errors: { openingStock: raced } });
    const { shop } = await shopSession(shopId);
    const { to } = assertTransition(shopMachine, shop.status, 'finish_setup', { actor });
    // Hoàn tất từ nháp: lượt làm mới bản sao SKU sàn (việc nền, `reconcileSetupDraft`) và `PUT /setup/draft` có thể chen
    // vào sau khi đọc gợi ý ở trên. Đọc lại dưới khoá dòng gian hàng; lệch thì 409, không hoàn tất trên quyết định đã cũ.
    if (input.draftVersion !== undefined) {
      const locked = await readSetupDraft(shopId, true);
      assertDraftReady(locked ?? { draft: null, version: 0 }, input.draftVersion);
    }
    // Bán được ngay sau thiết lập (onboarding 09/12/2026): phải có phí đang áp dụng (cùng điều kiện chặn đăng ở `push-check`)
    // và sàn không báo rõ là chưa bán được. Kiểm sau các lỗi trạng thái, nháp để mã lỗi cũ giữ nguyên.
    const feeActive = (await getEffectiveConfig('fee', shop.id, vnDate(new Date()))) !== undefined;
    const gate = setupGate(shop.id, feeActive, readiness);
    if (gate) throw new AppError(409, gate.code, gate.message, gate.details);
    if (toCreate.length) {
      picked.push(...(await createFromRemote(port, actor, shop, (productId) => input.createGroups?.get(productId) ?? input.createGroupId, toCreate)));
    }
    const matched: string[] = [];
    for (const p of picked) {
      const row = await insertListing({
        companyId: actor.companyId,
        shopId: shop.id,
        variantId: p.variantId,
        externalSkuId: p.externalSkuId,
        externalProductId: p.externalProductId,
        sellerSku: p.sellerSku,
        status: 'live',
        platformStock: p.platformStock,
        contentSource: 'platform',
        // Mốc tên trên sàn (#396): tên vừa đọc, cùng lượt đã lưu vào bản sao; tên tiếng Anh lấy ở lần ghi bản sao sau.
        remoteTitleAtMatch: p.title,
      });
      await recordTransition({ entityType: 'listings', entityId: row.id, from: null, to: 'live', action: 'match', actorId: actor.accountId });
      matched.push(row.id);
    }
    // Không quản tồn (§18.7.5 `unmanaged`): cùng luật hai người với ghép tay (`matchListing`): người tự duyệt được (CEO,
    // công ty một người) thì listing `unmanaged` có hiệu lực ngay và ghi nhật ký tự duyệt; người khác thì ghi yêu cầu chờ CEO
    // duyệt (`pendingMode`), listing chưa vào bước tính tồn.
    const selfOk = unmanaged.length ? await canSelfApprove(actor.accountId) : false;
    for (const s of unmanaged) {
      const base = {
        companyId: actor.companyId,
        shopId: shop.id,
        mode: 'unmanaged' as const,
        externalSkuId: s.externalSkuId,
        externalProductId: s.externalProductId,
        sellerSku: s.sellerSku,
        status: 'live' as const,
        platformStock: s.platformStock,
        contentSource: 'platform' as const,
        remoteTitleAtMatch: s.title,
      };
      const row = await insertListing(
        selfOk
          ? { ...base, mappingRequestedBy: actor.accountId, approvedBy: actor.accountId, mappingSelfApproved: true }
          : { ...base, pendingMode: 'unmanaged', pendingRequestedBy: actor.accountId, pendingRequestedAt: new Date() },
      );
      const step = { entityType: 'listings', entityId: row.id, from: null, to: 'live', actorId: actor.accountId };
      if (selfOk) {
        await recordTransition({ ...step, action: 'match', selfApproved: true, audit: { entityType: 'channel.listings', label: s.sellerSku || s.externalSkuId } });
      } else {
        await recordTransition({ ...step, action: 'request_mapping' });
      }
    }
    // Bản tạm của cổng (chưa có #245) ném 501: cả giao dịch rollback, gian hàng vẫn `connecting` (Documents/21 §18.7.9).
    const doc =
      input.openingStock === 'stocktake' ? await stocktakePort().createOpeningStocktake(shop.id, { actorId: actor.accountId }) : null;
    const updated = await updateShop(
      shop.id,
      { version: shop.version, status: shop.status, ...(input.draftVersion !== undefined ? { draftVersion: input.draftVersion } : {}) },
      {
        status: to,
        orderCutoffAt: new Date(),
        openingStocktakeId: doc?.documentId ?? null,
        openingStocktakeNumber: doc?.number ?? null,
        openingStockMode: input.openingStock,
        openOrdersPulledAt: null,
        stockPushedAt: null,
        // Mốc lấy đơn mới: lượt lấy đơn đầu tiên đặt lại (#223).
        ordersPulledOkAt: null,
        // Sàn `platform_status` luôn null; sàn `days` đã kiểm có số ở trên (#362).
        returnWindowDays: returnWindow === 'days' ? (input.returnWindowDays ?? null) : null,
        // Hoàn tất thì bỏ nháp (§18.7.5 "Vòng đời nháp").
        setupDraft: null,
        setupDraftVersion: 0,
      },
    );
    if (!updated) throw new AppError(409, 'version_conflict', 'Gian hàng vừa được cập nhật, thử lại');
    await recordShopTransition({ shopId: shop.id, from: shop.status, to, action: 'finish_setup', actorId: actor.accountId });
    // Lượt kéo đơn còn mở đi chung giao dịch: thiết lập rollback thì không có việc (#198 AC-12).
    await sendOpenOrderPull(actor.companyId, shop.id);
    // Spec theo category trên sàn của SKU vừa ghép (#400 lát 12), cùng giao dịch.
    await sendSpecFromMatch(actor.companyId, shop.id, matched);
    return doc;
  }).catch((err: unknown) => {
    // Hai gian hàng cùng lập phiếu đầu kỳ một lúc: index một phần chặn phiếu thứ hai (#198 A12).
    if (pgError(err).constraint === 'shops_one_opening_stocktake_uq') {
      throw new AppError(422, 'validation_failed', 'Dữ liệu không hợp lệ', {
        errors: { openingStock: 'Công ty đang chờ một phiếu kiểm kho đầu kỳ khác hoàn thành' },
      });
    }
    throw err;
  });
  // Gian hàng đã `active`: đặt lịch việc nền trước khi gọi sàn, đồng bộ lỗi thì lịch vẫn chạy lại (#102).
  await startShopJobs(actor.companyId, shopId);
  // Listing vừa ghép chờ đồng bộ: đẩy giá chuẩn ngay; tồn chỉ đẩy sau lượt kéo đơn còn mở và khi không chờ kiểm kê (A10).
  await syncListings(port, actor.companyId, shopId);
  const shop = await withCompany(actor.companyId, async () => shopView((await shopSession(shopId)).shop));
  return { shop, matched: picked.length, created: toCreate.length, stocktakeNumber: stocktake?.number ?? null };
}

/** Giá chuẩn, giá muốn bán của SKU kho tạo từ giá niêm yết trên sàn (#500), theo phí hiện tại của gian hàng. */
export async function remotePrices(shopId: string) {
  const config = await shopPriceConfig(shopId);
  return (raw: string | null) => {
    const standardPrice = raw !== null && /^\d+(\.\d+)?$/.test(raw) ? new Decimal(raw).toDecimalPlaces(0, Decimal.ROUND_HALF_UP).toFixed() : null;
    const targetNetPrice = standardPrice && config.fee ? targetForPrice(standardPrice, config.fee, config.taxPct) : null;
    return { standardPrice, targetNetPrice };
  };
}

/**
 * Tạo SKU kho cho các dòng `create` (#500, §18.7.5) trong giao dịch hoàn tất, gom theo sản phẩm trên sàn (một sản phẩm cha).
 * Catalog kiểm lại dưới khoá SKU của công ty; lỗi (SKU vừa bị tạo nơi khác, nhóm sai) thì 422 theo dòng, rollback cả thiết lập.
 */
async function createFromRemote(
  port: ProductPort,
  actor: Actor,
  shop: { id: string; shopName: string },
  groupOf: (externalProductId: string) => string | undefined,
  rows: readonly { index: number; suggestion: Suggestion }[],
): Promise<Picked[]> {
  const byProduct = new Map<string, { index: number; suggestion: Suggestion }[]>();
  for (const row of rows) byProduct.set(row.suggestion.externalProductId, [...(byProduct.get(row.suggestion.externalProductId) ?? []), row]);
  // Giá chuẩn = giá niêm yết trên sàn; giá muốn bán tính ngược theo phí của gian hàng để bộ lọc giá ra đúng giá đó (không
  // sinh giá chờ xác nhận). Gian hàng chưa có phí thì giá muốn bán để trống (Thành chốt 20/11/2026).
  const pricesOf = await remotePrices(shop.id);
  // Mỗi danh mục sản phẩm một lần gọi catalog (nháp cho chọn danh mục theo từng sản phẩm sàn, #569).
  const byGroup = new Map<string, PlatformProductInput[]>();
  const noGroup: string[] = [];
  for (const [productId, group] of byProduct) {
    const groupId = groupOf(productId);
    if (!groupId) {
      noGroup.push(productId);
      continue;
    }
    byGroup.set(groupId, [
      ...(byGroup.get(groupId) ?? []),
      {
        name: group[0]!.suggestion.productName,
        variants: group.map(({ suggestion: s }) => ({ key: s.externalSkuId, sku: s.sellerSku, label: s.variantLabel, ...pricesOf(s.price) })),
      },
    ]);
  }
  if (noGroup.length) {
    throw new AppError(422, 'validation_failed', 'Dữ liệu không hợp lệ', {
      errors: { createGroups: 'Chọn danh mục sản phẩm cho mọi sản phẩm sàn sắp tạo' },
      externalProductIds: noGroup.slice(0, 50),
    });
  }
  const variantIds = new Map<string, string>();
  for (const [groupId, products] of byGroup) {
    const result = await port.createFromPlatform!({ companyId: actor.companyId, accountId: actor.accountId }, groupId, products, {
      shopId: shop.id,
      shopName: shop.shopName,
    });
    if (!result.ok) {
      const errors: Record<string, string> = {};
      if (result.groupError) errors.createGroupId = result.groupError;
      for (const row of rows) {
        const message = result.errors.get(row.suggestion.externalSkuId);
        if (message) errors[`decisions.${row.index}`] = message;
      }
      throw new AppError(422, 'validation_failed', 'Dữ liệu không hợp lệ', { errors });
    }
    for (const [k, v] of result.variantIds) variantIds.set(k, v);
  }
  return rows.map(({ suggestion: s }) => ({ ...s, variantId: variantIds.get(s.externalSkuId)! }));
}
