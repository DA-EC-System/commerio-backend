import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '#src/app.ts';
import { TaskList } from '#src/modules/core/tasks/api/schemas.ts';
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
