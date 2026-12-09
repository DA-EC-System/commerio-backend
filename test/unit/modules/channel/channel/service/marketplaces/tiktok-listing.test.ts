// Adapter TikTok phần tồn, giá, ẩn hiện (#226) và đăng sản phẩm (#219) với sàn giả theo đường dẫn API. Dạng request và
// phản hồi theo docv2 (tra 07/11/2026): update-inventory-202309, update-price-202309, deactivate-products-202309,
// activate-products-202309, get-warehouse-list-202309, get-categories-202309, get-category-attributes-202309,
// upload-product-image-202309, create-product-202309; lỗi theo gọi thật trên shop thử 07/11/2026.
import { describe, expect, it, vi } from 'vitest';
import { MarketplaceError, type PriceQuantity } from '#src/modules/channel/channel/service/marketplaces/common.ts';
import { createTiktokClient, packTiktokToken } from '#src/modules/channel/channel/service/marketplaces/tiktok-client.ts';
import {
  isPrivateAddress,
  TIKTOK_SELLER_CENTER_URL,
  tiktokListingMethods,
  tiktokReadinessChecks,
} from '#src/modules/channel/channel/service/marketplaces/tiktok-listing.ts';
import { createTiktokAdapter, tiktokAuditReason } from '#src/modules/channel/channel/service/marketplaces/tiktok.ts';

const config = { appKey: 'appk', appSecret: 'apps', serviceId: undefined, apiUrl: 'https://open.test', authUrl: 'https://auth.test' };
const TOKEN = packTiktokToken({ token: 'TTP_at', cipher: 'ROW_c', shopId: '749' });
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const ok = (data: unknown) => json({ code: 0, message: 'Success', request_id: 'r', data });
const fail = (code: number, message: string) => json({ code, message, request_id: 'r', data: null });

const WAREHOUSES = {
  warehouses: [
    { id: 'RET', type: 'RETURN_WAREHOUSE', is_default: false, effect_status: 'ENABLED' },
    { id: 'W1', type: 'SALES_WAREHOUSE', is_default: true, effect_status: 'ENABLED' },
  ],
};

/** Kiểm trước khi tạo (#305) đều đạt: Check Listing Prerequisites 202312, Check Product Listing 202309 `PASS`. */
const PRECHECK_OK = {
  'GET /product/202312/prerequisites': ok({ check_results: [{ check_item: 'SHOP_STATUS', is_failed: false, fail_reasons: [] }] }),
  'POST /product/202309/products/listing_check': ok({ check_result: 'PASS' }),
};

interface Call {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
}

/** Sàn giả: `routes` khoá `METHOD path`, trả Response hoặc hàm theo body; ghi lại mọi lời gọi. */
function fakeSan(routes: Record<string, Response | ((body: unknown) => Response)>) {
  const calls: Call[] = [];
  const fetchFn = vi.fn<typeof fetch>(async (input, init) => {
    const u = new URL(String(input));
    const raw = init?.body;
    const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
    calls.push({ method: init?.method ?? 'GET', path: u.pathname, query: u.searchParams, headers: (init?.headers ?? {}) as Record<string, string>, body });
    const r = routes[`${init?.method ?? 'GET'} ${u.pathname}`];
    if (!r) return json({ code: 36009009, message: 'Invalid path' });
    return typeof r === 'function' ? r(body) : r.clone();
  });
  return { fetchFn, calls, methods: (deps = {}) => tiktokListingMethods(createTiktokClient(config, fetchFn), deps) };
}

const item = (productId: string, skuId: string, extra: Partial<PriceQuantity>): PriceQuantity => ({ externalProductId: productId, externalSkuId: skuId, ...extra });

describe('updatePriceQuantity', () => {
  it('gom theo sản phẩm: tồn vào kho bán mặc định, giá VND; kho đọc một lần cho nhiều lượt', async () => {
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
      'POST /product/202309/products/P1/inventory/update': ok({}),
      'POST /product/202309/products/P1/prices/update': ok({}),
      'POST /product/202309/products/P2/inventory/update': ok({}),
    });
    const m = san.methods();
    const result = await m.updatePriceQuantity(TOKEN, [
      item('P1', 'S1', { quantity: 0, price: '61000' }),
      item('P2', 'S3', { quantity: 7 }),
      item('P1', 'S2', { quantity: 4 }),
    ]);
    expect(result).toMatchObject([
      { externalSkuId: 'S1', ok: true },
      { externalSkuId: 'S3', ok: true },
      { externalSkuId: 'S2', ok: true },
    ]);
    const inv = san.calls.find((c) => c.path === '/product/202309/products/P1/inventory/update')!;
    expect(inv.body).toEqual({
      skus: [
        { id: 'S1', inventory: [{ warehouse_id: 'W1', quantity: 0 }] },
        { id: 'S2', inventory: [{ warehouse_id: 'W1', quantity: 4 }] },
      ],
    });
    expect(inv.query.get('shop_cipher')).toBe('ROW_c');
    expect(san.calls.find((c) => c.path.endsWith('/P1/prices/update'))!.body).toEqual({ skus: [{ id: 'S1', price: { amount: '61000', currency: 'VND' } }] });
    // P2 chỉ có tồn: không gọi giá.
    expect(san.calls.some((c) => c.path.endsWith('/P2/prices/update'))).toBe(false);
    await m.updatePriceQuantity(TOKEN, [item('P2', 'S3', { quantity: 1 })]);
    expect(san.calls.filter((c) => c.path === '/logistics/202309/warehouses')).toHaveLength(1);
  });

  it('lỗi từng SKU trong data.errors (code 0) chỉ đánh lỗi SKU đó, lấy mã của lỗi phụ', async () => {
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
      'POST /product/202309/products/P1/inventory/update': ok({
        errors: [
          {
            code: 12052990,
            message: 'Batch update inventory error.',
            detail: { sku_id: 'S2', extra_errors: [{ warehouse_id: 'W1', code: 12052097, message: 'The warehouse does not exist' }] },
          },
        ],
      }),
    });
    const result = await san.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1 }), item('P1', 'S2', { quantity: 2 })]);
    expect(result).toMatchObject([
      { externalSkuId: 'S1', ok: true },
      { externalSkuId: 'S2', ok: false, code: '12052097', message: 'The warehouse does not exist' },
    ]);
  });

  it('sàn từ chối cả lời gọi nhiều SKU (một mã SKU sai): gọi lại từng SKU, chỉ SKU sai lỗi', async () => {
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
      'POST /product/202309/products/P1/inventory/update': (body) => {
        const ids = (body as { skus: { id: string }[] }).skus.map((s) => s.id);
        return ids.includes('BAD') ? fail(12052556, 'Resource Not Found. No `sku` matches `BAD`.') : ok({});
      },
    });
    const result = await san.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1 }), item('P1', 'BAD', { quantity: 2 })]);
    expect(result).toMatchObject([
      { externalSkuId: 'S1', ok: true },
      { externalSkuId: 'BAD', ok: false, code: '12052556', message: 'Resource Not Found. No `sku` matches `BAD`.' },
    ]);
    expect(san.calls.filter((c) => c.path.endsWith('/inventory/update'))).toHaveLength(3);
  });

  it('giá bị từ chối (khuyến mãi khoá giá) thì SKU lỗi dù tồn đã đẩy; sản phẩm khác vẫn đẩy', async () => {
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
      'POST /product/202309/products/P1/inventory/update': ok({}),
      'POST /product/202309/products/P1/prices/update': fail(12052038, 'Product price locked due to ongoing promotion.'),
      'POST /product/202309/products/P2/inventory/update': ok({}),
    });
    const result = await san.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1, price: '1000' }), item('P2', 'S2', { quantity: 3 })]);
    // 12052038 là khuyến mãi khoá giá (docv2 update-price-202309): adapter trả nguyên mã, dịch ở errorMap (#571).
    expect(result).toMatchObject([
      { externalSkuId: 'S1', ok: false, code: '12052038', message: 'Product price locked due to ongoing promotion.' },
      { externalSkuId: 'S2', ok: true },
    ]);
    // Kết quả riêng từng phần (#223 review 3): tồn của S1 đã lên sàn, chỉ giá lỗi.
    expect(result[0]).toMatchObject({ stock: { ok: true }, price: { ok: false, code: '12052038' } });
    expect(result[1]).toEqual({ externalSkuId: 'S2', ok: true, stock: { ok: true } });
  });

  it('mã khoá do khuyến mãi của tồn (12052393, 12052165) và giá (12019045) trả nguyên mã của sàn (#571)', async () => {
    const lockedStock = 'Product locked for Promotion and stock can\'t be updated below current stock';
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
      'POST /product/202309/products/P1/inventory/update': ok({
        errors: [
          { code: 12052393, message: lockedStock, detail: { sku_id: 'S1' } },
          { code: 12052165, message: 'insufficient inventory to cover campaign reservations', detail: { sku_id: 'S2' } },
          { code: 12052097, message: 'The warehouse does not exist', detail: { sku_id: 'S3' } },
        ],
      }),
      'POST /product/202309/products/P2/prices/update': fail(12019045, 'price is locked'),
    });
    const result = await san.methods().updatePriceQuantity(TOKEN, [
      item('P1', 'S1', { quantity: 1 }),
      item('P1', 'S2', { quantity: 1 }),
      item('P1', 'S3', { quantity: 1 }),
      item('P2', 'S4', { price: '1000' }),
    ]);
    expect(result).toMatchObject([
      { externalSkuId: 'S1', ok: false, code: '12052393', message: lockedStock },
      { externalSkuId: 'S2', ok: false, code: '12052165', message: 'insufficient inventory to cover campaign reservations' },
      { externalSkuId: 'S3', ok: false, code: '12052097', message: 'The warehouse does not exist' },
      { externalSkuId: 'S4', ok: false, code: '12019045', message: 'price is locked' },
    ]);
  });

  it('sàn lỗi tạm: SKU của sản phẩm đó lỗi, không ném', async () => {
    const san = fakeSan({ 'GET /logistics/202309/warehouses': ok(WAREHOUSES), 'POST /product/202309/products/P1/inventory/update': json({}, 503) });
    const [r] = await san.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1 }), item('P1', 'S2', { quantity: 2 })]);
    expect(r).toMatchObject({ externalSkuId: 'S1', ok: false, code: 'http_503', message: 'Sàn lỗi tạm' });
    // Lỗi tạm không gọi lại từng SKU.
    expect(san.calls.filter((c) => c.path.endsWith('/inventory/update'))).toHaveLength(1);
  });

  it('token sai thì ném unauthorized', async () => {
    const san = fakeSan({ 'GET /logistics/202309/warehouses': fail(105002, 'Expired credentials') });
    await expect(san.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1 })])).rejects.toMatchObject({ kind: 'unauthorized' });
    const san2 = fakeSan({ 'POST /product/202309/products/P1/prices/update': fail(105002, 'Expired credentials') });
    await expect(san2.methods().updatePriceQuantity(TOKEN, [item('P1', 'S1', { price: '1' })])).rejects.toMatchObject({ kind: 'unauthorized' });
  });

  it('gian hàng không có kho bán: tồn lỗi no_warehouse theo SKU, giá vẫn đẩy; lỗi kho không giữ trong bộ nhớ', async () => {
    const san = fakeSan({
      'GET /logistics/202309/warehouses': ok({ warehouses: [{ id: 'RET', type: 'RETURN_WAREHOUSE' }] }),
      'POST /product/202309/products/P1/prices/update': ok({}),
    });
    const m = san.methods();
    expect(await m.updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1, price: '5' }), item('P1', 'S2', { price: '6' })])).toMatchObject([
      { externalSkuId: 'S1', ok: false, code: 'no_warehouse', message: 'Gian hàng TikTok chưa có kho bán hàng' },
      { externalSkuId: 'S2', ok: true },
    ]);
    await m.updatePriceQuantity(TOKEN, [item('P1', 'S1', { quantity: 1 })]);
    expect(san.calls.filter((c) => c.path === '/logistics/202309/warehouses')).toHaveLength(2);
  });
});

describe('deactivate, activate', () => {
  it('gửi product_ids của sản phẩm; data.errors thì ném rejected giữ mã', async () => {
    const san = fakeSan({
      'POST /product/202309/products/deactivate': ok({}),
      'POST /product/202309/products/activate': ok({
        errors: [{ code: 12052990, message: 'Batch activate business error.', detail: { product_id: 'P1', extra_errors: [{ code: 12052048, message: "You can't edit other sellers' products" }] } }],
      }),
    });
    const m = san.methods();
    await m.deactivate(TOKEN, 'P1', 'S1');
    expect(san.calls[0]).toMatchObject({ method: 'POST', path: '/product/202309/products/deactivate', body: { product_ids: ['P1'] } });
    await expect(m.activate!(TOKEN, 'P1', 'S1')).rejects.toMatchObject({ kind: 'rejected', platformCode: '12052048' });
  });

  it.each([
    ['deactivate', 'SELLER_DEACTIVATED', true],
    ['deactivate', 'ACTIVATE', false],
    ['activate', 'PENDING', true],
    ['activate', 'ACTIVATE', true],
    ['activate', 'SELLER_DEACTIVATED', false],
  ] as const)('%s gặp 12052901 khi sản phẩm %s: xong = %s', async (action, status, done) => {
    const san = fakeSan({
      [`POST /product/202309/products/${action}`]: ok({ errors: [{ code: 12052901, message: 'product status invalid', detail: { product_id: 'P1' } }] }),
      'GET /product/202309/products/P1': ok({ id: 'P1', status }),
    });
    const p = san.methods()[action]!(TOKEN, 'P1', 'S1');
    if (done) await expect(p).resolves.toBeUndefined();
    else await expect(p).rejects.toMatchObject({ kind: 'rejected', platformCode: '12052901' });
  });
});

describe('uploadImage: chặn nguồn ảnh trước khi nối (tải thật qua server cục bộ ở test/integration/channel/channel/image-source.test.ts)', () => {
  it.each([
    ['giao thức file', 'file:///etc/passwd', ['93.184.216.34']],
    ['host phân giải ra mạng riêng', 'https://noi-bo.example/a.png', ['10.0.0.5']],
    ['host phân giải ra một địa chỉ công khai và một nội bộ', 'https://tron.example/a.png', ['93.184.216.34', '127.0.0.1']],
    ['host phân giải ra NAT64 trỏ vào mạng riêng', 'https://nat64.example/a.png', ['64:ff9b::a00:5']],
    ['host phân giải ra 6to4 nhúng loopback', 'https://6to4.example/a.png', ['2002:7f00:1::1']],
    ['host phân giải ra Teredo', 'https://teredo.example/a.png', ['2001:0:4136:e378:8000:63bf:3fff:fdd2']],
    ['6to4 trên URL', 'http://[2002:a00:1::1]/a.png', []],
    ['IP loopback trên URL', 'http://127.0.0.1:3000/a.png', []],
    ['IPv4-mapped IPv6 trên URL (Node chuẩn hoá về hex)', 'http://[::ffff:127.0.0.1]/a.png', []],
    ['IPv6 link-local', 'http://[fe80::1]/a.png', []],
    ['198.18/15 trên URL', 'http://198.18.0.1/a.png', []],
    ['không phân giải được', 'https://khong-co.example/a.png', []],
    ['URL có tài khoản', 'https://u:p@cdn.example.vn/a.png', ['93.184.216.34']],
  ])('%s → rejected image_source_invalid, không tải', async (_name, url, addrs) => {
    const san = fakeSan({});
    const err = await san
      .methods({ image: { resolveHost: async () => addrs } })
      .uploadImage(TOKEN, url)
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ kind: 'rejected', platformCode: 'image_source_invalid' });
    expect(san.fetchFn).not.toHaveBeenCalled();
  });

  it.each([
    ['IPv4 loopback', '127.0.0.1'],
    ['IPv4 10/8', '10.1.2.3'],
    ['IPv4 172.16/12', '172.16.0.1'],
    ['IPv4 192.168/16', '192.168.0.1'],
    ['IPv4 link-local, metadata đám mây', '169.254.169.254'],
    ['IPv4 CGNAT', '100.64.0.1'],
    ['IPv4 0/8', '0.0.0.0'],
    ['IPv4 198.18/15 đầu dải', '198.18.0.1'],
    ['IPv4 198.18/15 cuối dải', '198.19.255.255'],
    ['IPv4 multicast', '224.0.0.1'],
    ['IPv6 không xác định ::', '::'],
    ['IPv6 loopback ::1', '::1'],
    ['IPv4-compatible trỏ loopback', '::127.0.0.1'],
    ['IPv4-compatible trỏ mạng riêng (hex)', '::a00:1'],
    ['IPv4-mapped mạng riêng', '::ffff:10.0.0.1'],
    ['IPv4-mapped mạng riêng dạng hex', '::ffff:a00:1'],
    ['IPv4-mapped loopback dạng hex', '::ffff:7f00:1'],
    ['IPv4-mapped metadata', '::ffff:169.254.169.254'],
    ['NAT64 64:ff9b::/96 trỏ mạng riêng', '64:ff9b::a00:1'],
    ['NAT64 64:ff9b::/96 trỏ địa chỉ công khai', '64:ff9b::808:808'],
    ['NAT64 cục bộ 64:ff9b:1::/48', '64:ff9b:1::1'],
    ['discard 100::/64', '100::1'],
    ['ULA fc00::/7', 'fd00::1'],
    ['link-local fe80::/10', 'fe80::1'],
    ['site-local fec0::/10', 'fec0::1'],
    ['multicast ff00::/8', 'ff02::1'],
    ['6to4 2002::/16 nhúng 127.0.0.1', '2002:7f00:1::1'],
    ['6to4 2002::/16 nhúng địa chỉ công khai', '2002:808:808::1'],
    ['Teredo 2001::/32', '2001:0:4136:e378:8000:63bf:3fff:fdd2'],
    ['khối IETF 2001::/23 (benchmark 2001:2::/48)', '2001:2::1'],
    ['khối IETF 2001::/23 (ORCHIDv2 2001:20::/28)', '2001:20::1'],
    ['tài liệu 2001:db8::/32', '2001:db8::1'],
    ['tài liệu 3fff::/20', '3fff::1'],
    ['ngoài 2000::/3 (4000::/3)', '4000::1'],
    ['không phải IP', 'khong-phai-ip'],
  ])('isPrivateAddress chặn %s (%s)', (_name, ip) => {
    expect(isPrivateAddress(ip)).toBe(true);
  });

  it.each([
    ['IPv4 công khai', '93.184.216.34'],
    ['IPv4 sát dải 172.16/12', '172.32.0.1'],
    ['IPv4 sát dải 198.18/15', '198.20.0.1'],
    ['IPv6 unicast toàn cầu', '2001:4860::8888'],
    ['IPv6 unicast toàn cầu 2400::/12', '2404:6800:4003::200e'],
    ['IPv6 sát khối IETF 2001::/23', '2001:200::1'],
    ['IPv6 sát tài liệu 3fff::/20', '3fff:1000::1'],
    ['IPv4-mapped địa chỉ công khai', '::ffff:93.184.216.34'],
    ['IPv4-mapped công khai dạng hex', '::ffff:5db8:d822'],
  ])('isPrivateAddress cho phép %s (%s)', (_name, ip) => {
    expect(isPrivateAddress(ip)).toBe(false);
  });
});

describe('categoryRules: bảng kích cỡ (#347)', () => {
  const rules = (data: unknown) => ({ 'GET /product/202309/categories/600042/rules': ok(data) });

  it.each([
    ['is_required true', { size_chart: { is_required: true, is_supported: true } }, 'required'],
    ['được hỗ trợ, không bắt buộc', { size_chart: { is_required: false, is_supported: true } }, 'optional'],
    ['không hỗ trợ', { size_chart: { is_required: false, is_supported: false } }, 'unsupported'],
    ['sàn không trả khối size_chart', {}, 'optional'],
  ])('%s → %s', async (_name, data, expected) => {
    const san = fakeSan(rules(data));
    expect(await san.methods().categoryRules!(TOKEN, '600042')).toEqual({ sizeChart: expected });
    expect(san.calls[0]!.query.get('category_version')).toBe('v2');
  });
});

describe('createProduct', () => {
  const product = {
    externalCategoryId: '600042',
    attributes: { '100149': 'Việt Nam', '101489': 'Nhóm đồ án <Commerio>' },
    name: 'CM-TEST Cốc sứ có quai 350ml thử API',
    description: 'Cốc thử <không bán> & không giao',
    imageUrls: ['tos-alisg/abc'],
    sellerSku: 'CM-TEST-COC',
    price: '99000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
  };
  const routes = (status: Response) => ({
    'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    'GET /product/202309/categories/600042/attributes': ok({
      attributes: [{ id: '100149', name: 'Quốc gia xuất xứ', type: 'PRODUCT_PROPERTY', values: [{ id: '1000854', name: 'Việt Nam' }] }],
    }),
    ...PRECHECK_OK,
    'POST /product/202309/products': ok({ product_id: 'P9', skus: [{ id: 'S9', seller_sku: 'CM-TEST-COC' }] }),
    'GET /product/202309/products/P9': status,
  });

  it('gửi đúng trường của docv2: kho mặc định, VND, kg, cm, v2, thuộc tính theo mã lựa chọn hoặc tên tự nhập', async () => {
    const san = fakeSan(routes(ok({ id: 'P9', status: 'PENDING' })));
    expect(await san.methods().createProduct(TOKEN, product)).toEqual({ externalProductId: 'P9', externalSkuId: 'S9', live: false });
    expect(san.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body).toEqual({
      save_mode: 'LISTING',
      title: product.name,
      description: '<p>Cốc thử &lt;không bán&gt; &amp; không giao</p>',
      category_id: '600042',
      category_version: 'v2',
      main_images: [{ uri: 'tos-alisg/abc' }],
      package_weight: { value: '0.3', unit: 'KILOGRAM' },
      package_dimensions: { length: '10', width: '10', height: '12', unit: 'CENTIMETER' },
      product_attributes: [
        { id: '100149', values: [{ id: '1000854' }] },
        { id: '101489', values: [{ name: 'Nhóm đồ án <Commerio>' }] },
      ],
      skus: [{ seller_sku: 'CM-TEST-COC', price: { amount: '99000', currency: 'VND' }, inventory: [{ warehouse_id: 'W1', quantity: 5 }] }],
    });
  });

  it('có ảnh bảng kích cỡ thì gửi size_chart.image.uri (#347); không có thì không gửi khoá size_chart', async () => {
    const withChart = fakeSan(routes(ok({ status: 'PENDING' })));
    await withChart.methods().createProduct(TOKEN, { ...product, sizeChartUri: 'tos-alisg/size-chart' });
    const sent = withChart.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body as Record<string, unknown>;
    expect(sent.size_chart).toEqual({ image: { uri: 'tos-alisg/size-chart' } });
    const without = fakeSan(routes(ok({ status: 'PENDING' })));
    await without.methods().createProduct(TOKEN, product);
    expect(without.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body).not.toHaveProperty('size_chart');
  });

  it('live theo trạng thái đọc lại; đọc lỗi tạm thì coi như chờ duyệt; tồn 0 thì bỏ quantity', async () => {
    expect((await fakeSan(routes(ok({ status: 'ACTIVATE' }))).methods().createProduct(TOKEN, product)).live).toBe(true);
    const san = fakeSan(routes(json({}, 503)));
    expect(await san.methods().createProduct(TOKEN, { ...product, quantity: 0 })).toMatchObject({ externalProductId: 'P9', live: false });
    const body = san.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body as { skus: { inventory: unknown[] }[] };
    expect(body.skus[0]!.inventory).toEqual([{ warehouse_id: 'W1' }]);
  });

  it('đã tạo xong mà bước đọc lại gặp unauthorized: vẫn trả sản phẩm (live false), không ném để bên gọi không tạo lại', async () => {
    const san = fakeSan(routes(fail(105002, 'Expired credentials. The `x-tts-access-token` header has expired.')));
    expect(await san.methods().createProduct(TOKEN, product)).toEqual({ externalProductId: 'P9', externalSkuId: 'S9', live: false });
    expect(san.calls.filter((c) => c.method === 'POST' && c.path === '/product/202309/products')).toHaveLength(1);
  });

  it('idempotent theo seller_sku: findSku thấy SKU còn trên sàn thì trả sản phẩm đó, không gọi tạo', async () => {
    const san = fakeSan(routes(ok({ status: 'ACTIVATE' })));
    const findSku = vi.fn(async () => ({
      externalProductId: 'P1',
      externalSkuId: 'S1',
      sellerSku: product.sellerSku,
      title: 't',
      state: 'review' as const,
      rejectReason: null,
      quantity: 5,
    }));
    expect(await san.methods({ findSku }).createProduct(TOKEN, product)).toEqual({ externalProductId: 'P1', externalSkuId: 'S1', live: false, existing: true, title: 't' });
    expect(findSku).toHaveBeenCalledWith(TOKEN, 'CM-TEST-COC');
    expect(san.calls).toHaveLength(0);
  });

  it('#346: Search Products thấy nhiều SKU chưa xoá cùng seller_sku → ném `rejected` `duplicate_seller_sku`, không tạo', async () => {
    const sku = (p: string, s: string) => ({ id: p, title: 't', status: 'ACTIVATE', skus: [{ id: s, seller_sku: 'CM-TEST-COC', inventory: [] }] });
    const san = fakeSan({
      ...routes(ok({ status: 'ACTIVATE' })),
      'POST /product/202502/products/search': ok({ total_count: 2, products: [sku('P1', 'S1'), sku('P2', 'S2')] }),
    });
    await expect(createTiktokAdapter(config, san.fetchFn).createProduct(TOKEN, product)).rejects.toMatchObject({
      kind: 'rejected',
      platformCode: 'duplicate_seller_sku',
    });
    expect(san.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /product/202502/products/search']);
  });

  it('adapter TikTok tra Search Products theo seller_sku trước khi tạo: đã có thì không tạo, chỉ có bản đã xoá thì tạo', async () => {
    const search = (status: string) =>
      ok({ total_count: 1, products: [{ id: 'P1', title: 't', status, create_time: 1795000000, skus: [{ id: 'S1', seller_sku: 'CM-TEST-COC', inventory: [] }] }] });
    const make = (status: string) => {
      const san = fakeSan({ ...routes(ok({ status: 'ACTIVATE' })), 'POST /product/202502/products/search': search(status) });
      return { san, adapter: createTiktokAdapter(config, san.fetchFn) };
    };
    const live = make('ACTIVATE');
    // #399: `create_time` (giây) của Search Products thành `createdAt`, kèm tên trên sàn.
    expect(await live.adapter.createProduct(TOKEN, product)).toEqual({
      externalProductId: 'P1',
      externalSkuId: 'S1',
      live: true,
      existing: true,
      createdAt: new Date(1795000000 * 1000),
      title: 't',
    });
    expect(live.san.calls.map((c) => `${c.method} ${c.path}`)).toEqual(['POST /product/202502/products/search']);
    expect(live.san.calls[0]!.body).toEqual({ status: 'ALL', seller_skus: ['CM-TEST-COC'] });
    const deleted = make('DELETED');
    expect(await deleted.adapter.createProduct(TOKEN, product)).toMatchObject({ externalProductId: 'P9', externalSkuId: 'S9' });
  });

  it('sàn từ chối thì ném rejected giữ mã; phản hồi thiếu mã thì unexpected_response', async () => {
    const bad = fakeSan({ ...routes(ok({})), 'POST /product/202309/products': fail(12052217, 'All region shops must use V2 categories.') });
    await expect(bad.methods().createProduct(TOKEN, product)).rejects.toMatchObject({ kind: 'rejected', platformCode: '12052217' });
    const odd = fakeSan({ ...routes(ok({})), 'POST /product/202309/products': ok({ product_id: 'P9' }) });
    const err = await odd
      .methods()
      .createProduct(TOKEN, product)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MarketplaceError);
    expect(err).toMatchObject({ platformCode: 'unexpected_response' });
  });
});

describe('createProduct: kiểm điều kiện đăng trước khi tạo (#305)', () => {
  const product = {
    externalCategoryId: '600042',
    attributes: { '100149': 'Việt Nam' },
    name: 'CM-TEST Cốc sứ có quai 350ml thử API',
    description: 'Cốc thử',
    imageUrls: ['tos-alisg/abc'],
    sellerSku: 'CM-TEST-COC',
    price: '99000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
    idempotencyKey: 'cm-l1-1794394649000',
  };
  const routes = (over: Record<string, Response> = {}) => ({
    'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    'GET /product/202309/categories/600042/attributes': ok({ attributes: [] }),
    ...PRECHECK_OK,
    'POST /product/202309/products': ok({ product_id: 'P9', skus: [{ id: 'S9' }] }),
    'GET /product/202309/products/P9': ok({ status: 'ACTIVATE' }),
    ...over,
  });
  const paths = (san: ReturnType<typeof fakeSan>) => san.calls.map((c) => `${c.method} ${c.path}`);
  const CREATE = 'POST /product/202309/products';
  const CHECK = 'POST /product/202309/products/listing_check';

  it('AC-1: gian hàng chưa đủ điều kiện → rejected `shop_not_eligible` kèm lý do sàn, không gọi listing_check, không tạo', async () => {
    const reason = "Couldn't publish this product as you haven't set the return warehouse for your shop.";
    const san = fakeSan(
      routes({
        'GET /product/202312/prerequisites': ok({
          check_results: [
            { check_item: 'SHOP_STATUS', is_failed: false, fail_reasons: [] },
            { check_item: 'RETURN_WAREHOUSE', is_failed: true, fail_reasons: [reason] },
            { check_item: 'BANk_ACCOUNT', is_failed: true },
          ],
        }),
      }),
    );
    await expect(san.methods().createProduct(TOKEN, product)).rejects.toMatchObject({
      kind: 'rejected',
      platformCode: 'shop_not_eligible',
      platformMessage: `${reason}; BANk_ACCOUNT`,
    });
    expect(paths(san)).not.toContain(CHECK);
    expect(paths(san)).not.toContain(CREATE);
  });

  it('AC-2: listing_check FAILED → rejected `listing_check_failed` "<mã>: <câu>" nối "; ", không tạo', async () => {
    const san = fakeSan(
      routes({
        [CHECK]: ok({
          check_result: 'FAILED',
          fail_reasons: [
            { code: 12052051, message: 'The product name must be between 25 and 255 characters, inclusive.' },
            { code: 12052104, message: 'The following product attribute is missing, include it and try again. ID:101489' },
          ],
        }),
      }),
    );
    await expect(san.methods().createProduct(TOKEN, product)).rejects.toMatchObject({
      kind: 'rejected',
      platformCode: 'listing_check_failed',
      platformMessage:
        '12052051: The product name must be between 25 and 255 characters, inclusive.; 12052104: The following product attribute is missing, include it and try again. ID:101489',
      // #567: mỗi lý do một detail để bảng dịch khớp mã Create Product.
      details: [
        { field: null, code: '12052051', message: 'The product name must be between 25 and 255 characters, inclusive.' },
        { field: null, code: '12052104', message: 'The following product attribute is missing, include it and try again. ID:101489' },
      ],
    });
    expect(paths(san)).not.toContain(CREATE);
  });

  it('AC-3: PASS thì tạo; listing_check gửi body tạo trừ save_mode, idempotency_key, kèm is_diagnosis_required=false', async () => {
    const san = fakeSan(routes());
    expect(await san.methods().createProduct(TOKEN, product)).toEqual({ externalProductId: 'P9', externalSkuId: 'S9', live: true });
    const check = san.calls.find((c) => `${c.method} ${c.path}` === CHECK)!;
    const create = san.calls.find((c) => `${c.method} ${c.path}` === CREATE)!.body as Record<string, unknown>;
    const { save_mode, idempotency_key, ...rest } = create;
    expect(save_mode).toBe('LISTING');
    expect(idempotency_key).toBe('cm-l1-1794394649000');
    expect(check.body).toEqual(rest);
    expect(check.query.get('is_diagnosis_required')).toBe('false');
    expect(paths(san).indexOf(CHECK)).toBeLessThan(paths(san).indexOf(CREATE));
  });

  it('FAILED mà không có fail_reasons thì không chặn, để Create Product quyết', async () => {
    const san = fakeSan(routes({ [CHECK]: ok({ check_result: 'FAILED' }) }));
    expect(await san.methods().createProduct(TOKEN, product)).toMatchObject({ externalProductId: 'P9' });
  });

  it('AC-4: lỗi tạm của bước kiểm → unavailable (việc nền thử lại), không tạo', async () => {
    const prereq = fakeSan(routes({ 'GET /product/202312/prerequisites': json({}, 503) }));
    await expect(prereq.methods().createProduct(TOKEN, product)).rejects.toMatchObject({ kind: 'unavailable' });
    const check = fakeSan(routes({ [CHECK]: fail(36009003, 'Internal error') }));
    await expect(check.methods().createProduct(TOKEN, product)).rejects.toMatchObject({ kind: 'unavailable' });
    expect(paths(check)).not.toContain(CREATE);
  });

  it('AC-5: findSku thấy SKU có sẵn thì trả luôn, không gọi kiểm', async () => {
    const san = fakeSan(routes());
    const findSku = vi.fn(async () => ({ externalProductId: 'P1', externalSkuId: 'S1', sellerSku: 'CM-TEST-COC', title: 't', state: 'live' as const, rejectReason: null, quantity: 5 }));
    expect(await san.methods({ findSku }).createProduct(TOKEN, product)).toMatchObject({ existing: true });
    expect(san.calls).toHaveLength(0);
  });
});

describe('createProduct: khoá của lượt đẩy (#219)', () => {
  const base = {
    externalCategoryId: '600042',
    attributes: {},
    name: 'CM-TEST Cốc sứ có quai 350ml thử API',
    description: 'Cốc thử',
    imageUrls: ['tos-alisg/abc'],
    sellerSku: 'CM-TEST-COC',
    price: '99000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
    idempotencyKey: 'cm-l1-1794394649000',
  };
  const routes = (create: Response) => ({
    'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    'GET /product/202309/categories/600042/attributes': ok({ attributes: [] }),
    ...PRECHECK_OK,
    'POST /product/202309/products': create,
    'GET /product/202309/products/P9': ok({ status: 'ACTIVATE' }),
  });
  const remote = { externalProductId: 'P1', externalSkuId: 'S1', sellerSku: 'CM-TEST-COC', title: 't', state: 'live' as const, rejectReason: null, quantity: 5 };

  it('AC-18: gửi idempotency_key của lượt; không có khoá thì không gửi trường', async () => {
    const san = fakeSan(routes(ok({ product_id: 'P9', skus: [{ id: 'S9' }] })));
    await san.methods().createProduct(TOKEN, base);
    await san.methods().createProduct(TOKEN, { ...base, idempotencyKey: undefined });
    const bodies = san.calls.filter((c) => c.method === 'POST' && c.path === '/product/202309/products').map((c) => c.body as Record<string, unknown>);
    expect(bodies[0]!.idempotency_key).toBe('cm-l1-1794394649000');
    expect(bodies[1]).not.toHaveProperty('idempotency_key');
  });

  it('AC-18: sàn trả 12052996 (khoá đã dùng) thì tra seller_sku: thấy thì nhận sản phẩm đó, chưa thấy thì lỗi tạm để thử lại', async () => {
    const dup = () => fail(12052996, 'Precondition Required. This operation requires a unique `external_id`.');
    let seen: typeof remote | null = null;
    const findSku = vi.fn(async () => seen);
    // Lần tra trước khi tạo chưa thấy; lần tra sau 12052996 thấy (Search trễ).
    findSku.mockResolvedValueOnce(null);
    seen = remote;
    expect(await fakeSan(routes(dup())).methods({ findSku }).createProduct(TOKEN, base)).toEqual({ externalProductId: 'P1', externalSkuId: 'S1', live: true });
    const miss = vi.fn(async () => null);
    await expect(fakeSan(routes(dup())).methods({ findSku: miss }).createProduct(TOKEN, base)).rejects.toMatchObject({
      kind: 'unavailable',
      platformCode: '12052996',
    });
    expect(miss).toHaveBeenCalledTimes(2);
  });
});

describe('updateProduct: đẩy lại sản phẩm đã có (#219)', () => {
  const p = {
    externalCategoryId: '600042',
    attributes: { '100149': 'Việt Nam' },
    name: 'CM-TEST Cốc sứ có quai 350ml sửa lại',
    description: 'Cốc thử',
    imageUrls: ['tos-alisg/new'],
    sellerSku: 'CM-TEST-COC',
    price: '120000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
  };
  const current = {
    id: 'P1',
    status: 'FAILED',
    brand: { id: 'B7', name: 'Hãng' },
    delivery_options: [
      { id: 'D1', name: 'STANDARD', is_available: true },
      { id: 'D2', name: 'EXPRESS', is_available: false },
    ],
    is_cod_allowed: false,
    skus: [
      { id: 'S1', seller_sku: 'CM-TEST-COC', sales_attributes: [] },
      { id: 'S2', seller_sku: 'KHAC', sales_attributes: [{ id: '100000', name: 'Màu', value_id: 'V2', value_name: 'Đen', sku_img: { uri: 'tos/x', urls: ['u'] } }] },
    ],
  };
  const make = (statuses: string[], extra: Record<string, Response> = {}) => {
    const reads = [current, ...statuses.map((status) => ({ ...current, status }))];
    return fakeSan({
      'GET /product/202309/categories/600042/attributes': ok({
        attributes: [{ id: '100149', type: 'PRODUCT_PROPERTY', values: [{ id: '1000854', name: 'Việt Nam' }] }],
      }),
      'GET /product/202309/products/P1': (() => {
        let i = 0;
        return () => ok(reads[Math.min(i++, reads.length - 1)]);
      })(),
      'PUT /product/202509/products/P1': ok({ product_id: 'P1' }),
      'POST /product/202309/products/activate': ok({}),
      ...extra,
    });
  };

  it('C2-03: Edit Product 202509 gửi nội dung mới, giữ thương hiệu, cách giao, COD, mọi SKU; không gửi tồn', async () => {
    const san = make(['PENDING']);
    expect(await san.methods().updateProduct!(TOKEN, 'P1', 'S1', p)).toEqual({ live: false });
    const put = san.calls.find((c) => c.method === 'PUT')!;
    expect(put.path).toBe('/product/202509/products/P1');
    expect(put.body).toEqual({
      save_mode: 'LISTING',
      title: p.name,
      description: '<p>Cốc thử</p>',
      category_id: '600042',
      category_version: 'v2',
      main_images: [{ uri: 'tos-alisg/new' }],
      package_weight: { value: '0.3', unit: 'KILOGRAM' },
      package_dimensions: { length: '10', width: '10', height: '12', unit: 'CENTIMETER' },
      product_attributes: [{ id: '100149', values: [{ id: '1000854' }] }],
      brand_id: 'B7',
      delivery_option_ids: ['D1'],
      is_cod_allowed: false,
      skus: [
        { id: 'S1', seller_sku: 'CM-TEST-COC', price: { amount: '120000', currency: 'VND' } },
        { id: 'S2', seller_sku: 'KHAC', sales_attributes: [{ id: '100000', value_id: 'V2', value_name: 'Đen', sku_img: { uri: 'tos/x' } }] },
      ],
    });
    expect(san.calls.some((c) => c.path.endsWith('/activate'))).toBe(false);
  });

  it('sản phẩm người bán đã tắt (dòng mới sau gỡ) thì bật lại; sàn cho bán ngay thì live', async () => {
    const san = make(['SELLER_DEACTIVATED', 'ACTIVATE']);
    expect(await san.methods().updateProduct!(TOKEN, 'P1', 'S1', p)).toEqual({ live: true });
    expect(san.calls.find((c) => c.path === '/product/202309/products/activate')!.body).toEqual({ product_ids: ['P1'] });
  });

  it('vẫn tắt hay bị khoá sau khi ghi thì rejected still_inactive; SKU không còn trên sản phẩm thì sku_not_found, không gọi Edit', async () => {
    await expect(make(['PLATFORM_DEACTIVATED']).methods().updateProduct!(TOKEN, 'P1', 'S1', p)).rejects.toMatchObject({
      kind: 'rejected',
      platformCode: 'still_inactive',
    });
    const san = make(['PENDING']);
    await expect(san.methods().updateProduct!(TOKEN, 'P1', 'S404', p)).rejects.toMatchObject({ platformCode: 'sku_not_found' });
    expect(san.calls.some((c) => c.method === 'PUT')).toBe(false);
  });
});

describe('getSkus: lý do sàn từ chối (#219 AC-19)', () => {
  it('tiktokAuditReason nối reasons, suggestions từng mục; không có thì null', () => {
    expect(
      tiktokAuditReason({
        audit_failed_reasons: [
          { position: 'product', reasons: ['violate listing rules'], suggestions: ['Sửa ảnh rồi gửi lại.'] },
          { position: 'title', reasons: ['Tiêu đề sai'], suggestions: [] },
        ],
      }),
    ).toBe('violate listing rules: Sửa ảnh rồi gửi lại.; Tiêu đề sai');
    expect(tiktokAuditReason({ audit_failed_reasons: [] })).toBeNull();
    expect(tiktokAuditReason(undefined)).toBeNull();
  });

  it('sản phẩm FAILED: đọc Get Product lấy lý do; sàn từ chối đọc thì để null; sản phẩm khác không đọc', async () => {
    const search = ok({
      total_count: 2,
      products: [
        { id: 'P1', title: 'a', status: 'FAILED', skus: [{ id: 'S1', seller_sku: 'A', inventory: [] }] },
        { id: 'P2', title: 'b', status: 'ACTIVATE', skus: [{ id: 'S2', seller_sku: 'B', inventory: [] }] },
      ],
    });
    const make = (detail: Response) =>
      fakeSan({ 'POST /product/202502/products/search': search, 'GET /product/202309/products/P1': detail });
    const san = make(ok({ audit_failed_reasons: [{ reasons: ['Ảnh mờ'], suggestions: ['Thay ảnh rõ hơn'] }] }));
    const skus = await createTiktokAdapter(config, san.fetchFn).getSkus(TOKEN, ['A', 'B']);
    expect(skus.map((s) => [s.sellerSku, s.state, s.rejectReason])).toEqual([
      ['A', 'rejected', 'Ảnh mờ: Thay ảnh rõ hơn'],
      ['B', 'live', null],
    ]);
    expect(san.calls.filter((c) => c.method === 'GET').map((c) => c.path)).toEqual(['/product/202309/products/P1']);
    const denied = make(fail(12052900, 'product not found'));
    expect((await createTiktokAdapter(config, denied.fetchFn).getSkus(TOKEN, ['A']))[0]!.rejectReason).toBeNull();
  });
});

it('adapter TikTok có đủ năng lực listing (không còn unsupported), kể cả activate', () => {
  const adapter = createTiktokAdapter(config, vi.fn<typeof fetch>());
  for (const k of ['categoryTree', 'leafAttributes', 'uploadImage', 'createProduct', 'updateProduct', 'updatePriceQuantity', 'deactivate', 'activate'] as const) {
    expect(typeof adapter[k]).toBe('function');
  }
  expect(adapter.capabilities.hideBy).toBe('zero_stock');
  expect(adapter.togglesByProduct).toBe(true);
});

describe('tổ chức chịu trách nhiệm hàng hoá lấy từ hồ sơ công ty (#292)', () => {
  const RESPONSIBLE_ATTRS = ok({
    attributes: [
      { id: '100149', name: 'Quốc gia xuất xứ', type: 'PRODUCT_PROPERTY', is_requried: true, is_customizable: true, values: [{ id: '1000854', name: 'Việt Nam' }] },
      { id: '101489', name: 'Tên tổ chức chịu trách nhiệm hàng hóa', type: 'PRODUCT_PROPERTY', is_requried: true, is_customizable: true, values: [] },
      { id: '101490', name: 'Địa chỉ tổ chức chịu trách nhiệm hàng hóa', type: 'PRODUCT_PROPERTY', is_requried: true, is_customizable: true, values: [] },
    ],
  });
  const product = {
    externalCategoryId: '600042',
    attributes: { '100149': 'Việt Nam' },
    name: 'CM-TEST Cốc sứ có quai 350ml thử API',
    description: 'Cốc thử',
    imageUrls: ['tos-alisg/abc'],
    sellerSku: 'CM-TEST-COC',
    price: '99000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
  };
  const routes = (attrs: Response) => ({
    ...PRECHECK_OK,
    'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    'GET /product/202309/categories/600042/attributes': attrs,
    'POST /product/202309/products': ok({ product_id: 'P9', skus: [{ id: 'S9', seller_sku: 'CM-TEST-COC' }] }),
    'GET /product/202309/products/P9': ok({ status: 'PENDING' }),
  });
  const sentAttributes = async (san: ReturnType<typeof fakeSan>, p: Parameters<ReturnType<ReturnType<typeof fakeSan>['methods']>['createProduct']>[1]) => {
    await san.methods().createProduct(TOKEN, p);
    return (san.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body as { product_attributes: unknown }).product_attributes;
  };

  it('map không có hai mã: gửi giá trị hồ sơ; map có giá trị người dùng thì giữ (AC-8)', async () => {
    const responsible = { name: 'Cty A', address: '1 Lê Lợi' };
    expect(await sentAttributes(fakeSan(routes(RESPONSIBLE_ATTRS)), { ...product, responsible })).toEqual([
      { id: '100149', values: [{ id: '1000854' }] },
      { id: '101489', values: [{ name: 'Cty A' }] },
      { id: '101490', values: [{ name: '1 Lê Lợi' }] },
    ]);
    const typed = { ...product, attributes: { ...product.attributes, '101489': 'Cty Nhập B' }, responsible };
    expect(await sentAttributes(fakeSan(routes(RESPONSIBLE_ATTRS)), typed)).toContainEqual({ id: '101489', values: [{ name: 'Cty Nhập B' }] });
  });

  it('địa chỉ null thì không gửi 101490; danh mục không có mã thì không gửi (AC-8)', async () => {
    const noAddress = await sentAttributes(fakeSan(routes(RESPONSIBLE_ATTRS)), { ...product, responsible: { name: 'Cty A', address: null } });
    expect(noAddress).toEqual([
      { id: '100149', values: [{ id: '1000854' }] },
      { id: '101489', values: [{ name: 'Cty A' }] },
    ]);
    const plain = ok({ attributes: [{ id: '100149', name: 'Quốc gia xuất xứ', type: 'PRODUCT_PROPERTY', values: [{ id: '1000854', name: 'Việt Nam' }] }] });
    expect(await sentAttributes(fakeSan(routes(plain)), { ...product, responsible: { name: 'Cty A', address: '1 Lê Lợi' } })).toEqual([
      { id: '100149', values: [{ id: '1000854' }] },
    ]);
  });
});

describe('updateContent, contentRevision: sửa nội dung sản phẩm đang bán (#293)', () => {
  const content = {
    externalCategoryId: '600042',
    name: 'CM-TEST Cốc sứ có quai 350ml bản sửa',
    description: 'Mô tả mới <b>',
    attributes: { '100149': 'Việt Nam' },
    responsible: { name: 'Cty A', address: '1 Lê Lợi' },
  };
  const ATTRS = ok({
    attributes: [
      { id: '100149', name: 'Quốc gia xuất xứ', type: 'PRODUCT_PROPERTY', is_requried: true, values: [{ id: '1000854', name: 'Việt Nam' }] },
      { id: '101489', name: 'Tên tổ chức chịu trách nhiệm hàng hóa', type: 'PRODUCT_PROPERTY', is_requried: true, is_customizable: true, values: [] },
    ],
  });
  const product = (extra: Record<string, unknown> = {}) =>
    ok({ id: 'P9', status: 'ACTIVATE', category_chains: [{ id: '600001', is_leaf: false }, { id: '600042', is_leaf: true }], skus: [{ id: 'S9' }], ...extra });
  const routes = (read: Response | ((b: unknown) => Response), after: Response = product()) => {
    let reads = 0;
    return {
      'GET /product/202309/categories/600042/attributes': ATTRS,
      'GET /product/202309/products/P9': () => (reads++ === 0 ? (typeof read === 'function' ? read(undefined) : read.clone()) : after.clone()),
      'POST /product/202509/products/P9/partial_edit': ok({ product_id: 'P9', audit: { status: 'APPROVED' }, skus: [] }),
    };
  };

  it('gửi partial_edit chỉ title, description, product_attributes (có tổ chức chịu trách nhiệm), không skus, không ảnh; vẫn bán → underReview false', async () => {
    const san = fakeSan(routes(product()));
    expect(await san.methods().updateContent!(TOKEN, 'P9', content)).toEqual({ underReview: false });
    const edit = san.calls.find((c) => c.path === '/product/202509/products/P9/partial_edit')!;
    expect(edit.method).toBe('POST');
    expect(edit.body).toEqual({
      title: content.name,
      description: '<p>Mô tả mới &lt;b&gt;</p>',
      product_attributes: [
        { id: '100149', values: [{ id: '1000854' }] },
        { id: '101489', values: [{ name: 'Cty A' }] },
      ],
    });
  });

  it('sàn đã nhận bản sửa mà bước đọc lại lỗi → không ném (bản sửa đã gửi), underReview false, partial_edit một lần', async () => {
    const san = fakeSan(routes(product(), json({}, 503)));
    expect(await san.methods().updateContent!(TOKEN, 'P9', content)).toEqual({ underReview: false });
    expect(san.calls.filter((c) => c.path.endsWith('/partial_edit'))).toHaveLength(1);
  });

  it('sàn ngừng bán để duyệt (đọc lại PENDING) → underReview true', async () => {
    const san = fakeSan(routes(product(), product({ status: 'PENDING' })));
    expect(await san.methods().updateContent!(TOKEN, 'P9', content)).toEqual({ underReview: true });
  });

  it('sản phẩm sàn nhiều SKU → shared_remote_product; danh mục sàn khác ghép → category_mismatch; không gọi partial_edit', async () => {
    const multi = fakeSan(routes(product({ skus: [{ id: 'S9' }, { id: 'S10' }] })));
    await expect(multi.methods().updateContent!(TOKEN, 'P9', content)).rejects.toMatchObject({ kind: 'rejected', platformCode: 'shared_remote_product' });
    const other = fakeSan(routes(product({ category_chains: [{ id: '700000', is_leaf: true }] })));
    await expect(other.methods().updateContent!(TOKEN, 'P9', content)).rejects.toMatchObject({ kind: 'rejected', platformCode: 'category_mismatch' });
    for (const san of [multi, other]) expect(san.calls.some((c) => c.path.endsWith('/partial_edit'))).toBe(false);
  });

  it('C2-26, C2-27: contentRevision: AUDITING, PRE_APPROVED giữ; APPROVED hoặc 12052547 (không còn bản đang duyệt) → approved; FAILED → lý do', async () => {
    const revision = async (r: Record<string, Response>) => {
      const san = fakeSan(r);
      return { result: await createTiktokAdapter(config, san.fetchFn).contentRevision!(TOKEN, 'P9'), calls: san.calls };
    };
    const review = (audit: unknown, extra: Record<string, unknown> = {}) => ({ 'GET /product/202309/products/P9': ok({ id: 'P9', status: 'ACTIVATE', audit, ...extra }) });
    expect((await revision(review({ status: 'AUDITING' }))).result).toEqual({ state: 'auditing' });
    expect((await revision(review({ status: 'PRE_APPROVED' }))).result).toEqual({ state: 'auditing' });
    expect((await revision(review({ status: 'APPROVED' }))).result).toEqual({ state: 'approved' });
    const failed = await revision(review({ status: 'FAILED' }, { audit_failed_reasons: [{ reasons: ['Mô tả có từ cấm'], suggestions: ['Bỏ từ cấm'] }] }));
    expect(failed.result).toEqual({ state: 'failed', reason: 'Mô tả có từ cấm: Bỏ từ cấm' });
    expect(failed.calls[0]!.query.get('return_under_review_version')).toBe('true');
    const none = await revision({ 'GET /product/202309/products/P9': fail(12052547, 'Precondition Required. no version is currently under review') });
    expect(none.result).toEqual({ state: 'approved' });
  });
});

// Thương hiệu (#400 lát 11, A1): Get Brands 202309 (OAS cục bộ tts-openapi-guide, tra 19/11/2026) theo `brand_name` (tiền tố)
// và `category_id`, lấy đúng tên (không phân biệt hoa thường); thương hiệu T1 chưa uỷ quyền không dùng được (sàn chặn tạo).
describe('createProduct: brand_id theo thương hiệu catalog', () => {
  const product = {
    externalCategoryId: '600042',
    attributes: {},
    name: 'CM-TEST Cốc sứ có quai 350ml thử API',
    description: 'Cốc',
    imageUrls: ['tos-alisg/abc'],
    sellerSku: 'CM-TEST-COC',
    price: '99000',
    quantity: 5,
    weightG: 300,
    lengthMm: 95,
    widthMm: 100,
    heightMm: 120,
  };
  const routes = (brands: Response) => ({
    'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    'GET /product/202309/categories/600042/attributes': ok({ attributes: [] }),
    'GET /product/202309/brands': brands,
    ...PRECHECK_OK,
    'POST /product/202309/products': ok({ product_id: 'P9', skus: [{ id: 'S9' }] }),
    'GET /product/202309/products/P9': ok({ status: 'PENDING' }),
  });
  const created = (san: ReturnType<typeof fakeSan>) =>
    san.calls.find((c) => c.method === 'POST' && c.path === '/product/202309/products')!.body as Record<string, unknown>;

  it('tra theo tên và category, lấy đúng tên không phân biệt hoa thường, gửi brand_id (cả ở listing_check)', async () => {
    const san = fakeSan(
      routes(
        ok({
          brands: [
            { id: 'B0', name: 'Teas Pro', authorized_status: 'AUTHORIZED', brand_status: 'AVAILABLE', is_t1_brand: false },
            { id: 'B1', name: 'TEAS', authorized_status: 'UNAUTHORIZED', is_t1_brand: false },
          ],
        }),
      ),
    );
    await san.methods().createProduct(TOKEN, { ...product, brand: ' teas ' });
    const q = san.calls.find((c) => c.path === '/product/202309/brands')!.query;
    expect(Object.fromEntries(q)).toMatchObject({ brand_name: 'teas', category_id: '600042', category_version: 'v2', page_size: '100' });
    expect(created(san).brand_id).toBe('B1');
    expect((san.calls.find((c) => c.path === '/product/202309/products/listing_check')!.body as Record<string, unknown>).brand_id).toBe('B1');
  });

  it('T1 chưa uỷ quyền, uỷ quyền mà không dùng được ở category, không trùng tên: không gửi brand_id', async () => {
    for (const brands of [
      [{ id: 'B1', name: 'Teas', authorized_status: 'UNAUTHORIEZD', is_t1_brand: true }],
      [{ id: 'B2', name: 'Teas', authorized_status: 'AUTHORIZED', brand_status: 'UNAVAILABLE', is_t1_brand: true }],
      [{ id: 'B3', name: 'Teas Pro', authorized_status: 'AUTHORIZED', brand_status: 'AVAILABLE' }],
    ]) {
      const san = fakeSan(routes(ok({ brands })));
      await san.methods().createProduct(TOKEN, { ...product, brand: 'Teas' });
      expect(created(san)).not.toHaveProperty('brand_id');
    }
  });

  it('Get Brands lỗi thì vẫn tạo, không brand_id; không có thương hiệu thì không gọi Get Brands', async () => {
    const san = fakeSan(routes(fail(36009003, 'busy')));
    expect((await san.methods().createProduct(TOKEN, { ...product, brand: 'Teas' })).externalProductId).toBe('P9');
    expect(created(san)).not.toHaveProperty('brand_id');
    const none = fakeSan(routes(ok({ brands: [] })));
    await none.methods().createProduct(TOKEN, { ...product, brand: null });
    expect(none.calls.some((c) => c.path === '/product/202309/brands')).toBe(false);
  });
});

describe('changeCategory: đổi category giữ trạng thái bán (#467)', () => {
  const input = { externalCategoryId: '600042', attributes: { '100149': 'Việt Nam' } };
  const ATTRS = ok({
    attributes: [
      { id: '100149', name: 'Quốc gia xuất xứ', type: 'PRODUCT_PROPERTY', is_requried: true, values: [{ id: '1000854', name: 'Việt Nam' }] },
    ],
  });
  const product = (status: string) =>
    ok({ id: 'P9', title: 'CM-TEST', status, category_chains: [{ id: '601302', is_leaf: true }], main_images: [{ uri: 'u1' }], skus: [{ id: 'S9', seller_sku: 'A', price: { sale_price: '99000', currency: 'VND' } }] });
  const routes = (status: string, deactivate: Response) => ({
    'GET /product/202309/categories/600042/attributes': ATTRS,
    'GET /product/202309/products/P9': () => product(status),
    'PUT /product/202509/products/P9': ok({ product_id: 'P9' }),
    'POST /product/202309/products/deactivate': deactivate,
  });

  it('sản phẩm đang tắt (SELLER_DEACTIVATED) thì tắt lại sau Edit Product, không lệch', async () => {
    const san = fakeSan(routes('SELLER_DEACTIVATED', ok({})));
    expect(await san.methods().changeCategory!(TOKEN, 'P9', input)).toEqual({ underReview: false, mismatch: [] });
    const put = san.calls.findIndex((c) => c.method === 'PUT');
    const off = san.calls.findIndex((c) => c.path === '/product/202309/products/deactivate');
    expect(put).toBeGreaterThanOrEqual(0);
    expect(off).toBeGreaterThan(put);
    expect(san.calls[off]!.body).toEqual({ product_ids: ['P9'] });
  });

  it('tắt lại lỗi thì báo lệch, không ném', async () => {
    const san = fakeSan(routes('SELLER_DEACTIVATED', json({ code: 12052901, message: 'product status invalid' }, 200)));
    const { mismatch } = await san.methods().changeCategory!(TOKEN, 'P9', input);
    expect(mismatch[0]).toMatch(/chưa tắt lại được/);
  });

  it('lượt thử lại: sản phẩm đã bị bật lại (ACTIVATE) mà app ẩn listing (keepDeactivated) thì vẫn tắt', async () => {
    const san = fakeSan(routes('ACTIVATE', ok({})));
    await san.methods().changeCategory!(TOKEN, 'P9', { ...input, keepDeactivated: true });
    expect(san.calls.some((c) => c.path === '/product/202309/products/deactivate')).toBe(true);
  });

  it('bảng size của app chỉ đưa lên khi sản phẩm sàn chưa có bảng size', async () => {
    const withChart = fakeSan({
      ...routes('ACTIVATE', ok({})),
      'GET /product/202309/products/P9': () => ok({ id: 'P9', title: 'CM-TEST', status: 'ACTIVATE', size_chart: { image: { uri: 'tos/da-co' } }, skus: [{ id: 'S9', seller_sku: 'A' }] }),
    });
    await withChart.methods().changeCategory!(TOKEN, 'P9', { ...input, sizeChartUrl: 'https://img.test/size.png' });
    expect(withChart.calls.some((c) => c.path === '/product/202309/images/upload')).toBe(false);
    expect((withChart.calls.find((c) => c.method === 'PUT')!.body as { size_chart: unknown }).size_chart).toEqual({ image: { uri: 'tos/da-co' } });
  });

  it('sản phẩm sàn chưa có bảng size thì đưa ảnh của app lên (nguồn không an toàn bị chặn trước khi PUT)', async () => {
    const san = fakeSan(routes('ACTIVATE', ok({})));
    await expect(san.methods().changeCategory!(TOKEN, 'P9', { ...input, sizeChartUrl: 'file:///etc/passwd' })).rejects.toMatchObject({ platformCode: 'image_source_invalid' });
    expect(san.calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('sản phẩm đang bán thì không gọi tắt', async () => {
    const san = fakeSan(routes('ACTIVATE', ok({})));
    await san.methods().changeCategory!(TOKEN, 'P9', input);
    expect(san.calls.some((c) => c.path === '/product/202309/products/deactivate')).toBe(false);
  });
});

// Onboarding bán được (09/12/2026): kiểm gian hàng TikTok bằng cùng hai lời gọi của bước kiểm trước khi tạo (#305).
describe('checkSellingReadiness', () => {
  it('đạt hết: hai mục ok, không link sửa', async () => {
    const san = fakeSan({ ...PRECHECK_OK, 'GET /logistics/202309/warehouses': ok(WAREHOUSES) });
    const checks = await san.methods().checkSellingReadiness!(TOKEN);
    expect(checks).toEqual([
      expect.objectContaining({ code: 'shop_not_eligible', ok: true, fixUrl: null }),
      expect.objectContaining({ code: 'no_warehouse', ok: true, fixUrl: null }),
    ]);
  });

  it('prerequisites có mục hỏng: câu nêu lý do sàn trả, chỉ Seller Center', async () => {
    const san = fakeSan({
      'GET /product/202312/prerequisites': ok({
        check_results: [
          { check_item: 'SHOP_STATUS', is_failed: false, fail_reasons: [] },
          { check_item: 'BANK_ACCOUNT', is_failed: true, fail_reasons: ['Chưa liên kết tài khoản ngân hàng'] },
          { check_item: 'TAX_INFO', is_failed: true },
        ],
      }),
      'GET /logistics/202309/warehouses': ok(WAREHOUSES),
    });
    const [eligible] = await san.methods().checkSellingReadiness!(TOKEN);
    expect(eligible).toMatchObject({ code: 'shop_not_eligible', ok: false, fixUrl: TIKTOK_SELLER_CENTER_URL });
    expect(eligible!.message).toContain('Chưa liên kết tài khoản ngân hàng; TAX_INFO');
    expect(eligible!.message).toContain('Seller Center');
  });

  it('không có kho bán (chỉ kho trả hàng): no_warehouse hỏng', async () => {
    const san = fakeSan({
      ...PRECHECK_OK,
      'GET /logistics/202309/warehouses': ok({ warehouses: [{ id: 'RET', type: 'RETURN_WAREHOUSE', is_default: true }] }),
    });
    const checks = await san.methods().checkSellingReadiness!(TOKEN);
    expect(checks[1]).toMatchObject({ code: 'no_warehouse', ok: false, fixUrl: TIKTOK_SELLER_CENTER_URL });
  });

  it('sàn lỗi tạm thì ném, không đoán là hỏng', async () => {
    const san = fakeSan({ 'GET /product/202312/prerequisites': json({}, 503), 'GET /logistics/202309/warehouses': ok(WAREHOUSES) });
    await expect(san.methods().checkSellingReadiness!(TOKEN)).rejects.toBeInstanceOf(MarketplaceError);
  });

  it('đọc kho thẳng từ sàn, không dùng bộ nhớ của kho mặc định', async () => {
    const san = fakeSan({ ...PRECHECK_OK, 'GET /logistics/202309/warehouses': ok(WAREHOUSES) });
    const m = san.methods();
    await m.checkSellingReadiness!(TOKEN);
    await m.checkSellingReadiness!(TOKEN);
    expect(san.calls.filter((c) => c.path === '/logistics/202309/warehouses')).toHaveLength(2);
  });
});

describe('tiktokReadinessChecks', () => {
  it('luôn đủ hai mục theo thứ tự cố định', () => {
    expect(tiktokReadinessChecks([], false).map((c) => [c.code, c.ok])).toEqual([
      ['shop_not_eligible', true],
      ['no_warehouse', false],
    ]);
  });
});
