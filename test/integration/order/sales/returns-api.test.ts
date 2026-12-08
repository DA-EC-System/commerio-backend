// Yêu cầu trả (#202, Documents/21 §20, §20.1, §15.3). Mã ca theo sơ đồ D3 (`kiem-thu/ca-theo-so-do.md`).
import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { registerAdapter, resetAdapters } from '#src/modules/channel/channel/service/marketplaces/index.ts';
import { retryReturnConfirms } from '#src/modules/channel/channel/service/return-pull.ts';
import { ingestMarketplaceOrder, ingestMarketplaceReturn, type PlatformOrder } from '#src/modules/order/index.ts';
import { AppError } from '#src/shared/errors/app-error.ts';
import { ReceiveResult, ReturnListResponse, ReturnRequest, UnmatchedList, UnmatchedParcel } from '#src/modules/order/sales/api/return-schemas.ts';
import { type ReturnStockPort, setReturnStockPort } from '#src/modules/order/sales/service/return-stock-port.ts';
import { withCompany } from '#src/shared/db/client.ts';
import { onReturnInspected } from '#src/modules/order/sales/service/return-ingest.ts';
import { createVariant } from '../../helpers/catalog.ts';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { fakeAdapter } from '../../channel/channel/helpers.ts';
import { noLineInfo, noOrderInfo, noShipping } from './helpers.ts';

const decideReturn = vi.fn(async () => {});
const confirmReturnReceived = vi.fn(async () => {});
const returnReasons = vi.fn(async () => [
  { id: '1001', label: 'Hàng đã qua sử dụng', requiresImage: false },
  { id: '1002', label: 'Thiếu phụ kiện', requiresImage: true },
]);
const uploadImage = vi.fn(async (_token: string, url: string) => `https://vn-live.slatic.net/p/${new URL(url).pathname.split('/').pop()}`);
const lazada = fakeAdapter({
    async getSeller(accessToken) {
      return { externalShopId: accessToken.slice(4), shopName: 'Shop thử', region: 'VN' };
    },
    decideReturn,
    confirmReturnReceived,
    returnReasons,
    uploadImage,
    returnImageTypes: ['image/jpeg', 'image/png'],
});
registerAdapter('lazada', lazada);
afterAll(() => resetAdapters());
afterEach(() => {
  setReturnStockPort();
  decideReturn.mockClear();
  confirmReturnReceived.mockClear();
  uploadImage.mockClear();
});

/** Tệp đính kèm đã tải lên kho (bỏ qua bước PUT): dòng `core.files` có `uploaded_at`. */
async function attachmentFile(name: string, contentType = 'image/jpeg', companyId = company.companyId) {
  const id = randomUUID();
  await testPool().query(
    `insert into core.files (id, company_id, storage_key, file_name, content_type, size_bytes, purpose, uploaded_at)
     values ($1, $2, $3, $4, $5, 2048, 'attachment', now())`,
    [id, companyId, `test/${id}.${contentType === 'image/png' ? 'png' : contentType === 'image/webp' ? 'webp' : 'jpg'}`, name, contentType],
  );
  return id;
}

const app = () => request(testApp());
let company: Awaited<ReturnType<typeof createCompany>>;
let shopId: string;
let variantId: string;
let otherVariant: string;
let sku: string;
let sale: Awaited<ReturnType<typeof addMember>>;
let warehouse: Awaited<ReturnType<typeof addMember>>;
const auth = (r: request.Test, token = company.ceo.token) => r.set('Authorization', `Bearer ${token}`);

beforeAll(async () => {
  company = await createCompany({ optionalModules: [] });
  const res = await auth(app().post('/api/v1/channel/shops/lazada/token')).send({ accessToken: `tok-${randomUUID().slice(0, 12)}` });
  shopId = res.body.shop.id;
  await testPool().query(`update channel.shops set status = 'active', order_cutoff_at = now() where id = $1`, [shopId]);
  ({ variantId, sku } = await createVariant(company.companyId));
  ({ variantId: otherVariant } = await createVariant(company.companyId));
  sale = await addMember(company.companyId, 'sale');
  warehouse = await addMember(company.companyId, 'warehouse');
});

/** Đơn sàn đã giao một kiện hai món, kèm yêu cầu trả từ sàn seed thẳng vào DB (issue: "kiện seed thẳng vào DB"). */
async function seedReturn(status: 'requested' | 'awaiting_return' | 'rejected' = 'requested', kind: 'return' | 'refund' = 'return') {
  const id = `LZ-${randomUUID().slice(0, 8)}`;
  const order: PlatformOrder = {
    shopId,
    externalOrderId: id,
    rawStatus: 'delivered',
    paid: true,
    isCod: false,
    placedAt: new Date(),
    shipBy: null,
    shippingAddress: null,
    shippingFee: '0',
    cancelRequested: false,
    info: noOrderInfo,
    lines: [1, 2].map((n) => ({
      externalLineId: `${id}-${n}`,
      variantId,
      sellerSku: sku,
      productName: 'Áo',
      unitPrice: '32000',
      sellerDiscount: '0',
      platformDiscount: '0',
      packageCode: `FP-${id}`,
      trackingCode: null,
      rawStatus: 'delivered',
      status: 'delivered' as const,
      info: noLineInfo,
      shipping: noShipping,
    })),
  };
  const { orderId } = await withCompany(company.companyId, () => ingestMarketplaceOrder(order));
  const db = testPool();
  const code = `YCT-${randomUUID().slice(0, 6)}`;
  const tracking = `JNT-${randomUUID().slice(0, 8)}`;
  const externalReturnId = randomUUID().slice(0, 12);
  const req = await db.query<{ id: string }>(
    `insert into "order".return_requests (company_id, code, order_id, source, shop_id, external_return_id, status, reason, refund_amount, return_tracking_code, raw_marketplace_status, kind)
     values ($1, $2, $3, 'marketplace', $4, $5, $6, 'Khách đổi ý', 64000, $7, 'REFUND_PENDING', $8) returning id`,
    [company.companyId, code, orderId, shopId, externalReturnId, status, tracking, kind],
  );
  const lines = await db.query<{ id: string; package_id: string }>(
    `select ol.id, pl.package_id from "order".order_lines ol join "order".package_lines pl on pl.order_line_id = ol.id where ol.order_id = $1 order by ol.external_line_id`,
    [orderId],
  );
  for (const [i, l] of lines.rows.entries()) {
    await db.query(
      `insert into "order".return_request_lines (company_id, request_id, order_line_id, package_id, variant_id, quantity, unit_price, unit_cost, external_line_id)
       values ($1, $2, $3, $4, $5, 1, 32000, 15000, $6)`,
      [company.companyId, req.rows[0]!.id, l.id, l.package_id, variantId, `RL-${i}`],
    );
  }
  return { id: req.rows[0]!.id, code, tracking, orderId, externalReturnId, externalOrderId: id };
}

const detail = async (id: string, token?: string) => ReturnRequest.parse((await auth(app().get(`/api/v1/returns/${id}`), token)).body);
const act = (id: string, action: string, body: object, token?: string) => auth(app().post(`/api/v1/returns/${id}/${action}`), token).send(body);
const receive = (body: object, token = warehouse.token) => auth(app().post('/api/v1/returns/receive'), token).send(body);

/** Số chờ xử lý của SKU (0 khi chưa có dòng tồn). */
async function quarantineOf(id: string): Promise<number> {
  const r = await testPool().query(`select quarantine from product.stock_levels where variant_id = $1`, [id]);
  return r.rows[0]?.quarantine ?? 0;
}

/** Cổng kho giả: ghi lại lời gọi, trả phiếu mới (test không cần kho thật). */
function fakePort() {
  const calls: Parameters<ReturnStockPort['receiveBack']>[] = [];
  setReturnStockPort({
    async receiveBack(...args) {
      calls.push(args);
      return { documentId: randomUUID(), number: `KT-${calls.length}` };
    },
  });
  return calls;
}

describe('xem yêu cầu trả (§20)', () => {
  it('danh sách lọc, tìm, đếm theo trạng thái; chi tiết đủ dòng, kiện, lịch sử; công ty khác 404', async () => {
    const r = await seedReturn('requested');
    const list = ReturnListResponse.parse((await auth(app().get(`/api/v1/returns?search=${r.code}`))).body);
    expect(list.items.map((i) => [i.code, i.totalQty, i.refundAmount, i.shopName])).toEqual([[r.code, 2, 64000, 'Shop thử']]);
    expect(list.counts.requested).toBe(1);
    expect(ReturnListResponse.parse((await auth(app().get(`/api/v1/returns?status=closed&search=${r.code}`))).body).total).toBe(0);
    const d = await detail(r.id);
    expect(d.lines.map((l) => [l.variantId, l.quantity, l.unitPrice, l.packageCode?.startsWith('KH-')])).toEqual([
      [variantId, 1, 32000, true],
      [variantId, 1, 32000, true],
    ]);
    expect(d.platform).toMatchObject({ reverseStatus: 'REFUND_PENDING', disputeInProgress: false });
    const other = await createCompany();
    expect((await auth(app().get(`/api/v1/returns/${r.id}`), other.ceo.token)).status).toBe(404);
    expect((await auth(app().get('/api/v1/returns/khong-phai-uuid'))).status).toBe(404);
  });

  it('#363: tìm theo mã vận đơn chiều về (TRRET…, JNTCR…) và mã đơn sàn; danh sách trả hai mã này để màn quét khớp', async () => {
    const tiktok = await seedReturn('awaiting_return');
    const lazada = await seedReturn('awaiting_return');
    const trret = `TRRET${randomUUID().slice(0, 8)}`;
    const jntcr = `JNTCR${randomUUID().slice(0, 8)}`;
    await testPool().query(`update "order".return_requests set return_tracking_code = $2 where id = $1`, [tiktok.id, trret]);
    await testPool().query(`update "order".return_requests set return_tracking_code = $2 where id = $1`, [lazada.id, jntcr]);
    const search = async (q: string) =>
      ReturnListResponse.parse((await auth(app().get(`/api/v1/returns?search=${encodeURIComponent(q)}`))).body).items.map((i) => i.code);
    expect(await search(trret)).toEqual([tiktok.code]);
    expect(await search(jntcr.toLowerCase())).toEqual([lazada.code]);
    expect(await search(lazada.externalOrderId)).toEqual([lazada.code]);
    const list = ReturnListResponse.parse((await auth(app().get(`/api/v1/returns?search=${trret}`))).body);
    expect(list.items[0]).toMatchObject({ returnTrackingCode: trret, order: { externalOrderId: tiktok.externalOrderId } });
    const d = await detail(tiktok.id);
    expect(d).toMatchObject({ returnTrackingCode: trret, order: { externalOrderId: tiktok.externalOrderId } });
  });

  it('thiếu token 401, Kho không có sales.return.process thì 403 trước khi kiểm body', async () => {
    const r = await seedReturn('requested');
    expect((await app().get('/api/v1/returns')).status).toBe(401);
    expect((await act(r.id, 'accept', {}, warehouse.token)).status).toBe(403);
  });
});

/** Sự kiện `sales.return_status_changed` của một yêu cầu, theo thứ tự outbox (#216). */
const statusEvents = async (returnId: string) =>
  (
    await testPool().query<{ payload: { from: string | null; to: string } }>(
      `select payload from core.outbox_messages where type = 'sales.return_status_changed' and payload->>'returnId' = $1 order by id`,
      [returnId],
    )
  ).rows.map((e) => [e.payload.from, e.payload.to]);

describe('thao tác (§20, §20.1)', () => {
  it('chấp nhận: báo sàn kèm mã dòng rồi ghi; lệch version 409; sai trạng thái 409', async () => {
    const r = await seedReturn('requested');
    const seeded = (await statusEvents(r.id)).length;
    expect((await act(r.id, 'accept', { version: 9 })).body.code).toBe('version_conflict');
    // #216: 409 vì lệch version → không phát.
    expect(await statusEvents(r.id)).toHaveLength(seeded);
    const res = await act(r.id, 'accept', { version: 1 }, sale.token);
    expect(res.status).toBe(200);
    expect(ReturnRequest.parse(res.body)).toMatchObject({ status: 'awaiting_return', version: 2 });
    expect(decideReturn).toHaveBeenCalledWith(expect.any(String), expect.any(String), ['RL-0', 'RL-1'], 'accept', { kind: 'return' });
    const again = await act(r.id, 'accept', { version: 2 });
    expect([again.status, again.body.code]).toEqual([409, 'invalid_transition']);
    const history = (await detail(r.id)).statusHistory;
    expect(history.at(-1)).toMatchObject({ from: 'requested', to: 'awaiting_return', source: 'user' });
    const events = await statusEvents(r.id);
    expect(events.slice(seeded)).toEqual([['requested', 'awaiting_return']]);
  });

  it('từ chối yêu cầu sàn bắt buộc reasonId trong danh sách sàn; lý do cần ảnh thì đòi ảnh', async () => {
    const r = await seedReturn('requested');
    expect((await act(r.id, 'reject', { version: 1 })).body.errors).toEqual({ reasonId: expect.any(String) });
    expect((await act(r.id, 'reject', { version: 1, reasonId: '9999' })).body.errors).toEqual({ reasonId: expect.any(String) });
    expect((await act(r.id, 'reject', { version: 1, reasonId: '1002' })).body.errors).toEqual({ attachmentIds: expect.any(String) });
    expect(decideReturn).not.toHaveBeenCalled();
    const ok = ReturnRequest.parse((await act(r.id, 'reject', { version: 1, reasonId: '1001', comment: 'Ảnh cho thấy đã dùng' })).body);
    expect(ok).toMatchObject({ status: 'rejected', rejectReason: { id: '1001', label: 'Hàng đã qua sử dụng' } });
    expect(decideReturn).toHaveBeenCalledWith(expect.any(String), expect.any(String), ['RL-0', 'RL-1'], 'reject', {
      reasonId: '1001',
      comment: 'Ảnh cho thấy đã dùng',
      kind: 'return',
    });
  });

  it('từ chối kèm ảnh (#437): đưa ảnh lên sàn bằng link ký sẵn, gửi URL sàn, gắn ảnh vào yêu cầu, nhật ký giữ URL sàn', async () => {
    const r = await seedReturn('requested');
    const a = await attachmentFile('vet-xuoc.jpg');
    const b = await attachmentFile('hop.png', 'image/png');
    const res = ReturnRequest.parse((await act(r.id, 'reject', { version: 1, reasonId: '1002', attachmentIds: [a, b] })).body);
    expect(res.status).toBe('rejected');
    expect(uploadImage.mock.calls.map(([, url]) => [new URL(url).host, new URL(url).pathname])).toEqual([
      ['commerio-test-private.test-account.r2.cloudflarestorage.com', `/test/${a}.jpg`],
      ['commerio-test-private.test-account.r2.cloudflarestorage.com', `/test/${b}.png`],
    ]);
    const platformImages = [`https://vn-live.slatic.net/p/${a}.jpg`, `https://vn-live.slatic.net/p/${b}.png`];
    expect(decideReturn).toHaveBeenCalledWith(expect.any(String), expect.any(String), ['RL-0', 'RL-1'], 'reject', {
      reasonId: '1002',
      kind: 'return',
      images: [
        { name: 'vet-xuoc.jpg', url: platformImages[0] },
        { name: 'hop.png', url: platformImages[1] },
      ],
    });
    expect(res.attachments.map((f) => [f.fileId, f.name, f.contentType])).toEqual([
      [a, 'vet-xuoc.jpg', 'image/jpeg'],
      [b, 'hop.png', 'image/png'],
    ]);
    const audit = await testPool().query(`select after from core.audit_logs where entity_id = $1 and operation = 'reject'`, [r.id]);
    expect(audit.rows[0].after).toMatchObject({ attachmentIds: [a, b], platformImages });
    // Link ký sẵn chỉ dùng để đưa ảnh lên sàn: không vào nhật ký.
    expect(JSON.stringify(audit.rows[0].after)).not.toContain('X-Amz-Signature');
  });

  it('từ chối kèm ảnh sai kiểu sàn nhận, tệp lạ hay của công ty khác: 422 ở attachmentIds, không báo sàn, không gắn', async () => {
    const r = await seedReturn('requested');
    const webp = await attachmentFile('anh.webp', 'image/webp');
    const wrong = await act(r.id, 'reject', { version: 1, reasonId: '1002', attachmentIds: [webp] });
    expect([wrong.status, Object.keys(wrong.body.errors)]).toEqual([422, ['attachmentIds']]);
    const other = await attachmentFile('khac.jpg', 'image/jpeg', (await createCompany({ optionalModules: [] })).companyId);
    for (const ids of [[randomUUID()], [other]]) {
      const res = await act(r.id, 'reject', { version: 1, reasonId: '1002', attachmentIds: ids });
      expect([res.status, Object.keys(res.body.errors)]).toEqual([422, ['attachmentIds']]);
    }
    expect(decideReturn).not.toHaveBeenCalled();
    expect(uploadImage).not.toHaveBeenCalled();
    expect(ReturnRequest.parse(await detail(r.id))).toMatchObject({ status: 'requested', attachments: [] });
  });

  it('chỉ hoàn tiền (khách giữ hàng): refund_only, refunded, phát sales.return_refunded, đơn không còn cờ', async () => {
    const r = await seedReturn('requested');
    const res = ReturnRequest.parse((await act(r.id, 'refund-only', { version: 1 })).body);
    expect(res).toMatchObject({ status: 'refund_only', money: { refunded: true, refundAmount: 64000 } });
    expect(decideReturn).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(Array), 'refund', { kind: 'return' });
    const event = await testPool().query(`select payload from core.outbox_messages where type = 'sales.return_refunded' and payload->>'returnRequestId' = $1`, [r.id]);
    expect(event.rows.map((e) => e.payload)).toEqual([expect.objectContaining({ orderId: r.orderId, shopId, refundAmount: '64000.00' })]);
    const order = await auth(app().get(`/api/v1/sales/orders/${r.orderId}`));
    expect(order.body.flags).not.toContain('return_requested');
  });

  it('yêu cầu chỉ hoàn tiền: không đồng ý trả hàng được; từ chối theo lý do từ chối hoàn tiền; báo sàn kèm loại', async () => {
    const r = await seedReturn('requested', 'refund');
    expect(ReturnRequest.parse((await detail(r.id))).kind).toBe('refund');
    const accept = await act(r.id, 'accept', { version: 1 });
    expect([accept.status, accept.body.code]).toEqual([409, 'refund_only_request']);
    returnReasons.mockClear();
    const res = ReturnRequest.parse((await act(r.id, 'reject', { version: 1, reasonId: '1001' })).body);
    expect(res.status).toBe('rejected');
    expect(returnReasons).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'refuse-refund');
    expect(decideReturn).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.any(Array), 'reject', { reasonId: '1001', kind: 'refund' });
  });

  it('khách không gửi hàng: bắt buộc lý do, đóng no_show, không báo sàn', async () => {
    const r = await seedReturn('awaiting_return');
    const missing = await act(r.id, 'no-show', { version: 1 });
    expect([missing.status, missing.body.code]).toEqual([422, 'reason_required']);
    const res = ReturnRequest.parse((await act(r.id, 'no-show', { version: 1, reason: 'Quá hạn gửi hàng' })).body);
    expect(res).toMatchObject({ status: 'closed', closeResult: 'no_show', money: { refunded: false } });
    expect(decideReturn).not.toHaveBeenCalled();
  });

  it('ghi nhận sàn xử cho khách: rejected → awaiting_return, không báo sàn', async () => {
    const r = await seedReturn('rejected');
    expect(ReturnRequest.parse((await act(r.id, 'platform-reopen', { version: 1 })).body).status).toBe('awaiting_return');
    expect(decideReturn).not.toHaveBeenCalled();
  });
});

describe('quét nhận hàng trả (§20, §15.3)', () => {
  it('lines sai thì 422 theo bảng §15.3, không ghi gì', async () => {
    const r = await seedReturn('awaiting_return');
    const errorsOf = async (lines: unknown) => (await receive({ code: r.code, lines })).body.errors;
    expect(await errorsOf('x')).toEqual({ lines: expect.any(String) });
    expect(await errorsOf([{ variantId, quantity: -1 }])).toEqual({ 'lines.0.quantity': expect.any(String) });
    expect(await errorsOf([{ variantId, quantity: 1.5 }])).toEqual({ 'lines.0.quantity': expect.any(String) });
    expect(await errorsOf([{ variantId, quantity: 1 }, { variantId, quantity: 0 }])).toEqual({ 'lines.1.variantId': 'Biến thể bị lặp' });
    expect(await errorsOf([{ variantId: randomUUID(), quantity: 1 }])).toEqual({ 'lines.0.variantId': expect.any(String) });
    expect((await detail(r.id)).status).toBe('awaiting_return');
  });

  it('gộp dòng: món vắng quét 0, món ngoài yêu cầu dự kiến 0; yêu cầu sang received, báo sàn đã nhận', async () => {
    const calls = fakePort();
    const r = await seedReturn('awaiting_return');
    const res = ReceiveResult.parse((await receive({ code: r.tracking, lines: [{ variantId: otherVariant, quantity: 1 }] })).body);
    expect(calls[0]![0]).toEqual({ type: 'return_request', id: r.id });
    expect(calls[0]![1]).toEqual([
      { variantId, expected: 2, scanned: 0 },
      { variantId: otherVariant, expected: 0, scanned: 1 },
    ]);
    expect(calls[0]![2]).toMatchObject({ actorId: warehouse.accountId, number: r.code, orderId: r.orderId, shopId, unitCosts: { [variantId]: '15000.00' } });
    expect(res.kind).toBe('matched');
    const d = await detail(r.id);
    expect(d).toMatchObject({ status: 'received', inspection: { number: 'KT-1' }, receivedBy: { id: warehouse.accountId } });
    expect(confirmReturnReceived).toHaveBeenCalledWith(expect.any(String), expect.any(String), ['RL-0', 'RL-1']);
  });

  it('dòng yêu cầu chưa ghép SKU, không quét món nào: 422 validation_failed errors.lines, yêu cầu giữ awaiting_return', async () => {
    const r = await seedReturn('awaiting_return');
    await testPool().query(`update "order".return_request_lines set variant_id = null where request_id = $1`, [r.id]);
    const res = await receive({ code: r.code });
    expect([res.status, res.body.code, Object.keys(res.body.errors ?? {})]).toEqual([422, 'validation_failed', ['lines']]);
    expect((await detail(r.id)).status).toBe('awaiting_return');
  });

  it('#363: yêu cầu khớp mà không gửi lines thì 422 errors.lines, không lập phiếu, yêu cầu giữ awaiting_return', async () => {
    const calls = fakePort();
    const r = await seedReturn('awaiting_return');
    const res = await receive({ code: r.code });
    expect([res.status, res.body.code, Object.keys(res.body.errors ?? {})]).toEqual([422, 'validation_failed', ['lines']]);
    expect(calls).toEqual([]);
    expect((await detail(r.id)).status).toBe('awaiting_return');
  });

  it('#363: nhận 0 trên 2 món (lines rỗng) thì phiếu kiểm ghi thiếu cả hai; nhận 1 thì thiếu 1; lần sau 409 return_not_awaiting', async () => {
    const calls = fakePort();
    const none = await seedReturn('awaiting_return');
    expect((await receive({ code: none.code, lines: [] })).status).toBe(200);
    expect(calls[0]![1]).toEqual([{ variantId, expected: 2, scanned: 0 }]);
    const one = await seedReturn('awaiting_return');
    expect((await receive({ code: one.code, lines: [{ variantId, quantity: 1 }] })).status).toBe(200);
    expect(calls[1]![1]).toEqual([{ variantId, expected: 2, scanned: 1 }]);
    const again = await receive({ code: one.code, lines: [{ variantId, quantity: 1 }] });
    expect([again.status, again.body.code]).toEqual([409, 'return_not_awaiting']);
  });

  it('cổng thật (#208): lập phiếu kiểm hàng hoàn nháp có số dự kiến, số quét; chờ xử lý tăng theo số quét', async () => {
    const r = await seedReturn('awaiting_return');
    const before = await quarantineOf(variantId);
    expect((await receive({ code: r.code, lines: [{ variantId, quantity: 1 }] })).status).toBe(200);
    const doc = await testPool().query(
      `select d.kind, d.status, l.expected_qty, l.scanned_qty from product.stock_documents d join product.stock_document_lines l on l.document_id = d.id
       where d.source_type = 'return_request' and d.source_id = $1`,
      [r.id],
    );
    expect(doc.rows).toEqual([{ kind: 'return_inspection', status: 'draft', expected_qty: 2, scanned_qty: 1 }]);
    expect(await quarantineOf(variantId)).toBe(before + 1);
  });
});

describe('thử lại báo sàn đã nhận hàng (§20.1)', () => {
  const flagOf = async (id: string) =>
    (await testPool().query(`select needs_attention, attention_note from "order".return_requests where id = $1`, [id])).rows[0] as {
      needs_attention: boolean;
      attention_note: string | null;
    };
  const scanFailing = async () => {
    fakePort();
    const r = await seedReturn('awaiting_return');
    confirmReturnReceived.mockRejectedValueOnce(new AppError(503, 'marketplace_unavailable', 'Sàn đang lỗi.'));
    expect((await receive({ code: r.code, lines: [{ variantId, quantity: 2 }] })).status).toBe(200);
    expect(await flagOf(r.id)).toMatchObject({ needs_attention: true, attention_note: expect.stringMatching(/^Chưa báo được sàn đã nhận hàng: Sàn đang lỗi\. App tự thử lại/) });
    confirmReturnReceived.mockClear();
    return r;
  };

  it('báo sàn lỗi lúc quét thì bật cờ; lượt sau thử lại được thì gỡ cờ, lượt kế không gọi sàn nữa', async () => {
    const r = await scanFailing();
    // #216 AC6: quét (awaiting_return → received), rồi bật cờ báo sàn (received = received).
    expect((await statusEvents(r.id)).slice(-2)).toEqual([
      ['awaiting_return', 'received'],
      ['received', 'received'],
    ]);
    const flagged = (await statusEvents(r.id)).length;
    expect(await retryReturnConfirms(company.companyId, shopId, lazada, 'tok')).toBeGreaterThanOrEqual(1);
    expect(confirmReturnReceived).toHaveBeenCalledWith('tok', r.externalReturnId, ['RL-0', 'RL-1']);
    expect(await flagOf(r.id)).toEqual({ needs_attention: false, attention_note: null });
    // Gỡ cờ: thêm đúng một sự kiện from = to.
    expect((await statusEvents(r.id)).slice(flagged)).toEqual([['received', 'received']]);
    confirmReturnReceived.mockClear();
    await retryReturnConfirms(company.companyId, shopId, lazada, 'tok');
    expect(confirmReturnReceived).not.toHaveBeenCalledWith('tok', r.externalReturnId, expect.anything());
  });

  it('thử lại vẫn lỗi thì giữ cờ; mất uỷ quyền thì ném', async () => {
    const r = await scanFailing();
    confirmReturnReceived.mockRejectedValue(new AppError(503, 'marketplace_unavailable', 'Sàn đang lỗi'));
    await retryReturnConfirms(company.companyId, shopId, lazada, 'tok');
    expect((await flagOf(r.id)).needs_attention).toBe(true);
    confirmReturnReceived.mockRejectedValue(new AppError(409, 'marketplace_unauthorized', 'Sàn từ chối token'));
    await expect(retryReturnConfirms(company.companyId, shopId, lazada, 'tok')).rejects.toMatchObject({ code: 'marketplace_unauthorized' });
    confirmReturnReceived.mockReset();
    confirmReturnReceived.mockImplementation(async () => {});
    await retryReturnConfirms(company.companyId, shopId, lazada, 'tok');
  });

  it('lượt kéo thấy sàn đã qua bước chờ hàng về (người bán xác nhận trên Seller Center) thì gỡ cờ', async () => {
    const r = await scanFailing();
    await withCompany(company.companyId, () =>
      ingestMarketplaceReturn({
        shopId,
        externalReturnId: r.externalReturnId,
        externalOrderId: r.externalOrderId,
        kind: 'return',
        status: 'received',
        rawStatus: 'RETURN_OR_REFUND_REQUEST_SUCCESS',
        ofcStatus: null,
        disputeInProgress: false,
        returnTo: null,
        returnTrackingCode: r.tracking,
        reason: 'Khách đổi ý',
        refundAmount: '64000',
        lines: [],
        updatedAt: new Date(),
      }),
    );
    expect(await flagOf(r.id)).toEqual({ needs_attention: false, attention_note: null });
  });
});

describe('kiện trả không khớp (§20)', () => {
  it('không gửi lines: lưu kiện mở, phiếu không dòng; cổng thật (#208): có lines thì phiếu nguồn kiện, gắn vào yêu cầu thì phiếu chuyển sang yêu cầu, chờ xử lý không cộng lần hai', async () => {
    const scanned = `UNK-${randomUUID().slice(0, 8)}`;
    const res = ReceiveResult.parse((await receive({ code: scanned, note: 'Hộp móp' })).body);
    // §20: kiện không khớp luôn có phiếu kiểm hàng hoàn, chưa rõ SKU thì phiếu không dòng
    expect(res).toMatchObject({ kind: 'unmatched', parcel: { scannedCode: scanned, status: 'open', lines: [] } });
    if (res.kind !== 'unmatched') throw new Error('phải là kiện không khớp');
    expect(res.parcel.inspection).not.toBeNull();

    const before = await quarantineOf(variantId);
    const withLines = ReceiveResult.parse((await receive({ code: `UNK-${randomUUID().slice(0, 8)}`, lines: [{ variantId, quantity: 2 }] })).body);
    if (withLines.kind !== 'unmatched') throw new Error('phải là kiện không khớp');
    expect(withLines.parcel.inspection).not.toBeNull();
    const docOf = async () =>
      (
        await testPool().query(
          `select d.source_type, d.source_id, l.expected_qty, l.scanned_qty from product.stock_documents d
           join product.stock_document_lines l on l.document_id = d.id where d.id = $1`,
          [withLines.parcel.inspection!.documentId],
        )
      ).rows;
    expect(await docOf()).toEqual([{ source_type: 'unmatched_parcel', source_id: withLines.parcel.id, expected_qty: 2, scanned_qty: 2 }]);
    expect(await quarantineOf(variantId)).toBe(before + 2);

    const r = await seedReturn('awaiting_return');
    const attached = await auth(app().post(`/api/v1/returns/unmatched/${withLines.parcel.id}/attach`), warehouse.token).send({ version: 1, returnRequestId: r.id });
    expect(attached.status).toBe(200);
    expect(await docOf()).toEqual([{ source_type: 'return_request', source_id: r.id, expected_qty: 2, scanned_qty: 2 }]);
    expect(await quarantineOf(variantId)).toBe(before + 2);
    expect(await detail(r.id)).toMatchObject({ status: 'received', inspection: { id: withLines.parcel.inspection!.documentId } });
  });

  it('phiếu của kiện đã ghi sổ trước khi gắn: gắn vào yêu cầu thì phát inventory.return_inspected theo đơn của yêu cầu', async () => {
    const res = ReceiveResult.parse((await receive({ code: `UNK-${randomUUID().slice(0, 8)}`, lines: [{ variantId, quantity: 2 }] })).body);
    if (res.kind !== 'unmatched') throw new Error('phải là kiện không khớp');
    const docId = res.parcel.inspection!.documentId;
    // Kho chia và ghi sổ phiếu ngay (Documents/21 §20); dựng thẳng trạng thái đã ghi sổ, luồng ghi sổ có test riêng ở inventory.
    await testPool().query(`update product.stock_document_lines set resell_qty = 2, damaged_qty = 0, to_supplier_qty = 0 where document_id = $1`, [docId]);
    await testPool().query(`update product.stock_documents set status = 'posted', posted_at = now() where id = $1`, [docId]);

    const r = await seedReturn('awaiting_return');
    const attached = await auth(app().post(`/api/v1/returns/unmatched/${res.parcel.id}/attach`), warehouse.token).send({ version: 1, returnRequestId: r.id });
    expect(attached.status).toBe(200);
    const ev = await testPool().query(
      `select payload from core.outbox_messages where type = 'inventory.return_inspected' and payload->>'inspectionId' = $1`,
      [docId],
    );
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].payload).toMatchObject({ orderId: r.orderId, shopId, lines: [{ variantId, resellable: 2 }] });
    // Khép vòng: consumer của sales đóng yêu cầu khi nhận sự kiện
    await withCompany(company.companyId, () => onReturnInspected({ payload: ev.rows[0].payload }));
    expect((await detail(r.id)).status).toBe('closed');
  });

  it('có lines: lưu dòng, receiveBack nguồn unmatched_parcel với số quét (inventory đặt dự kiến = quét); gắn vào yêu cầu mở sau thì yêu cầu received', async () => {
    const calls = fakePort();
    const res = ReceiveResult.parse((await receive({ code: `UNK-${randomUUID().slice(0, 8)}`, lines: [{ variantId, quantity: 2 }] })).body);
    if (res.kind !== 'unmatched') throw new Error('phải là kiện không khớp');
    expect(calls[0]![0]).toEqual({ type: 'unmatched_parcel', id: res.parcel.id });
    expect(calls[0]![1]).toEqual([{ variantId, expected: 0, scanned: 2 }]);
    expect(res.parcel).toMatchObject({ lines: [{ variantId, quantity: 2 }], inspection: { number: 'KT-1' } });
    const rows = await testPool().query(`select variant_id, quantity from "order".unmatched_return_parcel_lines where parcel_id = $1`, [res.parcel.id]);
    expect(rows.rows).toEqual([{ variant_id: variantId, quantity: 2 }]);

    const r = await seedReturn('awaiting_return');
    const attached = UnmatchedParcel.parse(
      (await auth(app().post(`/api/v1/returns/unmatched/${res.parcel.id}/attach`), warehouse.token).send({ version: 1, returnRequestId: r.id })).body,
    );
    expect(attached).toMatchObject({ status: 'attached', returnRequest: { id: r.id, code: r.code } });
    expect(calls[1]![0]).toEqual({ type: 'return_request', id: r.id });
    expect(calls[1]![1]).toEqual([{ variantId, expected: 2, scanned: 2 }]);
    expect(calls[1]![2]).toMatchObject({ fromUnmatchedParcelId: res.parcel.id });
    expect((await detail(r.id)).status).toBe('received');
    const again = await auth(app().post(`/api/v1/returns/unmatched/${res.parcel.id}/attach`), warehouse.token).send({ version: 2, returnRequestId: r.id });
    expect([again.status, again.body.code]).toEqual([409, 'parcel_resolved']);
  });

  it('bỏ qua kiện: dismissed kèm lý do, vẫn có trong danh sách theo trạng thái', async () => {
    const res = ReceiveResult.parse((await receive({ code: `UNK-${randomUUID().slice(0, 8)}` })).body);
    if (res.kind !== 'unmatched') throw new Error('phải là kiện không khớp');
    const path = `/api/v1/returns/unmatched/${res.parcel.id}/dismiss`;
    expect((await auth(app().post(path), warehouse.token).send({ version: 1, reason: '' })).body.errors).toEqual({ reason: expect.any(String) });
    const dismissed = UnmatchedParcel.parse((await auth(app().post(path), warehouse.token).send({ version: 1, reason: 'Không phải hàng của shop' })).body);
    expect(dismissed).toMatchObject({ status: 'dismissed', resolution: 'Không phải hàng của shop', resolvedBy: { id: warehouse.accountId } });
    const list = UnmatchedList.parse((await auth(app().get('/api/v1/returns/unmatched?status=dismissed'))).body);
    expect(list.map((p) => p.id)).toContain(res.parcel.id);
  });
});
