import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Order, OrderSummaryPage } from '#src/modules/order/sales/api/schemas.ts';
import { completeDueOrdersOnce, getOrder, ingestMarketplaceOrder, type PlatformOrder } from '#src/modules/order/index.ts';
import { withCompany } from '#src/shared/db/client.ts';
import { createModuleContext } from '#src/wiring.ts';
import { createVariant } from '../../helpers/catalog.ts';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { createOrder } from '../../helpers/sales.ts';
import { seedPackage } from '../fulfillment/helpers.ts';
import { allCancelledWithLiveLine, noLineInfo, noOrderInfo, noShipping } from './helpers.ts';

const app = () => request(testApp());
let company: Awaited<ReturnType<typeof createCompany>>;
let variantId: string;
let sku: string;
let shopId: string;
const ids: Record<string, string> = {};

function order(id: string, lines: { variantId: string | null; status: PlatformOrder['lines'][number]['status']; pkg: string }[], o: Partial<PlatformOrder> = {}) {
  return {
    shopId,
    externalOrderId: id,
    rawStatus: lines.map((l) => l.status).join(','),
    paid: true,
    isCod: true,
    placedAt: new Date('2026-10-29T03:00:00Z'),
    shipBy: null,
    shippingAddress: { name: 'K***h', phone: '84****22', address: 'P**a' },
    shippingFee: '15000',
    cancelRequested: false,
    info: noOrderInfo,
    lines: lines.map((l, i) => ({
      externalLineId: `${id}-${i}`,
      variantId: l.variantId,
      sellerSku: l.variantId ? sku : 'SKU-KHAC',
      productName: 'Áo thun',
      unitPrice: '100000',
      sellerDiscount: '0',
      platformDiscount: '0',
      packageCode: l.pkg,
      trackingCode: null,
      rawStatus: String(l.status),
      status: l.status,
      info: noLineInfo,
      shipping: noShipping,
    })),
    ...o,
  } satisfies PlatformOrder;
}

beforeAll(async () => {
  company = await createCompany({ optionalModules: [] });
  ({ variantId, sku } = await createVariant(company.companyId));
  // Gian hàng thật để danh sách có tên gian hàng (channel qua `ctx.shopsOf`).
  const shop = await testPool().query(
    `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at) values ($1, 'lazada', $2, 'Shop Lazada', 'active', now()) returning id`,
    [company.companyId, `s-${randomUUID().slice(0, 8)}`],
  );
  shopId = shop.rows[0].id;
  const tag = randomUUID().slice(0, 6);
  const add = async (key: string, o: PlatformOrder) => {
    ids[key] = (await withCompany(company.companyId, () => ingestMarketplaceOrder(o))).orderId;
  };
  await add('twoPackages', order(`A-${tag}`, [
    { variantId, status: 'delivered', pkg: `FP-A1-${tag}` },
    { variantId, status: 'in_transit', pkg: `FP-A2-${tag}` },
  ]));
  await add('unmapped', order(`B-${tag}`, [{ variantId: null, status: 'pending', pkg: `FP-B-${tag}` }]));
  await add('unpaid', order(`C-${tag}`, [{ variantId, status: 'pending', pkg: `FP-C-${tag}` }], { paid: false }));
  await add('cancelRequested', order(`D-${tag}`, [{ variantId, status: 'packed', pkg: `FP-D-${tag}` }], { cancelRequested: true }));
});

const get = (path: string, token = company.ceo.token) => app().get(`/api/v1/sales${path}`).set('Authorization', `Bearer ${token}`);

describe('GET /sales/orders (#105)', () => {
  it('trả trang đơn đúng schema, mới trước, có tên gian hàng, giai đoạn suy từ kiện', async () => {
    const res = await get('/orders?pageSize=50');
    expect(res.status).toBe(200);
    const page = OrderSummaryPage.parse(res.body);
    expect(page.total).toBe(4);
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(ids.twoPackages!)).toMatchObject({
      source: 'marketplace',
      shop: { id: shopId, shopName: 'Shop Lazada', platform: 'lazada' },
      customer: null,
      status: 'processing',
      display: { stage: 'in_transit', delivered: 1, packages: 2 },
      total: 215000,
      lineCount: 2,
      paymentMethod: null,
    });
    expect(byId.get(ids.unmapped!)).toMatchObject({ display: { stage: 'unmapped' }, flags: ['unmapped_sku'] });
    expect(byId.get(ids.unpaid!)).toMatchObject({ status: 'unpaid', display: { stage: 'awaiting_payment' } });
    expect(byId.get(ids.cancelRequested!)!.flags).toEqual(['cancel_requested']);
  });

  it('lọc theo trạng thái, giai đoạn, cờ, tìm theo mã đơn sàn; phân trang', async () => {
    const ofQuery = async (q: string) => OrderSummaryPage.parse((await get(`/orders?${q}`)).body);
    expect((await ofQuery('status=unpaid')).items.map((i) => i.id)).toEqual([ids.unpaid]);
    expect((await ofQuery('stage=unmapped')).items.map((i) => i.id)).toEqual([ids.unmapped]);
    expect((await ofQuery('flag=cancel_requested')).items.map((i) => i.id)).toEqual([ids.cancelRequested]);
    expect((await ofQuery('flag=unmapped_sku')).items.map((i) => i.id)).toEqual([ids.unmapped]);
    expect((await ofQuery('stage=awaiting_payment')).items.map((i) => i.id)).toEqual([ids.unpaid]);
    expect((await ofQuery('stage=cancelled')).total).toBe(0);
    expect((await ofQuery('status=unpaid&stage=completed')).total).toBe(0);
    const code = (await ofQuery('pageSize=50')).items.find((i) => i.id === ids.twoPackages)!.code;
    expect((await ofQuery(`search=${code}`)).items.map((i) => i.id)).toEqual([ids.twoPackages]);
    const second = await ofQuery('page=2&pageSize=3');
    expect(second).toMatchObject({ total: 4, page: 2, pageSize: 3 });
    expect(second.items).toHaveLength(1);
  });

  it('lọc flag=cancelling theo cờ suy ra: lệnh huỷ chờ sàn, sàn huỷ cả đơn còn kiện chờ mở; huỷ một món, đơn đã huỷ không tính (DH-B03, KH-B09)', async () => {
    const own = await createCompany();
    const tag = randomUUID().slice(0, 6);
    const add = (o: PlatformOrder) => withCompany(own.companyId, () => ingestMarketplaceOrder(o));
    const two = (id: string) => [
      { variantId: null, status: 'packed' as const, pkg: `FP-${id}-${tag}` },
      { variantId: null, status: 'packed' as const, pkg: `FP-${id}-${tag}` },
    ];
    // Kiện hai món đã đóng, sàn huỷ một món: kiện chờ mở (`edit`), đơn chạy tiếp, không Đang huỷ (25 §8.3 Huỷ dòng).
    const partialOrder = order(`P-${tag}`, two('P'));
    await add(partialOrder);
    await add({ ...partialOrder, lines: partialOrder.lines.map((l, i) => (i === 0 ? { ...l, status: 'cancelled' as const } : l)) });
    // Kiện hai món đã đóng, sàn huỷ cả hai: kiện chờ mở để huỷ, đơn Đang huỷ (25 §8.2).
    const wholeOrder = order(`W-${tag}`, two('W'));
    const whole = (await add(wholeOrder)).orderId;
    await add({ ...wholeOrder, lines: wholeOrder.lines.map((l) => ({ ...l, status: 'cancelled' as const })) });
    const pending = (await add(order(`Q-${tag}`, [{ variantId: null, status: 'pending', pkg: `FP-Q-${tag}` }]))).orderId;
    await testPool().query(`update "order".orders set cancel_pending = true where id = $1`, [pending]);
    await add(order(`R-${tag}`, [{ variantId: null, status: 'pending', pkg: `FP-R-${tag}` }]));
    const res = await app().get('/api/v1/sales/orders?flag=cancelling').set('Authorization', `Bearer ${own.ceo.token}`);
    expect(res.status).toBe(200);
    const page = OrderSummaryPage.parse(res.body);
    expect(page.items.map((i) => i.id).sort()).toEqual([whole, pending].sort());
    for (const i of page.items) expect(i.flags).toContain('cancelling');
  });

  it('cờ hạn bàn giao: due_soon khi còn ≤ 25% tính từ lúc đặt, overdue khi tới hạn; lọc bằng SQL; đơn đã gửi lệnh huỷ vẫn mang, đơn sàn đã huỷ cả đơn không mang (#432)', async () => {
    const own = await createCompany();
    const tag = randomUUID().slice(0, 6);
    const H = 3_600_000;
    const now = Date.now();
    const ids432: Record<string, string> = {};
    const add = async (key: string, line: 'pending' | 'in_transit', placedAgo: number, shipIn: number) => {
      const o = order(`T${key}-${tag}`, [{ variantId: null, status: line, pkg: `FP-T${key}-${tag}` }], {
        placedAt: new Date(now - placedAgo * H),
        shipBy: new Date(now + shipIn * H),
      });
      ids432[key] = (await withCompany(own.companyId, () => ingestMarketplaceOrder(o))).orderId;
    };
    await add('early', 'pending', 1, 15); // còn 15/16: không cờ
    await add('dueSoon', 'pending', 13, 3); // còn 3/16: due_soon
    await add('lateIngest', 'pending', 40, 8); // đặt 40 giờ trước, app vừa nhận: 8/48 → due_soon (tính từ lúc đặt)
    await add('overdue', 'pending', 20, -1); // quá hạn 1 giờ
    await add('handedOver', 'in_transit', 20, -1); // quá hạn nhưng đã bàn giao: không cờ
    // Đã gửi lệnh huỷ, sàn chưa huỷ: sàn có thể từ chối nên người bán vẫn phải giao, cờ tính như đơn thường (review #546).
    await add('cancelPendingOverdue', 'pending', 20, -1);
    await testPool().query(`update "order".orders set cancel_pending = true where id = $1`, [ids432.cancelPendingOverdue]);
    // Sàn đã huỷ cả đơn, kiện đã đóng còn chờ mở để huỷ: không còn phải giao, không cờ.
    await add('platformCancelledOverdue', 'pending', 20, -1);
    await testPool().query(
      `with l as (update "order".order_lines set cancelled_qty = quantity where order_id = $1 returning id)
       update "order".package_lines set pending_drop_qty = quantity where order_line_id in (select id from l)`,
      [ids432.platformCancelledOverdue],
    );
    await testPool().query(
      `update "order".packages set status = 'packed', needs_open = true, open_purpose = 'cancel' where order_id = $1`,
      [ids432.platformCancelledOverdue],
    );

    const list = async (q: string) => {
      const res = await app().get(`/api/v1/sales/orders?pageSize=50${q}`).set('Authorization', `Bearer ${own.ceo.token}`);
      expect(res.status).toBe(200);
      return OrderSummaryPage.parse(res.body);
    };
    expect((await list('&flag=due_soon')).items.map((i) => i.id).sort()).toEqual([ids432.dueSoon, ids432.lateIngest].sort());
    expect((await list('&flag=overdue')).items.map((i) => i.id).sort()).toEqual([ids432.overdue, ids432.cancelPendingOverdue].sort());
    // Hàm domain và câu SQL cùng kết quả: cờ trong `flags` khớp bộ lọc trên mọi đơn.
    const expected: Record<string, string | null> = {
      early: null,
      dueSoon: 'due_soon',
      lateIngest: 'due_soon',
      overdue: 'overdue',
      handedOver: null,
      cancelPendingOverdue: 'overdue',
      platformCancelledOverdue: null,
    };
    const byId = new Map((await list('')).items.map((i) => [i.id, i.flags]));
    for (const [key, flag] of Object.entries(expected)) {
      const flags = byId.get(ids432[key]!)!;
      expect(flags.filter((f) => f === 'due_soon' || f === 'overdue'), key).toEqual(flag ? [flag] : []);
    }
  });

  it('cờ có yêu cầu trả: lọc theo yêu cầu trả còn mở, yêu cầu đã đóng không tính', async () => {
    const insert = (status: string, close: string | null) =>
      testPool().query(
        `insert into "order".return_requests (company_id, code, order_id, source, shop_id, external_return_id, status, close_result, reason)
         values ($1, $2, $3, 'marketplace', $4, $5, $6, $7, 'Khách đổi ý')`,
        [company.companyId, `TR-${randomUUID().slice(0, 8)}`, ids.twoPackages, shopId, randomUUID(), status, close],
      );
    await insert('closed', 'inspected');
    // `refund_only` không tính là mở (Documents/21 §19.1, #202).
    await insert('refund_only', null);
    let page = OrderSummaryPage.parse((await get('/orders?flag=return_requested')).body);
    expect(page.total).toBe(0);
    await insert('requested', null);
    page = OrderSummaryPage.parse((await get('/orders?flag=return_requested')).body);
    expect(page.items.map((i) => [i.id, i.flags.includes('return_requested')])).toEqual([[ids.twoPackages, true]]);
  });

  it('lọc theo gian hàng (link từ hộp thoại ngắt, Documents/21 §18.6.1)', async () => {
    const ofShop = async (id: string) => OrderSummaryPage.parse((await get(`/orders?shopId=${id}&pageSize=50`)).body);
    expect((await ofShop(shopId)).total).toBe(4);
    expect((await ofShop(randomUUID())).total).toBe(0);
    const bad = await get('/orders?shopId=khong-phai-uuid');
    expect(bad.status).toBe(422);
    expect(Object.keys(bad.body.errors)).toEqual(['shopId']);
  });

  it('tham số sai 422 theo ô', async () => {
    const res = await get('/orders?stage=khong_co&pageSize=500');
    expect(res.status).toBe(422);
    expect(Object.keys(res.body.errors).sort()).toEqual(['pageSize', 'stage']);
  });
});

describe('GET /sales/orders/:id (#105)', () => {
  it('chi tiết đúng schema: dòng, kiện theo mã sàn, lịch sử, lý do chưa hoàn tất', async () => {
    const res = await get(`/orders/${ids.twoPackages}`);
    expect(res.status).toBe(200);
    const o = Order.parse(res.body);
    expect(o.lines).toHaveLength(2);
    expect(o.lines[0]).toMatchObject({ variantId, sku, unitPrice: 100000, lineTotal: 100000, externalSku: sku });
    expect(o.packages.map((p) => [p.status, p.platformPackageCode?.startsWith('FP-A')])).toEqual([
      ['delivered', true],
      ['in_transit', true],
    ]);
    expect(o.packages[0]).toMatchObject({ code: expect.stringMatching(/^KH-\d{6}$/), totalQty: 1, customerName: 'K***h' });
    expect(o.packages[0]!.deliveredAt).not.toBeNull();
    expect(o.completionBlocker).toBe('packages_open');
    expect(o.returnWindowEndsAt).not.toBeNull();
    expect(o.statusHistory.map((h) => [h.from, h.to, h.source])).toEqual([
      [null, 'unpaid', 'marketplace'],
      ['unpaid', 'processing', 'marketplace'],
    ]);
    expect(o).toMatchObject({ subtotal: 200000, shippingFee: 15000, invoiceNumber: null, shippingAddress: { name: 'K***h' } });
  });

  it('dòng chưa ghép: variantId null, sku lấy SKU sàn', async () => {
    const o = Order.parse((await get(`/orders/${ids.unmapped}`)).body);
    expect(o.lines[0]).toMatchObject({ variantId: null, sku: 'SKU-KHAC', externalSku: 'SKU-KHAC', attributesLabel: '' });
  });

  it('401 không token; 403 thiếu sales.order.view; 404 công ty khác và id sai dạng', async () => {
    expect((await app().get('/api/v1/sales/orders')).status).toBe(401);
    const warehouse = await addMember(company.companyId, 'warehouse');
    expect((await get('/orders', warehouse.token)).status).toBe(403);
    const other = await createCompany();
    expect((await get(`/orders/${ids.twoPackages}`, other.ceo.token)).status).toBe(404);
    expect((await get('/orders/khong-phai-uuid')).status).toBe(404);
    expect(OrderSummaryPage.parse((await get('/orders', other.ceo.token)).body).total).toBe(0);
  });
});

describe('thông tin đơn sàn ở danh sách và chi tiết (#260)', () => {
  let rich: Awaited<ReturnType<typeof createCompany>>;
  const richIds: Record<string, string> = {};

  beforeAll(async () => {
    rich = await createCompany({ optionalModules: [] });
    const v = await createVariant(rich.companyId);
    const shop = await testPool().query(
      `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at) values ($1, 'lazada', $2, 'Shop Lazada', 'active', now()) returning id`,
      [rich.companyId, `s-${randomUUID().slice(0, 8)}`],
    );
    const tag = randomUUID().slice(0, 6);
    const base = { ...order(`R-${tag}`, []), shopId: shop.rows[0].id };
    const line = (i: number, info: Partial<typeof noLineInfo>) => ({
      externalLineId: `R-${tag}-${i}`,
      variantId: v.variantId,
      sellerSku: v.sku,
      productName: `Áo ${i}`,
      unitPrice: '100000',
      sellerDiscount: '10000',
      platformDiscount: '0',
      packageCode: `FP-R-${tag}`,
      trackingCode: null,
      rawStatus: 'canceled',
      status: 'cancelled' as const,
      info: { ...noLineInfo, ...info },
      shipping: { ...noShipping, shipmentProvider: 'Drop-off: J&T VN, Delivery: J&T VN', shippingProviderType: 'standard' },
    });
    richIds.marketplace = (
      await withCompany(rich.companyId, () =>
        ingestMarketplaceOrder({
          ...base,
          shippingAddress: { name: 'N***n', phone: '84****11', address: 'P**a, Phường Bến Nghé', ward: 'Phường Bến Nghé', postCode: null, raw: { city: 'Phường Bến Nghé' } },
          info: { platformPaymentMethod: 'MIXEDCARD', buyerNote: 'Gọi trước', shippingFeeOriginal: '30000', shippingFeeDiscountSeller: '5000', shippingFeeDiscountPlatform: '10000' },
          lines: [
            line(0, {
              thumbnailUrl: 'https://img/0.jpg',
              attributesLabel: 'Màu: Đỏ',
              externalSkuId: '1175',
              externalShopSku: '1175_VNAMZ',
              externalProductId: '900',
              paidPrice: '90000',
              taxAmount: '0',
              cancelReason: 'Đổi ý',
              cancelReasonDetail: 'Khách đặt nhầm',
              cancelInitiator: 'buyer',
              cancelKind: 'cancellation',
            }),
            { ...line(1, { cancelKind: 'failed_delivery' }), unitPrice: '50000' },
          ],
        }),
      )
    ).orderId;
    richIds.manual = (await createOrder(rich.companyId, { lines: [{ variantId: v.variantId, quantity: 3, unitPrice: 20000 }] })).orderId;
  });

  const getRich = (path: string) => get(path, rich.ceo.token);

  it('danh sách: mã đơn sàn, người nhận, phương thức trên sàn, dòng đầu, tổng số lượng; đơn tay để null', async () => {
    const page = OrderSummaryPage.parse((await getRich('/orders?pageSize=50')).body);
    const byId = new Map(page.items.map((i) => [i.id, i]));
    expect(byId.get(richIds.marketplace!)).toMatchObject({
      externalOrderId: expect.stringMatching(/^R-/),
      recipientName: 'N***n',
      paymentMethod: null,
      platformPaymentMethod: 'MIXEDCARD',
      totalQty: 2,
      itemsPreview: { productName: 'Áo 0', attributesLabel: 'Màu: Đỏ', thumbnailUrl: 'https://img/0.jpg', quantity: 1 },
    });
    expect(byId.get(richIds.manual!)).toMatchObject({
      externalOrderId: null,
      recipientName: null,
      platformPaymentMethod: null,
      paymentMethod: 'prepaid',
      totalQty: 3,
      itemsPreview: { attributesLabel: '', thumbnailUrl: null, quantity: 3 },
    });
  });

  it('chi tiết: địa chỉ có phường, phí ship gốc và giảm, ghi chú khách, thông tin dòng, vận chuyển kiện', async () => {
    const o = Order.parse((await getRich(`/orders/${richIds.marketplace}`)).body);
    expect(o).toMatchObject({
      buyerNote: 'Gọi trước',
      shippingFeeOriginal: 30000,
      shippingFeeDiscountSeller: 5000,
      shippingFeeDiscountPlatform: 10000,
      shippingAddress: { name: 'N***n', ward: 'Phường Bến Nghé', postCode: null },
    });
    expect(o.shippingAddress).not.toHaveProperty('raw');
    expect(o.lines[0]).toMatchObject({
      attributesLabel: 'Màu: Đỏ',
      thumbnailUrl: 'https://img/0.jpg',
      externalSkuId: '1175',
      externalShopSku: '1175_VNAMZ',
      externalProductId: '900',
      paidPrice: 90000,
      taxAmount: 0,
      cancelReason: 'Đổi ý',
      cancelReasonDetail: 'Khách đặt nhầm',
      cancelInitiator: 'buyer',
      cancelKind: 'cancellation',
      reverseOrderId: null,
      returnStatus: null,
    });
    expect(o.lines[1]).toMatchObject({ attributesLabel: '', paidPrice: null, cancelInitiator: null, cancelKind: 'failed_delivery' });
    expect(o.packages[0]).toMatchObject({
      shipmentProvider: 'Drop-off: J&T VN, Delivery: J&T VN',
      shippingProviderType: 'standard',
      promisedShippingAt: null,
    });
    // Dòng kiện đã ghép hiện nhãn của biến thể app (21 §19.2); biến thể app không có thuộc tính thì dùng `variation` của sàn.
    expect(o.packages[0]!.lines[0]).toMatchObject({ attributesLabel: 'Màu: Đỏ', externalSku: expect.any(String), untracked: false });
  });

  it('thứ tự dòng theo mã món sàn: …9 trước …10 ở chi tiết và dòng đầu của danh sách', async () => {
    const tag = randomUUID().slice(0, 6);
    const shopId = (await testPool().query(`select id from channel.shops where company_id = $1 limit 1`, [rich.companyId])).rows[0].id;
    const v = await createVariant(rich.companyId);
    const mk = (n: number) => ({
      externalLineId: `O-${tag}-${n}`,
      variantId: v.variantId,
      sellerSku: v.sku,
      productName: `Món ${n}`,
      unitPrice: '10000',
      sellerDiscount: '0',
      platformDiscount: '0',
      packageCode: null,
      trackingCode: null,
      rawStatus: 'pending',
      status: 'pending' as const,
      info: noLineInfo,
      shipping: noShipping,
    });
    const { orderId } = await withCompany(rich.companyId, () =>
      ingestMarketplaceOrder({ ...order(`O-${tag}`, []), shopId, lines: [mk(10), mk(9)] }),
    );
    const o = Order.parse((await getRich(`/orders/${orderId}`)).body);
    expect(o.lines.map((l) => l.productName)).toEqual(['Món 9', 'Món 10']);
    const page = OrderSummaryPage.parse((await getRich(`/orders?search=O-${tag}`)).body);
    expect(page.items[0]?.itemsPreview?.productName).toBe('Món 9');
  });

  it('đơn tạo tay: các trường sàn null', async () => {
    const o = Order.parse((await getRich(`/orders/${richIds.manual}`)).body);
    expect(o).toMatchObject({ buyerNote: null, shippingFeeOriginal: null, shippingAddress: null });
    expect(o.lines[0]).toMatchObject({ thumbnailUrl: null, externalSkuId: null, paidPrice: null, cancelKind: null, attributesLabel: '' });
  });
});

describe('lọc phương thức thanh toán và người nhận (review #261 điểm 2, 6)', () => {
  let c: Awaited<ReturnType<typeof createCompany>>;
  const o: Record<string, string> = {};

  beforeAll(async () => {
    c = await createCompany({ optionalModules: [] });
    const v = await createVariant(c.companyId);
    const shop = await testPool().query(
      `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at) values ($1, 'lazada', $2, 'Shop Lazada', 'active', now()) returning id`,
      [c.companyId, `s-${randomUUID().slice(0, 8)}`],
    );
    const tag = randomUUID().slice(0, 6);
    const platform = async (id: string, isCod: boolean) =>
      (
        await withCompany(c.companyId, () =>
          ingestMarketplaceOrder({ ...order(id, [{ variantId: v.variantId, status: 'pending', pkg: `FP-${id}` }]), shopId: shop.rows[0].id, isCod }),
        )
      ).orderId;
    o.platformCod = await platform(`PC-${tag}`, true);
    o.platformPrepaid = await platform(`PP-${tag}`, false);
    const line = [{ variantId: v.variantId, quantity: 1, unitPrice: 10000 }];
    o.manualCod = (await createOrder(c.companyId, { lines: line, paymentMethod: 'cod' })).orderId;
    o.manualPrepaid = (await createOrder(c.companyId, { lines: line, paymentMethod: 'prepaid' })).orderId;
    o.inbox = (await createOrder(c.companyId, { lines: line, source: 'inbox' })).orderId;
    // Đơn hộp thư chưa gắn khách nhưng có địa chỉ giao: không phải đơn sàn nên không có `recipientName`.
    await testPool().query(`update "order".orders set shipping_address = $2 where id = $1`, [o.inbox, { name: 'Lan', phone: '0900000000', address: '1 Lê Lợi' }]);
  });

  const ids = async (query: string) =>
    OrderSummaryPage.parse((await get(`/orders?pageSize=50${query}`, c.ceo.token)).body)
      .items.map((i) => i.id)
      .sort();

  it('cod gồm đơn sàn thu hộ (is_cod) và đơn tự bán cod; prepaid gồm đơn sàn trả trước và đơn tự bán trả trước', async () => {
    expect(await ids('&paymentMethod=cod')).toEqual([o.platformCod, o.manualCod].sort());
    expect(await ids('&paymentMethod=prepaid')).toEqual([o.platformPrepaid, o.manualPrepaid, o.inbox].sort());
  });

  it('recipientName chỉ có ở đơn sàn chưa gắn khách', async () => {
    const page = OrderSummaryPage.parse((await get('/orders?pageSize=50', c.ceo.token)).body);
    const byId = new Map(page.items.map((i) => [i.id, i.recipientName]));
    expect(byId.get(o.platformCod!)).toBe('K***h');
    expect(byId.get(o.inbox!)).toBeNull();
  });
});

describe('cờ pickup_unconfirmed của kiện (#199 phần a, 21 §19.2)', () => {
  it('AC13: GET /orders/:id có cờ khi kho quét quá 24 giờ mà sàn chưa xác nhận; tắt khi sàn đã xác nhận', async () => {
    const { orderId, packageId } = await seedPackage(company.companyId, {
      status: 'in_transit',
      handoverSource: 'scan',
      handedOverAt: new Date(Date.now() - 25 * 3_600_000),
      lines: [{ variantId, quantity: 1 }],
    });
    const flags = async () => {
      const res = await get(`/orders/${orderId}`);
      expect(res.status).toBe(200);
      return Order.parse(res.body).packages.find((p) => p.id === packageId)!.flags;
    };
    expect(await flags()).toContain('pickup_unconfirmed');

    await testPool().query('update "order".packages set pickup_confirmed_at = now() where id = $1', [packageId]);
    expect(await flags()).not.toContain('pickup_unconfirmed');
  });
});

describe('dòng ghép không quản tồn không mang cờ Chưa ghép (spec 237 AC15)', () => {
  let untrackedOrderId: string;

  beforeAll(async () => {
    ({ orderId: untrackedOrderId } = await withCompany(company.companyId, () => ingestMarketplaceOrder(order('U-237', [
      { variantId: null, status: 'pending', pkg: 'FP-U1' },
      { variantId: null, status: 'pending', pkg: 'FP-U2' },
    ]))));
  });

  const setUntracked = async (lineId: string) => {
    await testPool().query(`update "order".order_lines set stock_untracked = true where id = $1`, [lineId]);
  };

  const lineIds = async (): Promise<[string, string]> => {
    const { rows } = await testPool().query<{ id: string }>(
      `select id from "order".order_lines where order_id = $1 order by id`,
      [untrackedOrderId],
    );
    return [rows[0]!.id, rows[1]!.id];
  };

  it('một dòng không quản tồn: đơn vẫn có cờ (dòng kia chưa ghép thật), lines trả untracked', async () => {
    const [a, b] = await lineIds();
    await setUntracked(a);
    const o = Order.parse((await get(`/orders/${untrackedOrderId}`)).body);
    expect(o.flags).toContain('unmapped_sku');
    expect(o.lines.filter((l) => l.untracked)).toHaveLength(1);
    expect(o.lines.find((l) => l.id === a)).toMatchObject({ variantId: null, untracked: true });
    expect(o.lines.find((l) => l.id === b)).toMatchObject({ variantId: null, untracked: false });
  });

  it('mọi dòng không quản tồn: cờ tắt, lọc stage/flag không còn đơn này', async () => {
    const [, b] = await lineIds();
    await setUntracked(b);
    const o = Order.parse((await get(`/orders/${untrackedOrderId}`)).body);
    expect(o.flags).not.toContain('unmapped_sku');
    expect(o.lines.every((l) => l.untracked)).toBe(true);
    const list = OrderSummaryPage.parse((await get('/orders?flag=unmapped_sku&pageSize=50')).body);
    expect(list.items.map((i) => i.id)).toEqual([ids.unmapped]);
  });
});

describe('báo cáo thất lạc của kiện ở chi tiết đơn (#238 §5.3)', () => {
  it('GET /orders/:id trả lostReport kèm tên người báo', async () => {
    const kho = await addMember(company.companyId, 'warehouse');
    const { orderId, packageId } = await seedPackage(company.companyId, {
      status: 'in_transit',
      lines: [{ variantId, quantity: 1, unitCost: '100000.00' }],
    });
    const { rows } = await testPool().query<{ version: number }>('select version from "order".packages where id = $1', [packageId]);
    const reported = await app()
      .post(`/api/v1/fulfillment/packages/${packageId}/report-lost`)
      .set('Authorization', `Bearer ${kho.token}`)
      .send({ version: rows[0]!.version, claimCode: 'KN-001' });
    expect(reported.status, JSON.stringify(reported.body)).toBe(200);

    const res = await get(`/orders/${orderId}`);

    expect(res.status).toBe(200);
    const lostReport = Order.parse(res.body).packages.find((p) => p.id === packageId)!.lostReport;
    expect(lostReport).toMatchObject({ by: { id: kho.accountId, name: 'Nhân Viên Thử' }, claimCode: 'KN-001' });
  });
});

describe('hạn trả theo gian hàng (#236)', () => {
  const DAY = 86_400_000;
  let co: Awaited<ReturnType<typeof createCompany>>;
  let shop15: string, tiktok: string;

  beforeAll(async () => {
    co = await createCompany({ optionalModules: [] });
    const r = await testPool().query<{ id: string }>(
      `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at, return_window_days)
       values ($1, 'lazada', $2, 'Shop 15 ngày', 'active', now(), 15) returning id`,
      [co.companyId, `s-${randomUUID().slice(0, 8)}`],
    );
    shop15 = r.rows[0]!.id;
    const t = await testPool().query<{ id: string }>(
      `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at)
       values ($1, 'tiktok', $2, 'Shop TikTok', 'active', now()) returning id`,
      [co.companyId, `t-${randomUUID().slice(0, 8)}`],
    );
    tiktok = t.rows[0]!.id;
  });

  /**
   * Đơn một kiện đã giao `daysAgo` ngày trước (theo giờ thật: chi tiết đơn tính theo `Date.now()`). Việc hoàn tất của
   * file khác chạy song song theo giờ thật (`complete.test.ts`, `lost.test.ts`): `prepare` ghi điều kiện chặn (yêu cầu
   * trả, cột COD, trạng thái) trước khi lùi mốc giao, để đơn không lúc nào vừa qua hạn trả vừa chưa bị chặn.
   */
  async function deliveredOrder(
    daysAgo: number,
    prepare?: (orderId: string) => Promise<unknown>,
    shopId = shop15,
  ): Promise<{ orderId: string; deliveredAt: Date }> {
    const tag = randomUUID().slice(0, 8);
    const { orderId } = await withCompany(co.companyId, () =>
      ingestMarketplaceOrder(order(`R-${tag}`, [{ variantId: null, status: 'delivered', pkg: `FP-R-${tag}` }], { shopId })),
    );
    await prepare?.(orderId);
    const deliveredAt = new Date(Date.now() - daysAgo * DAY);
    await testPool().query(`update "order".packages set delivered_at = $2 where order_id = $1`, [orderId, deliveredAt]);
    return { orderId, deliveredAt };
  }
  /** Đơn đã hoàn tất ở lượt trước, hạn trả đã lưu `stored`. */
  const markCompleted = (orderId: string, stored: Date) =>
    testPool().query(
      `update "order".orders set status = 'completed', outcome = 'full', completed_at = now(), return_window_ends_at = $2 where id = $1`,
      [orderId, stored],
    );
  const detail = async (id: string) => {
    const res = await get(`/orders/${id}`, co.ceo.token);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return Order.parse(res.body);
  };

  it('AC24a: đơn processing mọi kiện cancelled → completionBlocker all_packages_cancelled', async () => {
    // Việc nền không khép đơn còn món sống ngoài kiện (P2), nên đơn giữ `processing` tất định.
    const { orderId } = await allCancelledWithLiveLine(co.companyId);
    expect(await detail(orderId)).toMatchObject({ status: 'processing', completionBlocker: 'all_packages_cancelled' });
  });

  it('AC1: gian hàng 15 ngày, giao 8 ngày trước → chờ hạn trả, hạn = mốc giao + 15 ngày', async () => {
    const { orderId, deliveredAt } = await deliveredOrder(8);

    const body = await detail(orderId);

    expect(body.completionBlocker).toBe('return_window');
    expect(body.returnWindowEndsAt).toBe(new Date(deliveredAt.getTime() + 15 * DAY).toISOString());
  });

  it('AC13: gian hàng TikTok, giao 30 ngày trước, sàn còn DELIVERED → return_window, returnWindowEndsAt null', async () => {
    const { orderId } = await deliveredOrder(30, undefined, tiktok);

    const body = await detail(orderId);

    expect(body.status).toBe('processing');
    expect(body.completionBlocker).toBe('return_window');
    expect(body.returnWindowEndsAt).toBeNull();
  });

  it('đơn đã huỷ trả returnWindowEndsAt null dù cột có mốc sàn báo lúc còn cờ Đang huỷ (review PR 2)', async () => {
    // Sàn huỷ đơn còn kiện chờ mở: đơn processing cờ Đang huỷ nhận mốc CANCELLED; kho mở kiện xong thì đơn sang cancelled.
    const { orderId } = await deliveredOrder(1, undefined, tiktok);
    await testPool().query(`update "order".orders set status = 'cancelled', return_window_ends_at = now() - interval '1 day' where id = $1`, [orderId]);

    const body = await detail(orderId);

    expect(body.status).toBe('cancelled');
    expect(body.returnWindowEndsAt).toBeNull();
  });

  it('D1-W (US-DH-16 2, AC7): qua hạn trả mà còn yêu cầu trả requested → việc hoàn tất bỏ qua, chi tiết đơn return_requested', async () => {
    const { orderId } = await deliveredOrder(16, (id) =>
      testPool().query(
        `insert into "order".return_requests (company_id, code, order_id, source, shop_id, external_return_id, reason)
         values ($1, $2, $3, 'marketplace', $4, $5, 'Khách đổi ý')`,
        [co.companyId, `TR-${randomUUID().slice(0, 8)}`, id, shop15, randomUUID()],
      ),
    );

    await completeDueOrdersOnce(new Date(), createModuleContext());

    const body = await detail(orderId);
    expect(body.status).toBe('processing');
    expect(body.completionBlocker).toBe('return_requested');
  });

  it('AC8: qua hạn trả, kiện tự giao thu COD chưa xác nhận → cod_unconfirmed', async () => {
    const { orderId } = await deliveredOrder(16, (id) =>
      testPool().query(
        `update "order".packages set self_delivery = true, cod_expected = 100000, delivered_by = $2 where order_id = $1`,
        [id, randomUUID()],
      ),
    );

    expect((await detail(orderId)).completionBlocker).toBe('cod_unconfirmed');
  });

  it('AC10: đơn đã hoàn tất trả hạn đã lưu, không tính lại khi gian hàng đổi số ngày', async () => {
    const stored = new Date(Date.now() - 5 * DAY);
    const { orderId } = await deliveredOrder(20, (id) => markCompleted(id, stored));
    await testPool().query('update channel.shops set return_window_days = 30 where id = $1', [shop15]);

    const body = await detail(orderId);

    expect(body.returnWindowEndsAt).toBe(stored.toISOString());
    expect(body.completionBlocker).toBeNull();
  });

  it('đơn đã hoàn tất không đọc chính sách gian hàng: channel lỗi vẫn trả chi tiết với hạn đã lưu', async () => {
    const stored = new Date(Date.now() - 5 * DAY);
    const { orderId } = await deliveredOrder(20, (id) => markCompleted(id, stored));
    const policyDown = vi.fn(async (): Promise<never> => {
      throw new Error('channel lỗi');
    });

    const body = await withCompany(co.companyId, () => getOrder({ ...createModuleContext(), returnPoliciesOf: policyDown }, orderId));

    expect(body.returnWindowEndsAt).toBe(stored.toISOString());
    expect(policyDown).not.toHaveBeenCalled();
  });

  it('đơn processing mà ctx thiếu returnPoliciesOf → lỗi, không rơi về 7 ngày', async () => {
    const { orderId } = await deliveredOrder(8);

    await expect(
      withCompany(co.companyId, () => getOrder({ ...createModuleContext(), returnPoliciesOf: undefined }, orderId)),
    ).rejects.toMatchObject({ status: 500, code: 'internal_error' });
  });
});
