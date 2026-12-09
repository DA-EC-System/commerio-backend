// Onboarding bán được (09/12/2026): "Hoàn tất thiết lập gian hàng" cần phí đang áp dụng và sàn không báo chưa bán được;
// `Shop.sellingReadiness`, `Shop.feeConfigId`, `POST /shops/:id/readiness/recheck`; cổng `shopSetupState` cho onboarding.
import { randomUUID } from 'node:crypto';
import { Decimal } from 'decimal.js';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCompany } from '#src/shared/db/client.ts';
import type { ReadinessCheck } from '#src/modules/channel/channel/domain/selling-readiness.ts';
import { shopSetupState } from '#src/modules/channel/channel/repository/shops.ts';
import { MarketplaceError, type RemoteSku } from '#src/modules/channel/channel/service/marketplaces/common.ts';
import { registerAdapter, resetAdapters } from '#src/modules/channel/channel/service/marketplaces/index.ts';
import { setProductPort } from '#src/modules/channel/channel/service/product-port.ts';
import { createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { fakeAdapter, seedFeeConfig } from './helpers.ts';

const NOT_ELIGIBLE: ReadinessCheck = { code: 'shop_not_eligible', ok: false, message: 'Chưa đủ điều kiện', fixUrl: 'https://seller.test/' };
const HAS_WAREHOUSE: ReadinessCheck = { code: 'no_warehouse', ok: true, message: 'Đã có kho', fixUrl: null };

/** Sàn trả gì cho lần kiểm kế tiếp: danh sách mục, hoặc lỗi tạm. */
let marketplace: ReadinessCheck[] | 'down' = [HAS_WAREHOUSE];
const checkSellingReadiness = vi.fn(async (): Promise<ReadinessCheck[]> => {
  if (marketplace === 'down') throw new MarketplaceError('unavailable', '901');
  return marketplace;
});

setProductPort({
  variants: async () => [],
  standardPrices: async (ids) => new Map(ids.map((id) => [id, new Decimal(50000)])),
  productImageUrls: async () => new Map<string, string[]>(),
  availableOf: async (ids) => new Map(ids.map((id) => [id, 0])),
});
registerAdapter(
  'lazada',
  fakeAdapter({
    async getSeller(accessToken) {
      return { externalShopId: accessToken.slice(4), shopName: 'Shop bán được', region: 'VN' };
    },
    getSkus: async (): Promise<RemoteSku[]> => [],
    updatePriceQuantity: async () => [],
    checkSellingReadiness,
  }),
);
afterAll(() => {
  resetAdapters();
  setProductPort(null);
});

const app = () => request(testApp());
type Company = Awaited<ReturnType<typeof createCompany>>;

/** Công ty đã có một gian hàng thiết lập xong (để chọn `push`), cộng một gian hàng vừa nối, chưa có phí. */
async function connectingShop(): Promise<{ c: Company; shopId: string; auth: (r: request.Test) => request.Test }> {
  const c = await createCompany({ optionalModules: [] });
  await testPool().query(
    "insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at) values ($1, 'lazada', $2, 'Cũ', 'active', now())",
    [c.companyId, randomUUID()],
  );
  const auth = (r: request.Test) => r.set('Authorization', `Bearer ${c.ceo.token}`);
  const res = await auth(app().post('/api/v1/channel/shops/lazada/token')).send({ accessToken: `tok-${randomUUID().slice(0, 12)}` });
  expect(res.status).toBe(201);
  return { c, shopId: res.body.shop.id as string, auth };
}

const finish = (auth: (r: request.Test) => request.Test, shopId: string) =>
  auth(app().post(`/api/v1/channel/shops/${shopId}/setup`)).send({ externalSkuIds: [], openingStock: 'push', returnWindowDays: 7 });

const status = async (shopId: string) => (await testPool().query<{ status: string }>('select status from channel.shops where id = $1', [shopId])).rows[0]!.status;

beforeEach(() => {
  marketplace = [HAS_WAREHOUSE];
  checkSellingReadiness.mockClear();
});

describe('hoàn tất thiết lập gian hàng', () => {
  it('chưa có cấu hình phí đang áp dụng: 409 fee_not_configured, chỉ tới chỗ soạn phí, gian hàng vẫn connecting', async () => {
    const { shopId, auth } = await connectingShop();
    const res = await finish(auth, shopId);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'fee_not_configured', shopId, target: { kind: 'shop', field: 'fee_config' } });
    expect(await status(shopId)).toBe('connecting');
  });

  it('sàn báo chưa bán được: 409 shop_not_ready_to_sell kèm mục hỏng, kết quả kiểm đã lưu', async () => {
    const { c, shopId, auth } = await connectingShop();
    await seedFeeConfig(c.companyId, shopId);
    marketplace = [NOT_ELIGIBLE, HAS_WAREHOUSE];
    const res = await finish(auth, shopId);
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'shop_not_ready_to_sell', shopId, checks: [NOT_ELIGIBLE] });
    expect(await status(shopId)).toBe('connecting');
    const shop = await auth(app().get(`/api/v1/channel/shops/${shopId}`));
    expect(shop.body.sellingReadiness).toMatchObject({ checks: [NOT_ELIGIBLE, HAS_WAREHOUSE], error: null });
  });

  it('sàn lỗi khi kiểm: không chặn, hoàn tất được, lưu cảnh báo', async () => {
    const { c, shopId, auth } = await connectingShop();
    await seedFeeConfig(c.companyId, shopId);
    marketplace = 'down';
    const res = await finish(auth, shopId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await status(shopId)).toBe('active');
    const shop = await auth(app().get(`/api/v1/channel/shops/${shopId}`));
    expect(shop.body.sellingReadiness).toMatchObject({ checks: [], error: { message: expect.stringContaining('Kiểm tra lại') } });
  });

  it('có phí, sàn đạt: hoàn tất, có hỏi sàn đúng một lần', async () => {
    const { c, shopId, auth } = await connectingShop();
    await seedFeeConfig(c.companyId, shopId);
    const res = await finish(auth, shopId);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(checkSellingReadiness).toHaveBeenCalledTimes(1);
  });
});

describe('Shop.sellingReadiness, Shop.feeConfigId, kiểm lại', () => {
  it('gian hàng mới: chưa kiểm, chưa có phí; có phí thì feeConfigId là bản đang áp dụng', async () => {
    const { c, shopId, auth } = await connectingShop();
    const before = await auth(app().get(`/api/v1/channel/shops/${shopId}`));
    expect(before.body).toMatchObject({ sellingReadiness: null, feeConfigId: null });
    await seedFeeConfig(c.companyId, shopId);
    const { rows } = await testPool().query<{ id: string }>("select id from finance.config_versions where shop_id = $1 and kind = 'fee' and status = 'active'", [shopId]);
    const list = await auth(app().get('/api/v1/channel/shops'));
    expect(list.body.items.find((s: { id: string }) => s.id === shopId)).toMatchObject({ feeConfigId: rows[0]!.id });
  });

  it('POST readiness/recheck hỏi sàn, lưu, trả gian hàng; cổng shopSetupState thấy cùng kết quả', async () => {
    const { c, shopId, auth } = await connectingShop();
    marketplace = [NOT_ELIGIBLE, HAS_WAREHOUSE];
    const res = await auth(app().post(`/api/v1/channel/shops/${shopId}/readiness/recheck`));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: shopId, sellingReadiness: { checks: [NOT_ELIGIBLE, HAS_WAREHOUSE], error: null } });
    const state = await withCompany(c.companyId, () => shopSetupState());
    expect(state.current).toMatchObject({ id: shopId, sellingReadiness: { checks: [NOT_ELIGIBLE, HAS_WAREHOUSE] } });
  });

  it('kiểm lại gian hàng không có hoặc của công ty khác: 404', async () => {
    const { auth } = await connectingShop();
    const other = await connectingShop();
    expect((await auth(app().post(`/api/v1/channel/shops/${randomUUID()}/readiness/recheck`))).status).toBe(404);
    expect((await auth(app().post(`/api/v1/channel/shops/${other.shopId}/readiness/recheck`))).status).toBe(404);
  });
});
