// Luật hạn của nguồn nhắc nhập hàng (Documents/21 §14.2, Documents/25 §8.5). Thuần, không I/O.
import { DAY_MS } from '../../../../shared/tasks.ts';

/** Ngày giao dự kiến (cột `date`, không giờ) đã qua: từ 00:00 ngày hôm sau, giờ Việt Nam (UTC+7). */
export function deliveryOverdueAt(day: string): Date {
  return new Date(new Date(`${day}T00:00:00+07:00`).getTime() + DAY_MS);
}

