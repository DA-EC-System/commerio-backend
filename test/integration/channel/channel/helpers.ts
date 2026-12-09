import {
  type MarketplaceAdapter,
  MarketplaceError,
  type SellerInfo,
  type DeclaredCapabilities,
} from '#src/modules/channel/channel/service/marketplaces/common.ts';
import request from 'supertest';
import type { ModuleContext } from '#src/shared/module.ts';
import { loadCompanyAccess } from '#src/modules/core/index.ts';
import { productPort } from '#src/modules/channel/channel/service/product-port.ts';
import { runRemoteSkusRefresh } from '#src/modules/channel/channel/service/remote-skus.ts';
import { setupCandidates } from '#src/modules/channel/channel/service/setup.ts';
import type { Actor } from '#src/modules/channel/channel/service/shops.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';

const unsupported = async (): Promise<never> => {
  throw new MarketplaceError('unsupported');
};

/** Năng lực mặc định của adapter giả: như Lazada (Documents/21 §18.6.3). */
export const FAKE_CAPABILITIES: DeclaredCapabilities = {
  listingReview: true,
  hideBy: 'deactivate',
  splitLevel: 'unit',
  returnWindow: 'days',
};

/**
 * Adapter giả: năng lực không truyền vào thì báo `unsupported`, để test chỉ khai phần mình dùng.
 * Truyền `getSeller` (một token là một seller) thì `connectWithToken` tự dựng như Lazada: có refresh token thì làm mới
 * một lần bằng `refreshToken`, không có thì hạn để trống.
 */
export function fakeAdapter(
  overrides: Partial<MarketplaceAdapter> & { getSeller?: (accessToken: string) => Promise<SellerInfo> },
): MarketplaceAdapter {
  const { getSeller, ...rest } = overrides;
  const adapter: MarketplaceAdapter = {
    name: 'Sàn giả',
    capabilities: FAKE_CAPABILITIES,
    connectMethods: () => [],
    authorizeUrl: () => {
      throw new MarketplaceError('unsupported');
    },
    exchangeCode: unsupported,
    connectWithToken: getSeller
      ? async ({ accessToken, refreshToken }) => {
          const tokens = refreshToken
            ? await adapter.refreshToken(refreshToken)
            : { accessToken, refreshToken: null, accessExpiresAt: null, refreshExpiresAt: null };
          return [{ ...(await getSeller(tokens.accessToken)), tokens }];
        }
      : unsupported,
    refreshToken: unsupported,
    uploadImage: unsupported,
    createProduct: unsupported,
    getSkus: unsupported,
    updatePriceQuantity: unsupported,
    deactivate: unsupported,
    ...rest,
  };
  return adapter;
}

/**
 * Đưa gian hàng vừa nối (`connecting`) sang `active` như đã thiết lập trước #198 (có mốc, lượt đơn mở coi như xong, không
 * giữ tồn), không qua `POST /setup`. Đẩy listing chỉ khi gian hàng `active` (Documents/21 §18.6.4, 409 `shop_not_active`).
 */
export async function activateShop(shopId: string): Promise<void> {
  await testPool().query(
    "update channel.shops set status = 'active', order_cutoff_at = now(), open_orders_pulled_at = now() where id = $1",
    [shopId],
  );
}

/**
 * Cấu hình phí đang áp dụng của gian hàng, ghi thẳng bảng (role chủ bảng), không qua luồng duyệt. Từ 21 §18.9 R5 gian hàng
 * chưa có phí không đăng được (`fee_not_configured`); mặc định phí 0 để giá đăng như trước (giá chuẩn khi chưa có giá muốn bán).
 */
export async function seedFeeConfig(companyId: string, shopId: string, payload: object = { fixedPct: 0, transactionPct: 0, servicePct: 0, optionalPct: 0, returnFee: 0 }) {
  // Hoàn tất thiết lập đã cần phí (onboarding 09/12/2026) nên gian hàng thường có sẵn một bản: gọi lại thì thay payload,
  // không chèn bản thứ hai (EXCLUDE `config_versions_no_overlap`).
  const updated = await testPool().query(
    `update finance.config_versions set payload = $3 where company_id = $1 and kind = 'fee' and shop_id = $2 and status = 'active'`,
    [companyId, shopId, JSON.stringify(payload)],
  );
  if (updated.rowCount) return;
  await testPool().query(
    `insert into finance.config_versions (company_id, kind, shop_id, status, payload, effective_from, created_by, approved_by, approved_at)
     values ($1, 'fee', $2, 'active', $3, '2026-01-01', gen_random_uuid(), gen_random_uuid(), now())`,
    [companyId, shopId, JSON.stringify(payload)],
  );
}

/**
 * Spec sàn của sản phẩm (#400 lát 15): dữ liệu đẩy dựng thẳng bằng spec thay cho ghép danh mục cũ (bỏ ở BE3).
 * Mỗi sản phẩm một dòng `version = 1`, trục của biến thể ánh xạ `__custom`; sản phẩm đã có spec của sàn thì giữ.
 */
export async function seedSpecs(
  companyId: string,
  platform: string,
  externalCategoryId: string,
  variants: readonly { productId: string; attributes?: readonly { attributeId: string }[] }[],
  attributes: Record<string, string | string[]> = {},
): Promise<void> {
  const byProduct = new Map<string, Record<string, string>>();
  for (const v of variants) {
    const axes = byProduct.get(v.productId) ?? {};
    for (const a of v.attributes ?? []) axes[a.attributeId] = '__custom';
    byProduct.set(v.productId, axes);
  }
  for (const [productId, axisMap] of byProduct) {
    await testPool().query(
      `insert into channel.product_specs (company_id, product_id, platform, external_category_id, attributes, axis_map, source, version)
       values ($1, $2, $3, $4, $5, $6, 'push', 1) on conflict (product_id, platform) do nothing`,
      [companyId, productId, platform, externalCategoryId, JSON.stringify(attributes), JSON.stringify(axisMap)],
    );
  }
}

/**
 * Dựng hoặc làm mới bản sao SKU sàn của gian hàng như bấm Tải lại ở bước Liên kết SKU sàn: đánh lượt chờ rồi chạy việc nền
 * `channel.remote_skus_refresh` (đọc trọn `listSkus` của adapter). `GET`, `POST /setup` không gọi sàn, đọc bản sao này.
 * Đọc lỗi thì ném.
 */
export async function syncRemoteSkus(companyId: string, shopId: string): Promise<void> {
  await testPool().query("update channel.shops set remote_skus_refresh_requested_at = now() where id = $1", [shopId]);
  await runRemoteSkusRefresh({ companyId, shopId }, { attempt: 1, lastAttempt: true });
  const { rows } = await testPool().query<{ error: unknown; requested: Date | null }>(
    'select remote_skus_full_error as error, remote_skus_refresh_requested_at as requested from channel.shops where id = $1',
    [shopId],
  );
  if (rows[0]?.requested || rows[0]?.error) throw new Error(`Không dựng được bản sao SKU sàn: ${JSON.stringify(rows[0])}`);
}

/**
 * Gợi ý ghép của thiết lập (`setupCandidates`, danh sách `POST /setup` kiểm `decisions`) với quyền của người mang `token`
 * trong công ty (`loadCompanyAccess`, như route dựng `actor`). Cổng sản phẩm là bản giả của test (`setProductPort`).
 */
export async function setupCandidatesAs(token: string, companyId: string, shopId: string): Promise<Awaited<ReturnType<typeof setupCandidates>>> {
  const me = await request(testApp()).get('/api/v1/identity/me').set('Authorization', `Bearer ${token}`);
  const accountId = me.body.account.id as string;
  const access = await loadCompanyAccess(accountId, companyId);
  if (!access) throw new Error('Người mang token không thuộc công ty');
  const { permissions, enabledModules } = access;
  const actor: Actor = { accountId, companyId, permissions, enabledModules };
  return setupCandidates(productPort({} as ModuleContext), actor, shopId);
}
