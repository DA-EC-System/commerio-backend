// Bước ghép khi thiết lập gian hàng TikTok (#282): adapter TikTok thật, sàn giả nói đúng wire format Search Products 202502
// (lật `page_token`), qua route `GET /channel/shops/:id/setup`. Ghép theo `seller_sku` dùng chung luật với Lazada (#198).
import { randomUUID } from 'node:crypto';
import { inspect } from 'node:util';
import { Decimal } from 'decimal.js';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdapter, resetAdapters } from '#src/modules/channel/channel/service/marketplaces/index.ts';
import { createTiktokAdapter } from '#src/modules/channel/channel/service/marketplaces/tiktok.ts';
import { setStocktakePort } from '#src/modules/channel/channel/service/stocktake-port.ts';
import { type ListingVariant, setProductPort } from '#src/modules/channel/channel/service/product-port.ts';
import { AppError } from '#src/shared/errors/app-error.ts';
import { logger } from '#src/shared/logger.ts';
import { createCompany } from '../../helpers/company.ts';
import { testApp } from '../../helpers/http.ts';
import { seedFeeConfig, setupCandidatesAs, syncRemoteSkus } from './helpers.ts';

const config = { appKey: 'tk', appSecret: 'ts', serviceId: undefined, apiUrl: 'https://open.tiktok.test', authUrl: 'https://auth.tiktok.test' };
const ok = (data: unknown) => new Response(JSON.stringify({ code: 0, message: 'Success', request_id: 'r', data }), { status: 200 });

const shopId = String(7_100_000_000_000_000_000n + BigInt(Math.floor(Math.random() * 1e12)));
const cipher = `ROW_${randomUUID().replace(/-/g, '')}`;
const ACCESS = `TTP_${randomUUID().replace(/-/g, '')}`;

const tkSku = (id: string, sellerSku: string | undefined, quantity: number) => ({
  id,
  ...(sellerSku === undefined ? {} : { seller_sku: sellerSku }),
  inventory: [{ quantity, warehouse_id: 'w1' }],
  status_info: { status: 'NORMAL' },
});
// Hai trang như shop thử VN (gọi thật 09/11/2026): cốc hai SKU cùng tiêu đề, sản phẩm thiếu SKU người bán, sản phẩm đã xoá.
const pages: Record<string, unknown> = {
  '': {
    total_count: 5,
    next_page_token: 'p2',
    products: [
      { id: '1738338487553328657', title: 'Cốc sứ có quai 350ml', status: 'ACTIVATE', skus: [tkSku('1738338453674427921', 'CM-TEST-MUG-TRANG', 14), tkSku('1738338453674493457', 'CM-TEST-MUG-DEN', 0)] },
      { id: '1738350612753122833', title: 'Sandbox Default Test Product 1G', status: 'ACTIVATE', skus: [tkSku('1738350612634830353', undefined, 198)] },
    ],
  },
  p2: {
    total_count: 5,
    next_page_token: '',
    products: [
      { id: '1738417412913137169', title: 'Sản phẩm thử API Commerio', status: 'PENDING', skus: [tkSku('1738417427328763409', 'CM-TEST-202611061719', 5)] },
      { id: '1738417412913137170', title: 'Sản phẩm đã xoá', status: 'DELETED', skus: [tkSku('1738417427328763410', 'CM-DEL', 1)] },
      // Trùng SKU người bán với cốc trắng: biến thể chỉ được gợi ý cho một dòng.
      { id: '1738417412913137171', title: 'Cốc trắng bản cũ', status: 'ACTIVATE', skus: [tkSku('1738417427328763411', 'CM-TEST-MUG-TRANG', 2)] },
    ],
  },
};
const fetchFn = vi.fn<typeof fetch>(async (url, init) => {
  const u = new URL(String(url));
  if (u.pathname === '/authorization/202309/shops') return ok({ shops: [{ id: shopId, name: 'Commerio_Testing_Acc', region: 'VN', cipher, seller_type: 'LOCAL' }] });
  // Đếm lúc nối (`countRemote`): `status: DELETED`, `page_size` 1 để trừ sản phẩm đã xoá khỏi `total_count` của `ALL`.
  if (u.pathname === '/product/202502/products/search' && init?.body === '{"status":"DELETED"}') {
    return ok({ total_count: 1, next_page_token: 'd2', products: [{ id: '1738417412913137170', title: 'Sản phẩm đã xoá', status: 'DELETED', skus: [] }] });
  }
  if (u.pathname === '/product/202502/products/search') return ok(pages[u.searchParams.get('page_token') ?? '']);
  // Get Product 202309: nhãn biến thể của sản phẩm nhiều SKU (cốc), ảnh đầu tiên của mọi sản phẩm đọc được.
  if (u.pathname === '/product/202309/products/1738338487553328657') {
    return ok({
      id: '1738338487553328657',
      main_images: [{ uri: 'tos-maliva-i-o3syd03w52-us/mug', urls: ['https://p16-oec-va.ibyteimg.com/mug.jpeg'], width: 800, height: 800 }],
      skus: [
        { id: '1738338453674427921', sales_attributes: [{ id: '100000', name: 'Màu', value_id: '1', value_name: 'Trắng' }] },
        { id: '1738338453674493457', sales_attributes: [{ id: '100000', name: 'Màu', value_id: '2', value_name: 'Đen' }] },
      ],
    });
  }
  // Kiểm gian hàng bán được lúc hoàn tất thiết lập (onboarding 09/12/2026): có kho bán, prerequisites đạt.
  if (u.pathname === '/logistics/202309/warehouses') return ok({ warehouses: [{ id: 'W1', type: 'SALES_WAREHOUSE', is_default: true }] });
  return ok({});
});

const mugWhite: ListingVariant = {
  id: randomUUID(),
  productId: randomUUID(),
  productName: 'Cốc sứ Commerio',
  sku: 'CM-TEST-MUG-TRANG',
  attributesLabel: 'Trắng',
  productCode: 'SP-TEST',
  groupId: 'GROUP-TEST',
  attributes: [],
  archived: false,
  businessStatus: 'selling',
  description: null,
  weightG: 300,
  lengthMm: 100,
  widthMm: 100,
  heightMm: 100,
};

// Biến thể cùng tên với SKU đen trên sàn: ghép theo tên được nhờ tiêu đề có nhãn biến thể.
const mugBlack: ListingVariant = { ...mugWhite, id: randomUUID(), productId: randomUUID(), productName: 'Cốc sứ có quai 350ml', sku: 'CM-COC-DEN', attributesLabel: 'Đen' };

let company: Awaited<ReturnType<typeof createCompany>>;
beforeAll(async () => {
  registerAdapter('tiktok', createTiktokAdapter(config, fetchFn));
  setProductPort({
    variants: async (ids) => [mugWhite, mugBlack].filter((v) => !ids || ids.includes(v.id)),
    standardPrices: async (ids) => new Map(ids.map((id) => [id, new Decimal(50000)])),
    productImageUrls: async () => new Map<string, string[]>(),
    availableOf: async (ids) => new Map(ids.map((id) => [id, 9])),
  });
  company = await createCompany({ optionalModules: [] });
});
afterAll(() => {
  resetAdapters();
  setProductPort(null);
  setStocktakePort();
});

const detailCalls = () => fetchFn.mock.calls.map(([u]) => new URL(String(u)).pathname).filter((p) => p.startsWith('/product/202309/products/'));
const auth = (r: request.Test) => r.set('Authorization', `Bearer ${company.ceo.token}`);
let appShopId = '';

describe('thiết lập gian hàng TikTok: SKU có sẵn trên shop (#282)', () => {
  it('AC-1..AC-4: đọc hết các trang, mỗi SKU một dòng đúng mã SKU TikTok, tiêu đề kèm nhãn biến thể, ghép theo seller_sku; token, cipher không lộ', async () => {
    fetchFn.mockClear();
    const connected = await auth(request(testApp()).post('/api/v1/channel/shops/tiktok/token')).send({ accessToken: ACCESS });
    expect(connected.status).toBe(201);
    const shop = connected.body.shop as { id: string; status: string };
    appShopId = shop.id;
    await seedFeeConfig(company.companyId, appShopId);
    expect(shop.status).toBe('connecting');
    // Đếm lúc nối không lật trang, không đọc nhãn biến thể (review chéo S-3): trang đầu chưa chứa hết gian hàng
    // (`total_count` 5, trang 2 sản phẩm) nên số phân loại null; số sản phẩm = 5 trừ 1 đã xoá. Hai lời gọi Search.
    expect(connected.body.shops[0]).toMatchObject({ remoteProductCount: 4, remoteSkuCount: null });
    const countCalls = fetchFn.mock.calls.filter(([u]) => new URL(String(u)).pathname === '/product/202502/products/search');
    expect(countCalls.map(([u, i]) => [new URL(String(u)).searchParams.get('page_size'), new URL(String(u)).searchParams.get('page_token'), i?.body])).toEqual([
      ['100', null, '{"status":"ALL"}'],
      ['1', null, '{"status":"DELETED"}'],
    ]);
    expect(detailCalls()).toEqual([]);

    const logged: unknown[] = [];
    const spies = (['debug', 'info', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => void logged.push(args)) as never),
    );
    fetchFn.mockClear();
    // Lần đọc trọn của bản sao SKU sàn (bước Liên kết SKU sàn, việc nền #361); GET, POST /setup đọc bản sao.
    await syncRemoteSkus(company.companyId, shop.id);
    const preview = await auth(request(testApp()).get(`/api/v1/channel/shops/${shop.id}/setup`));
    const body = await setupCandidatesAs(company.ceo.token, company.companyId, shop.id);
    spies.forEach((s) => s.mockRestore());

    expect(preview.status).toBe(200);
    // AC-3: hai trang, trang sau gửi `page_token` của trang trước.
    const searches = fetchFn.mock.calls.map(([u]) => new URL(String(u))).filter((u) => u.pathname === '/product/202502/products/search');
    expect(searches.map((u) => u.searchParams.get('page_token'))).toEqual([null, 'p2']);
    expect(searches.every((u) => u.searchParams.get('shop_cipher') === cipher)).toBe(true);
    // Get Product (lần đọc trọn của bản sao đọc nhãn, ảnh mọi sản phẩm): sản phẩm nhiều SKU trước (nhãn biến thể), rồi sản
    // phẩm một SKU (ảnh); không gọi sản phẩm đã xoá.
    expect(detailCalls()).toEqual([
      '/product/202309/products/1738338487553328657',
      '/product/202309/products/1738350612753122833',
      '/product/202309/products/1738417412913137169',
      '/product/202309/products/1738417412913137171',
    ]);
    // Bản sao xếp theo tên trên sàn, không theo thứ tự sàn trả: so theo mã SKU.
    const rows = [...body.suggestions].sort((a, b) => a.externalSkuId.localeCompare(b.externalSkuId));
    // Ảnh đầu tiên (`main_images[0].urls[0]`), sản phẩm không có ảnh thì null; trạng thái sàn đã chuẩn hoá.
    expect(rows.map((s) => [s.imageUrl, s.status])).toEqual([
      ['https://p16-oec-va.ibyteimg.com/mug.jpeg', 'live'],
      ['https://p16-oec-va.ibyteimg.com/mug.jpeg', 'live'],
      [null, 'live'],
      [null, 'review'],
      [null, 'live'],
    ]);
    // AC-1: mọi SKU còn trên shop (bỏ sản phẩm đã xoá), `externalSkuId` là `skus[].id`; SKU của sản phẩm nhiều SKU có tiêu đề riêng.
    expect(rows.map((s) => [s.externalSkuId, s.title, s.platformStock])).toEqual([
      ['1738338453674427921', 'Cốc sứ có quai 350ml - Trắng', 14],
      ['1738338453674493457', 'Cốc sứ có quai 350ml - Đen', 0],
      ['1738350612634830353', 'Sandbox Default Test Product 1G', 198],
      ['1738417427328763409', 'Sản phẩm thử API Commerio', 5],
      ['1738417427328763411', 'Cốc trắng bản cũ', 2],
    ]);
    // AC-2: `seller_sku` trùng SKU Commerio thì gợi ý đúng biến thể; tiêu đề có nhãn thì ghép theo tên được.
    expect(rows[0]).toMatchObject({ match: 'sku', variantId: mugWhite.id, sku: 'CM-TEST-MUG-TRANG', available: 9, score: null });
    expect(rows[1]).toMatchObject({ match: 'name', variantId: mugBlack.id });
    // Mỗi biến thể gợi ý cho tối đa một dòng (gửi lại nguyên gợi ý không bị 422 `decisions.<i>`).
    expect(rows.slice(2).map((s) => [s.match, s.variantId])).toEqual([['none', null], ['none', null], ['none', null]]);
    expect(body.unmatchedRemote).toBe(3);
    // AC-4: token thô, token đã gói, cipher không có trong response hay log.
    const leak = new RegExp(`${ACCESS}|${cipher}|tts1\\.`);
    expect(JSON.stringify(preview.body)).not.toMatch(leak);
    expect(JSON.stringify(body)).not.toMatch(leak);
    expect(inspect(logged, { depth: 6 })).not.toMatch(leak);
  });

  it('hoàn tất thiết lập đọc bản sao: `decisions` hay `externalSkuIds` cũ đều không gọi TikTok', async () => {
    // Cổng kiểm kê ném 503 sau bước đọc gợi ý: thiết lập lùi lại, gian hàng vẫn `connecting` nên gọi lần hai được (#245
    // làm cổng thật; trước đó cổng tạm trả 501 nên test này không đi tới bước đẩy giá).
    setStocktakePort({
      createOpeningStocktake: () => Promise.reject(new AppError(503, 'service_unavailable', 'Kho đang bận')),
      openingStocktakeStatusOf: async () => new Map(),
    });
    const finish = (body: object) =>
      auth(request(testApp()).post(`/api/v1/channel/shops/${appShopId}/setup`)).send({ openingStock: 'stocktake', ...body });
    fetchFn.mockClear();
    expect((await finish({ decisions: [{ externalSkuId: '1738338453674427921', variantId: mugWhite.id }] })).status).toBe(503);
    expect((await finish({ externalSkuIds: ['1738338453674427921'] })).status).toBe(503);
    // Chỉ còn lời gọi kiểm gian hàng bán được (prerequisites), không đọc SKU, sản phẩm.
    const paths = fetchFn.mock.calls.map(([u]) => new URL(String(u)).pathname).filter((p) => p.startsWith('/product/'));
    expect(paths.filter((p) => p !== '/product/202312/prerequisites')).toEqual([]);
  });
});
