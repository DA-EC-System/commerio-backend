import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { activeConfigState } from '#src/modules/finance/finance/service/config-versions.ts';
import { withCompany } from '#src/shared/db/client.ts';
import { addMember, createCompany, createCustomRole } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { testApp } from '../../helpers/http.ts';
import { insertShop } from './shop-helpers.ts';

// `POST /finance/configs/quick` (Documents/21 §21.4, thiết lập ban đầu 09/12/2026). Giờ cố định 10:00 giờ Việt Nam.
const TODAY = '2026-12-09';
beforeAll(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${TODAY}T03:00:00Z`));
});
afterAll(() => {
  vi.useRealTimers();
});

const app = testApp();
const API = '/api/v1/finance';
const fee = (over: Record<string, number> = {}) => ({ fixedPct: 14, transactionPct: 6, servicePct: 0, optionalPct: 0, returnFee: 0, ...over });
const rules = { vatPct: 1, pitPct: 0.5, outputVatPct: 0, milestones: [] };

const as = (token: string) => {
  const auth = `Bearer ${token}`;
  return {
    get: (path: string) => request(app).get(`${API}${path}`).set('Authorization', auth),
    post: (path: string, body: object = {}) => request(app).post(`${API}${path}`).set('Authorization', auth).send(body),
    quick: (body: object) => request(app).post(`${API}/configs/quick`).set('Authorization', auth).send(body),
  };
};

async function setup() {
  const c = await createCompany();
  const admin = await addMember(c.companyId, 'admin');
  return { companyId: c.companyId, ceo: as(c.ceo.token), admin: as(admin.token) };
}

const versionsOf = async (companyId: string, kind: string) =>
  (
    await testPool().query<{ id: string; status: string; is_correction: boolean; supersedes_id: string | null }>(
      'select id, status, is_correction, supersedes_id from finance.config_versions where company_id = $1 and kind = $2 order by created_at',
      [companyId, kind],
    )
  ).rows;

describe('POST /configs/quick', () => {
  it('CEO: tạo và áp dụng ngay, hiệu lực từ hôm nay; lịch sử đi đủ các bước, nhật ký tự duyệt', async () => {
    const { ceo } = await setup();
    const res = await ceo.quick({ kind: 'tax_regime', payload: { regime: 'household' } });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ kind: 'tax_regime', status: 'active', effectiveFrom: TODAY, selfApproved: true });
    expect(res.body.dryRun).not.toBeNull();
    expect(res.body.statusHistory.map((h: { to: string }) => h.to)).toEqual(['draft', 'pending_approval', 'scheduled', 'active']);
    const log = await testPool().query('select operation from core.audit_logs where entity_id = $1', [res.body.id]);
    expect(log.rows).toEqual([{ operation: 'approve' }]);
  });

  it('phí sàn theo gian hàng, ghi biểu phí mẫu; kind fee thiếu gian hàng hay kind khác gắn gian hàng thì 422 theo ô', async () => {
    const { companyId, ceo } = await setup();
    const shopId = await insertShop(companyId);
    const ok = await ceo.quick({ kind: 'fee', shopId, payload: fee() });
    expect(ok.status, JSON.stringify(ok.body)).toBe(201);
    expect(ok.body).toMatchObject({ kind: 'fee', shopId, status: 'active' });
    const noShop = await ceo.quick({ kind: 'fee', payload: fee() });
    expect([noShop.status, noShop.body.errors?.shopId]).toEqual([422, expect.any(String)]);
    const withShop = await ceo.quick({ kind: 'tax_regime', shopId, payload: { regime: 'company' } });
    expect([withShop.status, withShop.body.errors?.shopId]).toEqual([422, expect.any(String)]);
  });

  it('gian hàng không có hoặc của công ty khác: 422 errors.shopId, không tạo gì', async () => {
    const { companyId, ceo } = await setup();
    const other = await createCompany();
    for (const shopId of [randomUUID(), await insertShop(other.companyId)]) {
      const res = await ceo.quick({ kind: 'fee', shopId, payload: fee() });
      expect([res.status, res.body.errors?.shopId]).toEqual([422, expect.any(String)]);
    }
    expect(await versionsOf(companyId, 'fee')).toEqual([]);
  });

  it('biểu phí mẫu của sàn khác gian hàng: 422 errors.templateId', async () => {
    const { companyId, ceo } = await setup();
    const shopId = await insertShop(companyId, 'lazada');
    const templates = await ceo.get('/fee-templates?platform=tiktok');
    const tiktok = templates.body.items[0];
    expect(tiktok).toBeDefined();
    const res = await ceo.quick({ kind: 'fee', shopId, payload: fee(), templateId: tiktok.id });
    expect([res.status, res.body.errors?.templateId]).toEqual([422, expect.any(String)]);
    const ok = await ceo.quick({ kind: 'fee', shopId: await insertShop(companyId, 'tiktok'), payload: fee(), templateId: tiktok.id });
    expect([ok.status, ok.body.sourceTemplate?.id]).toEqual([201, tiktok.id]);
  });

  it('kind ngoài fee, tax_regime, tax_rules: 422', async () => {
    const { ceo } = await setup();
    const res = await ceo.quick({ kind: 'min_margin', payload: { pct: 10 } });
    expect(res.status).toBe(422);
  });

  it('nội dung sai: 422 theo ô payload, không để lại bản nháp nào', async () => {
    const { companyId, ceo } = await setup();
    const res = await ceo.quick({ kind: 'tax_rules', payload: { vatPct: 1, pitPct: 0.5 } });
    expect(res.status).toBe(422);
    expect(Object.keys(res.body.errors).some((k) => k.startsWith('payload.'))).toBe(true);
    expect(await versionsOf(companyId, 'tax_rules')).toEqual([]);
  });

  it('Admin (không có quyền duyệt): dừng ở chờ duyệt, trả 201; gọi lại cùng nội dung trả bản đó; khác nội dung 409 config_pending', async () => {
    const { companyId, admin } = await setup();
    const res = await admin.quick({ kind: 'tax_rules', payload: rules });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'pending_approval', effectiveFrom: TODAY });
    expect(res.body.statusHistory.map((h: { to: string }) => h.to)).toEqual(['draft', 'pending_approval']);

    const again = await admin.quick({ kind: 'tax_rules', payload: { ...rules } });
    expect([again.status, again.body.id]).toEqual([201, res.body.id]);
    const other = await admin.quick({ kind: 'tax_rules', payload: { ...rules, vatPct: 2 } });
    expect([other.status, other.body.type, other.body.current?.id]).toEqual([409, '/problems/config_pending', res.body.id]);
    expect(await versionsOf(companyId, 'tax_rules')).toHaveLength(1);
  });

  it('có quyền duyệt mà không được tự duyệt (không phải CEO, công ty nhiều người): dừng ở chờ duyệt, không 409', async () => {
    const { companyId } = await setup();
    const both = await createCustomRole(companyId, ['finance.config.manage', 'finance.config.approve']);
    const author = as((await addMember(companyId, both)).token);
    const res = await author.quick({ kind: 'tax_regime', payload: { regime: 'company' } });
    expect([res.status, res.body.status]).toEqual([201, 'pending_approval']);
  });

  it('công ty chỉ còn một người hoạt động có quyền soạn và duyệt (không phải CEO): tự duyệt, áp dụng ngay', async () => {
    const { companyId } = await setup();
    const both = await createCustomRole(companyId, ['finance.config.manage', 'finance.config.approve']);
    const member = await addMember(companyId, both);
    await testPool().query("update core.memberships set status = 'suspended' where company_id = $1 and id <> $2", [companyId, member.membershipId]);
    const res = await as(member.token).quick({ kind: 'tax_regime', payload: { regime: 'individual' } });
    expect([res.status, res.body.status, res.body.selfApproved]).toEqual([201, 'active', true]);
  });

  it('gọi lại cùng nội dung khi đã áp dụng: trả bản đang áp, không tạo bản mới', async () => {
    const { companyId, ceo } = await setup();
    const shopId = await insertShop(companyId);
    const first = await ceo.quick({ kind: 'fee', shopId, payload: fee() });
    const again = await ceo.quick({ kind: 'fee', shopId, payload: fee() });
    expect([again.status, again.body.id, again.body.status]).toEqual([201, first.body.id, 'active']);
    expect(await versionsOf(companyId, 'fee')).toHaveLength(1);
  });

  it('sửa lại trong ngày: bản mới là bản sửa lỗi của bản đang áp, bản cũ hết hiệu lực', async () => {
    const { companyId, ceo } = await setup();
    const first = await ceo.quick({ kind: 'tax_regime', payload: { regime: 'household' } });
    const second = await ceo.quick({ kind: 'tax_regime', payload: { regime: 'company' } });
    expect(second.status, JSON.stringify(second.body)).toBe(201);
    expect(second.body).toMatchObject({ status: 'active', isCorrection: true, supersedesId: first.body.id, effectiveFrom: TODAY });
    const rows = await versionsOf(companyId, 'tax_regime');
    expect(rows.map((r) => r.status)).toEqual(['superseded', 'active']);
    // Sửa tiếp lần nữa trong ngày: sửa lỗi bản sửa lỗi vừa áp.
    const third = await ceo.quick({ kind: 'tax_regime', payload: { regime: 'individual' } });
    expect(third.body).toMatchObject({ status: 'active', supersedesId: second.body.id });
  });

  it('bản đang áp từ ngày trước: bản mới thay từ hôm nay, bản cũ kết thúc hôm qua', async () => {
    const { companyId, ceo } = await setup();
    const shopId = await insertShop(companyId);
    const old = await ceo.quick({ kind: 'fee', shopId, payload: fee() });
    await testPool().query("update finance.config_versions set effective_from = '2026-12-01' where id = $1", [old.body.id]);
    const res = await ceo.quick({ kind: 'fee', shopId, payload: fee({ fixedPct: 16 }) });
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    expect(res.body).toMatchObject({ status: 'active', isCorrection: false, effectiveFrom: TODAY });
    const prev = await ceo.get(`/configs/${old.body.id}`);
    expect(prev.body).toMatchObject({ status: 'superseded', effectiveTo: '2026-12-08' });
  });

  it('hai lời gọi song song cùng nội dung: chỉ một phiên bản', async () => {
    const { companyId, ceo } = await setup();
    const shopId = await insertShop(companyId);
    const [a, b] = await Promise.all([ceo.quick({ kind: 'fee', shopId, payload: fee() }), ceo.quick({ kind: 'fee', shopId, payload: fee() })]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.id).toBe(b.body.id);
    expect(await versionsOf(companyId, 'fee')).toHaveLength(1);
  });

  it('Sale (không có finance.config.manage): 403', async () => {
    const { companyId } = await setup();
    const sale = as((await addMember(companyId, 'sale')).token);
    expect((await sale.quick({ kind: 'tax_regime', payload: { regime: 'company' } })).status).toBe(403);
  });
});

describe('activeConfigState (cổng §11.3 cho onboarding)', () => {
  it('trả thuế, phí đang áp dụng hôm nay và các bản chờ duyệt của ô', async () => {
    const { companyId, ceo, admin } = await setup();
    const shopId = await insertShop(companyId);
    const empty = await withCompany(companyId, () => activeConfigState({ shopId }));
    expect(empty).toEqual({ taxRegime: false, taxRules: false, fee: false, pending: [] });

    await ceo.quick({ kind: 'tax_regime', payload: { regime: 'household' } });
    await ceo.quick({ kind: 'fee', shopId, payload: fee() });
    const waiting = await admin.quick({ kind: 'tax_rules', payload: rules });
    const state = await withCompany(companyId, () => activeConfigState({ shopId }));
    expect(state).toEqual({ taxRegime: true, taxRules: false, fee: true, pending: [{ kind: 'tax_rules', id: waiting.body.id }] });
    // Không gian hàng: phí luôn false.
    expect((await withCompany(companyId, () => activeConfigState())).fee).toBe(false);
  });
});
