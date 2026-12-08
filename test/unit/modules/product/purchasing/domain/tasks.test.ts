import { describe, expect, it } from 'vitest';
import { deliveryOverdueAt } from '#src/modules/product/purchasing/domain/tasks.ts';
import { severityOf } from '#src/shared/tasks.ts';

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
