import { withCompany } from '../../../../shared/db/client.ts';
import { logger } from '../../../../shared/logger.ts';
import type { TaskSource } from '../../../../shared/tasks.ts';
import { permittedSources, sortTasks, type TaskItem, toTaskItem } from '../domain/tasks.ts';

/**
 * Việc của công ty theo quyền có hiệu lực. Mỗi nguồn chạy trong giao dịch riêng: một câu lỗi làm hỏng cả giao dịch
 * PostgreSQL, nên chung giao dịch thì nguồn sau cũng lỗi theo. Nguồn lỗi ghi log, đưa `kind` vào `failedSources`.
 */
export async function listTasks(
  sources: readonly TaskSource[],
  companyId: string,
  permissions: ReadonlySet<string>,
  now: Date,
): Promise<{ items: TaskItem[]; failedSources: string[] }> {
  const items: TaskItem[] = [];
  const failedSources: string[] = [];
  for (const source of permittedSources(sources, permissions)) {
    try {
      const rows = await withCompany(companyId, () => source.collect(now));
      items.push(...rows.map((row) => toTaskItem(source, row, now)));
    } catch (err) {
      logger.error({ err, kind: source.kind, companyId }, 'Nguồn nhắc việc lỗi');
      failedSources.push(source.kind);
    }
  }
  return { items: sortTasks(items), failedSources };
}
