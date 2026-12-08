import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';

// Nguồn nhắc phiếu kho qua GET /api/v1/tasks (Documents/21 §14.2, commerio-backend#209).

const app = testApp();
type Item = { kind: string; ref: { type: string; id: string }; severity: string; dueAt: string | null; detail: string };
const tasks = async (token: string, kind: string) => {
  const res = await request(app).get('/api/v1/tasks').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.items as Item[]).filter((i) => i.kind === kind);
};

async function doc(companyId: string, kind: string, status: string, extra: { area?: string; rejectDecision?: string } = {}) {
  const { rows } = await testPool().query<{ id: string }>(
    `insert into product.stock_documents (company_id, number, kind, status, area, reject_decision, created_at)
     values ($1, $2, $3, $4, $5, $6, '2026-01-01T00:00:00Z') returning id`,
    [companyId, `PK-${randomUUID().slice(0, 8)}`, kind, status, extra.area ?? 'on_hand', extra.rejectDecision ?? null],
  );
  return rows[0]!.id;
}

const transition = (companyId: string, id: string, from: string, to: string, at: string) =>
  testPool().query(
    `insert into core.state_transitions (company_id, entity_type, entity_id, from_state, to_state, action, source, at)
     values ($1, 'stock_documents', $2, $3, $4, 'submit', 'user', $5)`,
    [companyId, id, from, to, at],
  );

describe('nguồn nhắc phiếu kho', () => {
  it('stock_document.approve: mốc là lần gửi duyệt gần nhất, bỏ dòng đứng yên; phiếu kiểm hàng hoàn không tính', async () => {
    const c = await createCompany();
    const pending = await doc(c.companyId, 'write_off', 'pending');
    await transition(c.companyId, pending, 'draft', 'pending', '2026-01-03T00:00:00Z');
    await transition(c.companyId, pending, 'pending', 'pending', '2026-01-05T00:00:00Z');
    const inspection = await doc(c.companyId, 'return_inspection', 'pending');
    await transition(c.companyId, inspection, 'draft', 'pending', '2026-01-03T00:00:00Z');

    expect(await tasks(c.ceo.token, 'stock_document.approve')).toEqual([
      expect.objectContaining({ ref: { type: 'stock_document', id: pending }, severity: 'overdue', dueAt: '2026-01-04T00:00:00.000Z' }),
    ]);
  });

  it('stock_document.inspection: kiểm hàng hoàn chưa xong và xuất huỷ chờ xử lý bị từ chối chưa chọn cách xử lý', async () => {
    const c = await createCompany();
    const inspection = await doc(c.companyId, 'return_inspection', 'draft');
    const rejected = await doc(c.companyId, 'write_off', 'rejected', { area: 'quarantine' });
    await doc(c.companyId, 'write_off', 'rejected', { area: 'quarantine', rejectDecision: 'restock' });
    await doc(c.companyId, 'write_off', 'rejected');

    const items = await tasks(c.ceo.token, 'stock_document.inspection');
    expect(items.map((i) => i.ref.id).sort()).toEqual([inspection, rejected].sort());
    expect(items.find((i) => i.ref.id === rejected)?.detail).toBe('Xuất huỷ bị từ chối, chọn cách xử lý hàng');
  });

  it('Sale không có quyền phiếu kho thì không thấy', async () => {
    const c = await createCompany();
    await doc(c.companyId, 'return_inspection', 'draft');
    const sale = await addMember(c.companyId, 'sale');
    expect(await tasks(sale.token, 'stock_document.inspection')).toEqual([]);
  });
});
