import { env } from '../../../../shared/config/env.ts';
import { withCompany } from '../../../../shared/db/client.ts';
import { logger } from '../../../../shared/logger.ts';
import type { TaskSource } from '../../../../shared/tasks.ts';
import { permittedSources, sortTasks, type TaskItem, toTaskItem } from '../domain/tasks.ts';

/**
 * Việc của công ty theo quyền có hiệu lực. Mỗi nguồn chạy trong giao dịch riêng: một câu lỗi làm hỏng cả giao dịch
 * PostgreSQL, nên chung giao dịch thì nguồn sau cũng lỗi theo. Nguồn lỗi ghi log, đưa `kind` vào `failedSources`.
 *
 * Các nguồn chạy song song, cùng lúc tối đa `taskSourceConcurrency()`: mỗi giao dịch tốn vài lượt đi về DB (~170 ms trên
 * staging), chạy lần lượt 15 nguồn mất ~2,7 giây. Kết quả gom theo thứ tự nguồn nên `items` (trước khi xếp) và
 * `failedSources` giống hệt khi chạy lần lượt.
 */
export async function listTasks(
  sources: readonly TaskSource[],
  companyId: string,
  permissions: ReadonlySet<string>,
  now: Date,
): Promise<{ items: TaskItem[]; failedSources: string[] }> {
  const permitted = permittedSources(sources, permissions);
  const results = await mapLimited(permitted, taskSourceConcurrency(), async (source) => {
    try {
      const rows = await withCompany(companyId, () => source.collect(now));
      return rows.map((row) => toTaskItem(source, row, now));
    } catch (err) {
      logger.error({ err, kind: source.kind, companyId }, 'Nguồn nhắc việc lỗi');
      return null;
    }
  });
  const items = results.flatMap((r) => r ?? []);
  const failedSources = permitted.filter((_, i) => results[i] === null).map((s) => s.kind);
  return { items: sortTasks(items), failedSources };
}

/**
 * Số nguồn của một request chạy cùng lúc: mỗi nguồn cầm một kết nối. Chuông việc cần làm gọi lại GET /tasks cho mọi người
 * đang mở app sau mỗi lần ghi, vài request cùng lúc không được chiếm gần hết pool, còn chuỗi khoá phiên đã dùng tới nửa
 * pool (`withSessionLock`). Nên một request lấy tối đa một phần tư pool và không quá 4 (staging pool 19: 4 nguồn, 15 nguồn
 * thành 4 đợt ≈ 0,75 giây).
 */
export function taskSourceConcurrency(): number {
  return Math.max(1, Math.min(4, Math.floor(env.DB_POOL_MAX / 4)));
}

/** `fn` cho từng phần tử, cùng lúc không quá `limit`; kết quả đúng thứ tự đầu vào. `fn` tự bắt lỗi của nó. */
async function mapLimited<T, R>(list: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(list.length);
  let next = 0;
  const lane = async () => {
    while (next < list.length) {
      const i = next++;
      out[i] = await fn(list[i]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, lane));
  return out;
}
