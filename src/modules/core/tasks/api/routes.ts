import { Router } from 'express';
import { getAuth } from '../../../../shared/auth/authenticate.ts';
import { getAccess } from '../../../../shared/auth/authorize.ts';
import { effectivePermissions } from '../../../../shared/auth/company-access.ts';
import type { ModuleContext } from '../../../../shared/module.ts';
import type { TaskSource } from '../../../../shared/tasks.ts';
import { listTasks } from '../service/tasks.ts';

/** `taskSources`: nguồn nhắc của mọi module, `app.ts` gom từ `ModuleDefinition.tasks` (core không import module khác). */
export type TasksContext = ModuleContext & { taskSources?: readonly TaskSource[] };

/** Route của module `tasks`, gắn tại /api/v1/tasks (Documents/21 §14.2). Mọi thành viên gọi được, mỗi loại việc lọc theo quyền. */
export function tasksRouter(ctx: TasksContext): Router {
  const router = Router();
  router.get('/', ctx.member, async (_req, res) => {
    const permissions = effectivePermissions(getAccess(res));
    res.json(await listTasks(ctx.taskSources ?? [], getAuth(res).companyId!, permissions, new Date()));
  });
  return router;
}
