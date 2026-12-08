import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createVariant } from '../../helpers/catalog.ts';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { createOrder } from '../../helpers/sales.ts';

// Nguồn nhắc của đơn và yêu cầu trả qua GET /api/v1/tasks (Documents/21 §14.2, commerio-backend#209).

const app = testApp();
type Item = { kind: string; ref: { type: string; id: string }; severity: string; dueAt: string | null };
const tasks = async (token: string, kind: string) => {
  const res = await request(app).get('/api/v1/tasks').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.items as Item[]).filter((i) => i.kind === kind);
};

async function order(companyId: string) {
  const { variantId } = await createVariant(companyId);
  return createOrder(companyId, { source: 'marketplace', lines: [{ variantId, quantity: 1, unitPrice: 100000 }] });
}

describe('nguồn nhắc đơn, yêu cầu trả', () => {
  it('order.unmapped_sku: đơn còn mở có dòng chưa liên kết SKU, không hạn; đơn đã huỷ và dòng "không quản tồn" không tính', async () => {
    const c = await createCompany();
    const [open, untracked, cancelled] = [await order(c.companyId), await order(c.companyId), await order(c.companyId)];
    const db = testPool();
    await db.query(`update "order".order_lines set variant_id = null, sku = null, external_sku = 'SAN-SKU' where order_id = any($1)`, [[open.orderId, cancelled.orderId]]);
    await db.query(`update "order".order_lines set variant_id = null, sku = null, external_sku = 'SAN-SKU', stock_untracked = true where order_id = $1`, [untracked.orderId]);
    await db.query(`update "order".orders set status = 'cancelled' where id = $1`, [cancelled.orderId]);

    expect(await tasks(c.ceo.token, 'order.unmapped_sku')).toEqual([
      expect.objectContaining({ ref: { type: 'order', id: open.orderId }, severity: 'info', dueAt: null }),
    ]);
  });

  it('order.cancel_requested: đơn có cờ khách xin huỷ; Kho không có quyền huỷ đơn thì không thấy', async () => {
    const c = await createCompany();
    const o = await order(c.companyId);
    await order(c.companyId);
    await testPool().query(`update "order".orders set status = 'processing', cancel_requested = true where id = $1`, [o.orderId]);

    expect(await tasks(c.ceo.token, 'order.cancel_requested')).toEqual([
      expect.objectContaining({ ref: { type: 'order', id: o.orderId }, severity: 'info', dueAt: null }),
    ]);
    const kho = await addMember(c.companyId, 'warehouse');
    expect(await tasks(kho.token, 'order.cancel_requested')).toEqual([]);
  });

  it('return.requested: yêu cầu trả `requested`, hạn 2 ngày từ lúc tạo; yêu cầu đã nhận xử lý thì không còn', async () => {
    const c = await createCompany();
    const o = await order(c.companyId);
    const insert = (status: string) =>
      testPool().query<{ id: string }>(
        `insert into "order".return_requests (company_id, code, order_id, source, status, reason, created_at)
         values ($1, $2, $3, 'manual', $4, 'Hàng lỗi', '2026-01-01T00:00:00Z') returning id`,
        [c.companyId, `YCT-${randomUUID().slice(0, 8)}`, o.orderId, status],
      );
    const requested = (await insert('requested')).rows[0]!.id;
    await insert('awaiting_return');

    expect(await tasks(c.ceo.token, 'return.requested')).toEqual([
      expect.objectContaining({ ref: { type: 'return_request', id: requested }, severity: 'overdue', dueAt: '2026-01-03T00:00:00.000Z' }),
    ]);
  });
});
