import { describe, expect, it } from 'vitest';
import { DAY_MS, severityOf, withinRow } from '#src/shared/tasks.ts';

const h = (n: number) => new Date(Date.UTC(2026, 11, 8, n));

describe('severityOf (Documents/21 §14.2)', () => {
  it('không có hạn thì là info', () => {
    expect(severityOf(h(0), null, h(5))).toBe('info');
  });

  it('đã tới hạn thì overdue', () => {
    expect(severityOf(h(0), h(24), h(24))).toBe('overdue');
    expect(severityOf(h(0), h(24), h(30))).toBe('overdue');
  });

  it('còn ≤ 25% thời hạn thì due_soon, đúng 25% vẫn tính', () => {
    expect(severityOf(h(0), h(24), h(18))).toBe('due_soon');
    expect(severityOf(h(0), h(24), h(20))).toBe('due_soon');
  });

  it('còn hơn 25% thời hạn thì info', () => {
    expect(severityOf(h(0), h(24), h(17))).toBe('info');
  });

  it('thời hạn 0 (mốc là hạn): chưa tới mốc là info, qua mốc là overdue, không có due_soon', () => {
    expect(severityOf(h(10), h(10), h(9))).toBe('info');
    expect(severityOf(h(10), h(10), h(10))).toBe('overdue');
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
