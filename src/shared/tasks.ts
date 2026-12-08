// Nguồn nhắc việc (Documents/21 §14.2, commerio-backend#209): mỗi module khai nguồn của mình trong `ModuleDefinition.tasks`,
// core/tasks gom lại. Không lưu việc: mỗi lần gọi tính lại.

export type TaskSeverity = 'overdue' | 'due_soon' | 'info';

/** Bản ghi mà việc trỏ tới; FE dựng đường dẫn theo `type` (FE `src/types/tasks.ts`). */
export type TaskRefType =
  | 'shop'
  | 'order'
  | 'stock_document'
  | 'goods_receipt'
  | 'purchase_request'
  | 'supplier_return'
  | 'package'
  | 'return_request'
  | 'return_parcel';

/** Một việc nguồn trả về, trước khi core đổi thành `TaskItem`. */
export interface TaskRow {
  refId: string;
  title: string;
  detail: string;
  /** Mốc bắt đầu tính hạn; null khi việc không có hạn. */
  anchor: Date | null;
  dueAt: Date | null;
  /** Nguồn tự đặt mức gấp (vd `shop.reauth`); không có thì tính theo luật 25% của `severityOf`. */
  severity?: TaskSeverity;
}

export interface TaskSource {
  kind: string;
  group: string;
  /** Quyền có hiệu lực cần có để thấy loại việc này. */
  permission: string;
  refType: TaskRefType;
  /** Một câu SQL đọc việc của công ty đang chọn; core gọi trong `withCompany`. */
  collect(now: Date): Promise<TaskRow[]>;
}

export const HOUR_MS = 3_600_000;
export const DAY_MS = 24 * HOUR_MS;

/** `overdue` khi đã tới hạn, `due_soon` khi còn ≤ 25% thời hạn (từ mốc tới hạn), còn lại `info`. */
export function severityOf(anchor: Date | null, dueAt: Date | null, now: Date): TaskSeverity {
  if (!dueAt) return 'info';
  const left = dueAt.getTime() - now.getTime();
  if (left <= 0) return 'overdue';
  if (!anchor) return 'info';
  return left <= (dueAt.getTime() - anchor.getTime()) / 4 ? 'due_soon' : 'info';
}

/** Việc có hạn = mốc + thời hạn; mức theo `severityOf`. */
export function withinRow(refId: string, title: string, detail: string, anchor: Date, withinMs: number): TaskRow {
  return { refId, title, detail, anchor, dueAt: new Date(anchor.getTime() + withinMs) };
}
