import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import type { RequestHandler, Router } from 'express';
import type { Authorize } from './auth/authorize.ts';
import type { TaskSource } from './tasks.ts';

/**
 * Thứ một module nhận lúc dựng app, do `src/wiring.ts` dựng: hàm cần từ module khác mà không được import.
 * Module cần thêm trường (vd hàm của module lớp trên) thì khai kiểu tham số `ModuleContext & { … }` trong module mình.
 */
export interface ModuleContext {
  /** `ctx.authorize('catalog.product.manage')`: kiểm đăng nhập, công ty, quyền (src/shared/auth/authorize.ts). */
  readonly authorize: Authorize;
  /** Thành viên còn làm việc được trong công ty, không đòi mã quyền (`createMember`, src/shared/auth/authorize.ts). */
  readonly member: RequestHandler;
}

/** Mô tả một module cho app.ts: tên (trùng tên schema PostgreSQL nếu module có bảng) và router HTTP nếu có. */
export interface ModuleDefinition {
  readonly name: string;
  /** Gắn tại /api/v1/<name>. */
  readonly router?: (ctx: ModuleContext) => Router;
  /** Khai đường dẫn cho Swagger, viết tương đối với /api/v1/<name>, cùng schema Zod mà router dùng để kiểm. */
  readonly openapi?: (registry: OpenAPIRegistry) => void;
  /** Việc nền chạy trong tiến trình worker (relay outbox, consumer, tra cứu định kỳ); trả hàm dừng. */
  readonly startBackground?: (ctx: ModuleContext) => Promise<() => Promise<void>>;
  /** Nguồn nhắc việc của module (Documents/21 §14.2); `app.ts` gom lại cho `GET /api/v1/tasks`. */
  readonly tasks?: readonly TaskSource[];
}

/**
 * Bọc module để router và việc nền nhận `ctx` đã thêm hàm của module con khác cùng module lớn.
 * Dùng trong index.ts của module lớn khi hai module con import thẳng nhau sẽ thành vòng.
 */
export function withContext(module: ModuleDefinition, extend: (ctx: ModuleContext) => ModuleContext): ModuleDefinition {
  const { router, startBackground } = module;
  return {
    ...module,
    ...(router && { router: (ctx: ModuleContext) => router(extend(ctx)) }),
    ...(startBackground && { startBackground: (ctx: ModuleContext) => startBackground(extend(ctx)) }),
  };
}
