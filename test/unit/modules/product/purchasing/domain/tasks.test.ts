import { describe, expect, it } from 'vitest';
import { deliveryOverdueAt, withinRow } from '#src/modules/product/purchasing/domain/tasks.ts';
import { DAY_MS, severityOf } from '#src/shared/tasks.ts';

describe('deliveryOverdueAt (purchase_request.overdue, Documents/21 §14.2)', () => {
  it('quá hạn từ 00:00 ngày hôm sau, giờ Việt Nam', () => {
    expect(deliveryOverdueAt('2026-12-08').toISOString()).toBe('2026-12-08T17:00:00.000Z');
  });

  it('cuối tháng, cuối năm vẫn sang đúng ngày hôm sau', () => {
    expect(deliveryOverdueAt('2026-12-31').toISOString()).toBe('2026-12-31T17:00:00.000Z');
  });

  it('thời hạn 0: mốc là hạn, tới mốc là quá hạn ngay', () => {
    const at = deliveryOverdueAt('2026-12-08');
    expect(severityOf(at, at, new Date('2026-12-08T16:59:59Z'))).toBe('info');
    expect(severityOf(at, at, new Date('2026-12-08T17:00:00Z'))).toBe('overdue');
  });
});

describe('withinRow', () => {
  it('hạn = mốc + thời hạn; quá 75% thời hạn thì sắp hết hạn', () => {
    const anchor = new Date('2026-12-08T00:00:00Z');
    const row = withinRow('r1', 'ĐN-000001', 'Chờ duyệt', anchor, DAY_MS);
    expect(row).toEqual({ refId: 'r1', title: 'ĐN-000001', detail: 'Chờ duyệt', anchor, dueAt: new Date('2026-12-09T00:00:00Z') });
    expect(severityOf(row.anchor, row.dueAt, new Date('2026-12-08T18:00:00Z'))).toBe('due_soon');
  });
});
