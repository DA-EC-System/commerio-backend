import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { addMember, createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';

// Nguồn nhắc `shop.reauth` qua GET /api/v1/tasks (Documents/21 §14.2, commerio-backend#209).

const app = testApp();
const tasks = async (token: string) => {
  const res = await request(app).get('/api/v1/tasks').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.items as { kind: string; ref: { id: string }; severity: string; dueAt: string | null }[]).filter(
    (i) => i.kind === 'shop.reauth',
  );
};

async function shop(companyId: string, status: string, authExpiresAt: Date | null = null): Promise<string> {
  const { rows } = await testPool().query<{ id: string }>(
    `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, auth_expires_at, order_cutoff_at)
     values ($1, 'lazada', $2, $3, $4, $5, now()) returning id`,
    [companyId, randomUUID(), `Shop ${status}`, status, authExpiresAt],
  );
  return rows[0]!.id;
}

describe('shop.reauth', () => {
  it('CEO thấy gian hàng mất uỷ quyền (quá hạn, hạn là lúc chuyển) và gian hàng sắp hết hạn; Kho không có quyền kết nối thì không thấy', async () => {
    const c = await createCompany();
    const lost = await shop(c.companyId, 'needs_reauth');
    await testPool().query(
      `insert into core.state_transitions (company_id, entity_type, entity_id, from_state, to_state, action, source, at)
       values ($1, 'shops', $2, 'active', 'needs_reauth', 'lose_auth', 'system', '2026-12-01T00:00:00Z')`,
      [c.companyId, lost],
    );
    const soon = new Date(Date.now() + 24 * 3600_000);
    const expiring = await shop(c.companyId, 'active', soon);
    await shop(c.companyId, 'active', new Date(Date.now() + 10 * 24 * 3600_000));
    await shop(c.companyId, 'disconnected', soon);

    expect(await tasks(c.ceo.token)).toEqual([
      expect.objectContaining({ ref: { type: 'shop', id: lost }, severity: 'overdue', dueAt: '2026-12-01T00:00:00.000Z' }),
      expect.objectContaining({ ref: { type: 'shop', id: expiring }, severity: 'due_soon', dueAt: soon.toISOString() }),
    ]);

    const kho = await addMember(c.companyId, 'warehouse');
    expect(await tasks(kho.token)).toEqual([]);
  });
});
