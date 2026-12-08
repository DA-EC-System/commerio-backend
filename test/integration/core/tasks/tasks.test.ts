import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '#src/app.ts';
import { TaskList } from '#src/modules/core/tasks/api/schemas.ts';
import { taskSourceConcurrency } from '#src/modules/core/tasks/service/tasks.ts';
import { env } from '#src/shared/config/env.ts';
import { currentCompanyId } from '#src/shared/db/client.ts';
import type { TaskSource } from '#src/shared/tasks.ts';
import { createModuleContext } from '#src/wiring.ts';
import { addMember, createCompany, createCustomRole } from '../../helpers/company.ts';
import { login } from '../../helpers/http.ts';
import { setModuleEnabled } from '../../helpers/state.ts';

// GET /api/v1/tasks: khung gom nguồn nhắc (Documents/21 §14.2, commerio-backend#209). Nguồn giả, không đọc bảng module.

const source = (kind: string, permission: string, collect: TaskSource['collect']): TaskSource => ({
  kind,
  group: 'Nhập hàng',
  permission,
  refType: 'purchase_request',
  collect,
});

/** Trả một việc mang mã công ty mà nguồn thấy trong `withCompany`: kiểm nguồn chạy đúng công ty của người gọi. */
const companyEcho = source('test.company', 'purchasing.request.approve', async (now) => [
  { refId: currentCompanyId()!, title: 'Đề nghị', detail: 'Chờ duyệt', anchor: new Date(now.getTime() - 3_600_000), dueAt: new Date(now.getTime() - 1) },
]);
const noDue = source('test.no_due', 'channel.shop.connect', async () => [
  { refId: 'x', title: 'Gian hàng', detail: 'd', anchor: null, dueAt: null },
]);
const broken = source('test.broken', 'channel.shop.connect', async () => {
  throw new Error('câu SQL hỏng');
});

const ctx = { ...createModuleContext(), taskSources: [noDue, broken, companyEcho] };
const app = createApp(ctx);
const get = (token?: string) => {
  const req = request(app).get('/api/v1/tasks');
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};

describe('GET /tasks', () => {
  it('thiếu token: 401', async () => {
    expect((await get()).status).toBe(401);
  });

  it('token chưa chọn công ty: 403 company_not_selected', async () => {
    const { ceo } = await createCompany();
    const { token } = await login(ceo.email);
    const res = await get(token);
    expect(res.status).toBe(403);
    expect(res.body.type).toBe('/problems/company_not_selected');
  });

  it('CEO: việc của mọi nguồn có quyền, đúng công ty, xếp quá hạn trước; nguồn lỗi vào failedSources, vẫn 200', async () => {
    const { companyId, ceo } = await createCompany();
    const res = await get(ceo.token);
    expect(res.status).toBe(200);
    const body = TaskList.parse(res.body);
    expect(body.items.map((t) => t.id)).toEqual([`test.company:${companyId}`, 'test.no_due:x']);
    expect(body.items[0]).toMatchObject({ severity: 'overdue', ref: { type: 'purchase_request', id: companyId } });
    expect(body.items[1]).toMatchObject({ severity: 'info', dueAt: null });
    expect(body.failedSources).toEqual(['test.broken']);
  });

  it('nhân viên chỉ thấy loại việc mình có quyền; nguồn không có quyền không chạy', async () => {
    const { companyId } = await createCompany();
    const member = await addMember(companyId, await createCustomRole(companyId, ['purchasing.request.approve']));
    const body = TaskList.parse((await get(member.token)).body);
    expect(body.items.map((t) => t.kind)).toEqual(['test.company']);
    expect(body.failedSources).toEqual([]);
  });

  it('phân hệ purchasing tắt: quyền của nó không tính, việc nhập hàng biến mất', async () => {
    const { companyId, ceo } = await createCompany();
    await setModuleEnabled(companyId, 'purchasing', false);
    const body = TaskList.parse((await get(ceo.token)).body);
    expect(body.items.map((t) => t.kind)).toEqual(['test.no_due']);
  });
});

// Mỗi nguồn một giao dịch riêng (BEGIN, đặt RLS, câu, COMMIT ≈ 170 ms trên staging): chạy lần lượt 15 nguồn ≈ 2,7 giây.
// Chạy song song có trần (`taskSourceConcurrency`), giữ cô lập nguồn lỗi và thứ tự như chạy lần lượt.
describe('GET /tasks: chạy các nguồn song song có trần', () => {
  it('nguồn chờ nguồn sau bắt đầu thì vẫn xong (không chạy lần lượt); failedSources theo thứ tự nguồn', async () => {
    let started!: () => void;
    const secondStarted = new Promise<void>((r) => (started = r));
    const waitsForSecond = source('test.waits', 'channel.shop.connect', async () => {
      // Chạy lần lượt thì nguồn sau chưa bắt đầu: hết 2 giây, nguồn này lỗi
      await Promise.race([secondStarted, new Promise((_, no) => setTimeout(() => no(new Error('chạy lần lượt')), 2_000))]);
      return [{ refId: 'a', title: 'A', detail: 'd', anchor: null, dueAt: null }];
    });
    const second = source('test.second', 'channel.shop.connect', async () => {
      started();
      return [{ refId: 'b', title: 'B', detail: 'd', anchor: null, dueAt: null }];
    });
    const brokenA = source('test.broken_a', 'channel.shop.connect', async () => {
      throw new Error('hỏng a');
    });
    const brokenB = source('test.broken_b', 'channel.shop.connect', async () => {
      throw new Error('hỏng b');
    });
    const parallelCtx = { ...createModuleContext(), taskSources: [brokenB, waitsForSecond, second, brokenA] };
    const parallelApp = createApp(parallelCtx);
    const { ceo } = await createCompany();
    const res = await request(parallelApp).get('/api/v1/tasks').set('Authorization', `Bearer ${ceo.token}`);
    const body = TaskList.parse(res.body);
    expect(body.items.map((t) => t.id)).toEqual(['test.waits:a', 'test.second:b']);
    expect(body.failedSources).toEqual(['test.broken_b', 'test.broken_a']);
  });

  it('số nguồn chạy cùng lúc đúng trần (một phần tư pool, tối đa 4)', async () => {
    const cap = taskSourceConcurrency();
    expect(cap).toBe(Math.max(1, Math.min(4, Math.floor(env.DB_POOL_MAX / 4))));
    let running = 0;
    let peak = 0;
    const slow = (i: number) =>
      source(`test.slow_${i}`, 'channel.shop.connect', async () => {
        peak = Math.max(peak, ++running);
        await new Promise((r) => setTimeout(r, 50));
        running--;
        return [];
      });
    const sources = Array.from({ length: cap * 2 + 1 }, (_, i) => slow(i));
    const cappedCtx = { ...createModuleContext(), taskSources: sources };
    const cappedApp = createApp(cappedCtx);
    const { ceo } = await createCompany();
    const res = await request(cappedApp).get('/api/v1/tasks').set('Authorization', `Bearer ${ceo.token}`);
    expect(res.status).toBe(200);
    expect(TaskList.parse(res.body).failedSources).toEqual([]);
    expect(peak).toBe(cap);
  });
});
