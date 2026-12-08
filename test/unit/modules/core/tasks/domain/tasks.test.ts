import { describe, expect, it } from 'vitest';
import { permittedSources, sortTasks, sourceConcurrency, toTaskItem } from '#src/modules/core/tasks/domain/tasks.ts';
import type { TaskSource } from '#src/shared/tasks.ts';

const h = (n: number) => new Date(Date.UTC(2026, 11, 8, n));
const source = (kind: string, permission = 'a.b.c'): TaskSource => ({
  kind,
  group: 'Nhập hàng',
  permission,
  refType: 'purchase_request',
  collect: async () => [],
});

describe('toTaskItem', () => {
  it('id là <kind>:<ref.id>, hạn ra ISO, mức gấp tính theo mốc và hạn', () => {
    const item = toTaskItem(
      source('purchase_request.approve'),
      { refId: 'r1', title: 'ĐN-000001', detail: 'Chờ duyệt', anchor: h(0), dueAt: h(24) },
      h(20),
    );
    expect(item).toEqual({
      id: 'purchase_request.approve:r1',
      kind: 'purchase_request.approve',
      group: 'Nhập hàng',
      title: 'ĐN-000001',
      detail: 'Chờ duyệt',
      dueAt: h(24).toISOString(),
      severity: 'due_soon',
      ref: { type: 'purchase_request', id: 'r1' },
    });
  });

  it('nguồn tự đặt mức gấp thì giữ nguyên (shop.reauth không dùng luật 25%)', () => {
    const item = toTaskItem(source('shop.reauth'), { refId: 's1', title: 't', detail: 'd', anchor: null, dueAt: h(48), severity: 'due_soon' }, h(0));
    expect(item.severity).toBe('due_soon');
  });

  it('không có hạn thì dueAt null, info', () => {
    const item = toTaskItem(source('order.cancel_requested'), { refId: 'o1', title: 't', detail: 'd', anchor: null, dueAt: null }, h(0));
    expect(item).toMatchObject({ dueAt: null, severity: 'info' });
  });
});

describe('sortTasks', () => {
  it('overdue → due_soon → info, rồi dueAt tăng dần, null xếp cuối', () => {
    const mk = (id: string, severity: 'overdue' | 'due_soon' | 'info', dueAt: string | null) =>
      ({ id, kind: 'k', group: 'g', title: '', detail: '', dueAt, severity, ref: { type: 'order', id } }) as const;
    const sorted = sortTasks([
      mk('i-null', 'info', null),
      mk('i-2', 'info', h(2).toISOString()),
      mk('d-5', 'due_soon', h(5).toISOString()),
      mk('o-3', 'overdue', h(3).toISOString()),
      mk('o-1', 'overdue', h(1).toISOString()),
      mk('i-1', 'info', h(1).toISOString()),
    ]);
    expect(sorted.map((t) => t.id)).toEqual(['o-1', 'o-3', 'd-5', 'i-1', 'i-2', 'i-null']);
  });
});

describe('permittedSources', () => {
  it('chỉ giữ nguồn có quyền nằm trong quyền có hiệu lực', () => {
    const sources = [source('a', 'purchasing.request.approve'), source('b', 'channel.shop.connect')];
    expect(permittedSources(sources, new Set(['channel.shop.connect'])).map((s) => s.kind)).toEqual(['b']);
  });
});

describe('sourceConcurrency: số nguồn chạy cùng lúc theo DB_POOL_MAX', () => {
  it('pool nhỏ hơn 4 thì chạy lần lượt, không giữ quá nhiều kết nối', () => {
    expect([1, 2, 3].map(sourceConcurrency)).toEqual([1, 1, 1]);
  });

  it('pool từ 4: ít nhất 2, một phần ba pool, tối đa 4 (api staging pool 7 → 2)', () => {
    expect([4, 6, 7, 9, 10, 12, 19, 40].map(sourceConcurrency)).toEqual([2, 2, 2, 3, 3, 4, 4, 4]);
  });
});
