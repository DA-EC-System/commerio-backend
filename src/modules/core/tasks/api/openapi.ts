import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { problemResponse } from '../../../../shared/http/openapi.ts';
import { TaskList } from './schemas.ts';

/** Đường dẫn Swagger của module `tasks`, viết tương đối với /api/v1/tasks. */
export function registerTasksOpenApi(registry: OpenAPIRegistry): void {
  registry.registerPath({
    method: 'get',
    path: '/',
    summary: 'Việc cần làm theo hạn của công ty đang chọn (Documents/21 §14.2)',
    description:
      'Mọi thành viên gọi được; mỗi loại việc lọc theo quyền có hiệu lực (quyền của phân hệ đang tắt không tính). Xếp `overdue` → `due_soon` → `info`, rồi `dueAt` tăng dần, `null` cuối. Không lưu việc: mỗi lần gọi tính lại. Nguồn đọc lỗi không làm hỏng cả danh sách: `kind` của nó nằm ở `failedSources`, vẫn 200.',
    security: [{ bearerAuth: [] }],
    responses: {
      200: { description: 'Danh sách việc', content: { 'application/json': { schema: TaskList } } },
      401: problemResponse('`unauthorized`'),
      403: problemResponse('`company_not_selected`, `company_locked`, `account_locked`'),
    },
  });
}
