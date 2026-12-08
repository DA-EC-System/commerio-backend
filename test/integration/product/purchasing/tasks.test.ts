import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { TaskList } from '#src/modules/core/tasks/api/schemas.ts';
import { createVariant } from '../../helpers/catalog.ts';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { countBody, createReceipt, createRequest, createSupplier, orderedRequest, postedReceipt, pur, runActions } from './helpers.ts';

// Nguồn nhắc nhập hàng của GET /tasks (Documents/21 §14.2, commerio-backend#209), qua app thật.
let A: { companyId: string; ceo: string; requester: string; kho: string; sale: string; supplierId: string; v1: string };

beforeAll(async () => {
  const a = await createCompany();
  A = {
    companyId: a.companyId,
    ceo: a.ceo.token,
    requester: (await addMember(a.companyId, 'warehouse')).token,
    kho: (await addMember(a.companyId, 'warehouse')).token,
    sale: (await addMember(a.companyId, 'sale')).token,
    supplierId: '',
    v1: (await createVariant(a.companyId)).variantId,
  };
  A.supplierId = (await createSupplier(A.ceo)).id;
});

const tasks = async (token: string) => {
  const res = await request(testApp()).get('/api/v1/tasks').set('Authorization', `Bearer ${token}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  const body = TaskList.parse(res.body);
  expect(body.failedSources).toEqual([]);
  return body.items;
};
const find = async (token: string, id: string) => (await tasks(token)).find((t) => t.id === id);
const line = () => [{ variantId: A.v1, quantity: 5, unitCost: 100000 }];

describe('purchase_request.approve', () => {
  it('đề nghị chờ duyệt: CEO có việc, hạn = lúc gửi duyệt + 24 giờ; Sale không có quyền duyệt thì không thấy', async () => {
    const draft = await createRequest(A.requester, A.supplierId, line());
    const before = Date.now();
    await runActions([[A.requester, 'submit']], draft.id, draft.version);
    const task = await find(A.ceo, `purchase_request.approve:${draft.id}`);
    expect(task).toMatchObject({ group: 'Nhập hàng', title: draft.number, severity: 'info', ref: { type: 'purchase_request', id: draft.id } });
    const due = Date.parse(task!.dueAt!) - 24 * 3_600_000;
    expect(due).toBeGreaterThanOrEqual(before - 1000);
    expect(due).toBeLessThanOrEqual(Date.now());
    expect(await find(A.sale, `purchase_request.approve:${draft.id}`)).toBeUndefined();
  });
});

describe('purchase_request.overdue và goods_receipt.counting', () => {
  it('đã đặt, quá ngày giao dự kiến, chưa có phiếu nhận: quá hạn; lập phiếu nhận thì hết việc quá hạn, có việc đang kiểm', async () => {
    const req = await orderedRequest(A, A.supplierId, line());
    const overdue = await find(A.ceo, `purchase_request.overdue:${req.id}`);
    // Ngày giao dự kiến 20/11/2026 (helper): quá hạn từ 00:00 21/11 giờ Việt Nam.
    expect(overdue).toMatchObject({ severity: 'overdue', dueAt: '2026-11-20T17:00:00.000Z' });
    const receipt = await createReceipt(A.kho, req.id);
    expect(await find(A.ceo, `purchase_request.overdue:${req.id}`)).toBeUndefined();
    expect(await find(A.kho, `goods_receipt.counting:${receipt.id}`)).toMatchObject({ title: receipt.number, severity: 'info' });
  });

  it('ngày giao dự kiến là hôm nay hoặc sau: chưa có việc', async () => {
    const draft = await createRequest(A.requester, A.supplierId, line());
    const req = await runActions(
      [[A.requester, 'submit'], [A.ceo, 'approve'], [A.requester, 'order', { expectedDeliveryDate: '2099-01-01' }]],
      draft.id,
      draft.version,
    );
    expect(await find(A.ceo, `purchase_request.overdue:${req.id}`)).toBeUndefined();
  });
});

describe('goods_receipt.short', () => {
  it('phiếu nhận giao thiếu chưa chốt: có việc, hạn = lúc ghi sổ + 7 ngày; Kho không có quyền xử lý đề nghị thì không thấy', async () => {
    const req = await orderedRequest(A, A.supplierId, line());
    const draft = await createReceipt(A.kho, req.id);
    const saved = await pur(A.kho).put(`/goods-receipts/${draft.id}`, countBody(draft, [{ announced: 5, accepted: 3, reason: 'Thiếu 2' }]));
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const posted = await pur(A.kho).post(`/goods-receipts/${draft.id}/post_short`, { version: saved.body.version });
    expect(posted.body.status, JSON.stringify(posted.body)).toBe('short');
    const task = await find(A.ceo, `goods_receipt.short:${draft.id}`);
    expect(Date.parse(task!.dueAt!) - Date.parse(posted.body.postedAt)).toBe(7 * 24 * 3_600_000);
    expect(await find(A.sale, `goods_receipt.short:${draft.id}`)).toBeUndefined();
  });
});

describe('supplier_return.sent', () => {
  it('phiếu trả NCC đã gửi: có việc, hạn = lúc gửi + 14 ngày', async () => {
    const { returnId } = await postedReceipt(A, A.supplierId, A.v1, { accepted: 1, defectKept: 1 });
    // Đi tắt tới `sent` bằng SQL: vòng đời phiếu trả đã có test riêng, ở đây chỉ kiểm câu đọc của nguồn nhắc.
    await testPool().query("update product.supplier_returns set status = 'sent', sent_at = '2026-01-01T00:00:00Z' where id = $1", [returnId]);
    expect(await find(A.ceo, `supplier_return.sent:${returnId}`)).toMatchObject({ dueAt: '2026-01-15T00:00:00.000Z', severity: 'overdue' });
  });
});
