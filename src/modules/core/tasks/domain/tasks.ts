// Gom việc của các nguồn thành `TaskItem` và xếp thứ tự (Documents/21 §14.2). Luật thuần, không I/O.
import { severityOf, type TaskRefType, type TaskRow, type TaskSeverity, type TaskSource } from '../../../../shared/tasks.ts';

export interface TaskItem {
  id: string;
  kind: string;
  group: string;
  title: string;
  detail: string;
  dueAt: string | null;
  severity: TaskSeverity;
  ref: { type: TaskRefType; id: string };
}

export function toTaskItem(source: TaskSource, row: TaskRow, now: Date): TaskItem {
  return {
    id: `${source.kind}:${row.refId}`,
    kind: source.kind,
    group: source.group,
    title: row.title,
    detail: row.detail,
    dueAt: row.dueAt?.toISOString() ?? null,
    severity: row.severity ?? severityOf(row.anchor, row.dueAt, now),
    ref: { type: source.refType, id: row.refId },
  };
}

const RANK: Record<TaskSeverity, number> = { overdue: 0, due_soon: 1, info: 2 };

/** `overdue` → `due_soon` → `info`, rồi `dueAt` tăng dần, `null` xếp cuối. */
export function sortTasks(items: readonly TaskItem[]): TaskItem[] {
  return [...items].sort(
    (a, b) =>
      RANK[a.severity] - RANK[b.severity] ||
      (a.dueAt === null ? 1 : 0) - (b.dueAt === null ? 1 : 0) ||
      (a.dueAt ?? '').localeCompare(b.dueAt ?? ''),
  );
}

export function permittedSources(sources: readonly TaskSource[], permissions: ReadonlySet<string>): TaskSource[] {
  return sources.filter((s) => permissions.has(s.permission));
}

/**
 * Số nguồn một request GET /tasks chạy cùng lúc theo `DB_POOL_MAX` của tiến trình api (mỗi nguồn cầm một kết nối).
 * Chuông việc cần làm gọi lại /tasks cho mọi người đang mở app sau mỗi lần ghi, còn chuỗi khoá phiên đã dùng tới nửa
 * pool: một request lấy khoảng một phần ba pool, ít nhất 2 (không thì không lợi gì), tối đa 4; pool dưới 4 thì chạy lần
 * lượt. Api staging pool 7 → 2 nguồn một lúc, 15 nguồn ≈ 1,5 giây (lần lượt ≈ 2,9 giây). #606 lấy một phần tư pool,
 * tính theo pool 19 nhưng 19 là của worker: pool 7 của api ra 1, vẫn chạy lần lượt.
 */
export function sourceConcurrency(poolMax: number): number {
  if (poolMax < 4) return 1;
  return Math.min(4, Math.max(2, Math.floor(poolMax / 3)));
}
