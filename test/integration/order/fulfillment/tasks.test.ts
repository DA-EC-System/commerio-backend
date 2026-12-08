import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createVariant } from '../../helpers/catalog.ts';
import { createCompany } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { seedPackage } from './helpers.ts';

// Nguồn nhắc giao vận qua GET /api/v1/tasks (Documents/21 §14.2, commerio-backend#209).

const app = testApp();
type Item = { kind: string; ref: { type: string; id: string }; severity: string; dueAt: string | null; detail: string };
const tasks = async (token: string, kind: string) => {
  const res = await request(app).get('/api/v1/tasks').set('Authorization', `Bearer ${token}`);
  expect(res.status).toBe(200);
  return (res.body.items as Item[]).filter((i) => i.kind === kind);
};

describe('nguồn nhắc giao vận', () => {
  it('package.ship_by: kiện chưa bàn giao có hạn của sàn; kiện chờ mở để huỷ và kiện đã bàn giao không tính', async () => {
    const c = await createCompany();
    const { variantId } = await createVariant(c.companyId);
    const shipBy = new Date('2026-01-02T00:00:00Z');
    const lines = [{ variantId, quantity: 1 }];
    const due = await seedPackage(c.companyId, { status: 'packed', lines, shipBy });
    await seedPackage(c.companyId, { status: 'packed', lines, shipBy, needsOpen: true, openPurpose: 'cancel' });
    await seedPackage(c.companyId, { status: 'in_transit', lines, shipBy });

    expect(await tasks(c.ceo.token, 'package.ship_by')).toEqual([
      expect.objectContaining({ ref: { type: 'package', id: due.packageId }, severity: 'overdue', dueAt: shipBy.toISOString() }),
    ]);
  });

  it('package.lost_reported: kiện báo thất lạc chưa xác nhận, hạn 24 giờ từ lúc báo', async () => {
    const c = await createCompany();
    const { variantId } = await createVariant(c.companyId);
    const p = await seedPackage(c.companyId, { status: 'in_transit', lines: [{ variantId, quantity: 1 }] });
    await testPool().query(
      `update "order".packages set lost_reported_by = $2, lost_reported_at = '2026-01-01T00:00:00Z', lost_claim_code = 'KN-1' where id = $1`,
      [p.packageId, randomUUID()],
    );

    expect(await tasks(c.ceo.token, 'package.lost_reported')).toEqual([
      expect.objectContaining({ ref: { type: 'package', id: p.packageId }, severity: 'overdue', dueAt: '2026-01-02T00:00:00.000Z' }),
    ]);
  });

  it('package.needs_open: mốc là lần đổi trạng thái gần nhất, câu theo mục đích mở', async () => {
    const c = await createCompany();
    const { variantId } = await createVariant(c.companyId);
    const p = await seedPackage(c.companyId, { status: 'packed', lines: [{ variantId, quantity: 1 }], needsOpen: true, openPurpose: 'edit' });
    await testPool().query(
      `insert into core.state_transitions (company_id, entity_type, entity_id, from_state, to_state, action, source, at)
       values ($1, 'packages', $2, 'packed', 'packed', 'drop_lines', 'marketplace', '2026-01-01T00:00:00Z')`,
      [c.companyId, p.packageId],
    );

    expect(await tasks(c.ceo.token, 'package.needs_open')).toEqual([
      expect.objectContaining({
        ref: { type: 'package', id: p.packageId },
        dueAt: '2026-01-02T00:00:00.000Z',
        detail: 'Kiện cần mở: sàn huỷ bớt món, bỏ món ra',
      }),
    ]);
  });

  it('return.unmatched: kiện hàng trả không khớp đang mở, hạn 24 giờ từ lúc nhận', async () => {
    const c = await createCompany();
    const insert = (status: string) =>
      testPool().query<{ id: string }>(
        `insert into "order".unmatched_return_parcels (company_id, code, scanned_code, status, status_reason, resolved_at, created_at)
         values ($1, $2, 'VD-1', $3, $4, $5, '2026-01-01T00:00:00Z') returning id`,
        [c.companyId, `KTL-${randomUUID().slice(0, 8)}`, status, status === 'open' ? null : 'Bỏ', status === 'open' ? null : new Date()],
      );
    const open = (await insert('open')).rows[0]!.id;
    await insert('dismissed');

    expect(await tasks(c.ceo.token, 'return.unmatched')).toEqual([
      expect.objectContaining({ ref: { type: 'return_parcel', id: open }, severity: 'overdue', dueAt: '2026-01-02T00:00:00.000Z' }),
    ]);
  });
});
