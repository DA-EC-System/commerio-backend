// API công khai của module `tasks`: việc cần làm theo hạn, gom từ nguồn nhắc của các module (Documents/21 §14.2).
// Module khác chỉ được import từ file này. Không có bảng.
import type { ModuleDefinition } from '../../../shared/module.ts';
import { registerTasksOpenApi } from './api/openapi.ts';
import { tasksRouter } from './api/routes.ts';

export const tasksModule: ModuleDefinition = { name: 'tasks', router: tasksRouter, openapi: registerTasksOpenApi };
