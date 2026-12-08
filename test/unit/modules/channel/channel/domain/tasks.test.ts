import { describe, expect, it } from 'vitest';
import { shopReauthRow } from '#src/modules/channel/channel/domain/tasks.ts';
import { DAY_MS } from '#src/shared/tasks.ts';

const now = new Date('2026-12-08T00:00:00Z');
const base = { id: 's1', shopName: 'Shop A', displayName: null, authExpiresAt: null, refreshExpiresAt: null };

describe('shopReauthRow (shop.reauth, Documents/21 §14.2)', () => {
  it('needs_reauth: quá hạn ngay, hạn là lúc chuyển sang needs_reauth', () => {
    const lostAt = new Date('2026-12-07T10:00:00Z');
    const row = shopReauthRow({ ...base, status: 'needs_reauth' }, lostAt, now);
    expect(row).toMatchObject({ refId: 's1', title: 'Shop A', anchor: lostAt, dueAt: lostAt, severity: 'overdue' });
  });

  it('active còn dưới 3 ngày tới hạn gần hơn: sắp đến hạn, hạn là hạn gần hơn', () => {
    const refresh = new Date(now.getTime() + DAY_MS);
    const auth = new Date(now.getTime() + 2 * DAY_MS);
    const row = shopReauthRow({ ...base, status: 'active', authExpiresAt: auth, refreshExpiresAt: refresh, displayName: 'Tên gợi nhớ' }, null, now);
    expect(row).toMatchObject({ title: 'Tên gợi nhớ', dueAt: refresh, severity: 'due_soon' });
  });

  it('active còn hơn 3 ngày: không có việc', () => {
    const auth = new Date(now.getTime() + 4 * DAY_MS);
    expect(shopReauthRow({ ...base, status: 'active', authExpiresAt: auth }, null, now)).toBeNull();
  });

  it('active, token dán tay không có hạn: không có việc', () => {
    expect(shopReauthRow({ ...base, status: 'active' }, null, now)).toBeNull();
  });

  it('disconnected: không có việc dù hạn đã gần', () => {
    const auth = new Date(now.getTime() + DAY_MS);
    expect(shopReauthRow({ ...base, status: 'disconnected', authExpiresAt: auth }, null, now)).toBeNull();
  });
});
