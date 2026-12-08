import { describe, expect, it } from 'vitest';
import { severityOf } from '#src/shared/tasks.ts';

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
