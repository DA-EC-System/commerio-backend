import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createOpeningStocktake } from '#src/modules/product/inventory/index.ts';
import { withCompany } from '#src/shared/db/client.ts';
import { createVariant } from '../../helpers/catalog.ts';
import { addMember, createCompany, createCustomRole } from '../../helpers/company.ts';
import { testPool } from '../../helpers/db.ts';
import { raceBehindLock } from '../../helpers/locks.ts';
import { inv } from './helpers.ts';

// Xác nhận tồn đầu kỳ một bước (Thành chốt 02/01/2027): người được tự duyệt ghi sổ thẳng từ nháp, kèm ngưỡng tồn.

type Line = { variantId: string; counted: number | null; unitCost: number | null; minQty: number | null; reorderVersion: number };
interface Doc {
  id: string;
  version: number;
  status: string;
  lines: Line[];
}

async function counted(lines?: (v1: string, v2: string) => object[]) {
  const c = await createCompany();
  // Sắp theo id để biết trước thứ tự khoá và ghi sổ
  const [v1, v2] = [(await createVariant(c.companyId)).variantId, (await createVariant(c.companyId)).variantId].sort() as [string, string];
  const { documentId } = await withCompany(c.companyId, () => createOpeningStocktake(randomUUID(), { actorId: null }));
  const draft = (await inv(c.ceo.token).get(`/documents/${documentId}`)).body as Doc;
  const saved = await inv(c.ceo.token).put(`/documents/${documentId}`, {
    note: '',
    lines: lines?.(v1, v2) ?? [
      { variantId: v1, counted: 12, unitCost: 85000 },
      { variantId: v2, counted: 0 },
    ],
    version: draft.version,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
  return { ...c, v1, v2, doc: saved.body as Doc };
}

const confirm = (token: string, doc: { id: string; version: number }, body: object = {}) =>
  inv(token).post(`/documents/${doc.id}/confirm`, { version: doc.version, ...body });
const read = async (token: string, id: string) => (await inv(token).get(`/documents/${id}`)).body;
const levelOf = async (companyId: string, variantId: string) =>
  (
    await testPool().query<{ on_hand: number; min_qty: number | null; alert_active: boolean }>(
      'select on_hand, min_qty, alert_active from product.stock_levels where company_id = $1 and variant_id = $2',
      [companyId, variantId],
    )
  ).rows[0];
const countOf = async (sql: string, params: unknown[]) => (await testPool().query<{ n: number }>(sql, params)).rows[0]!.n;
const movesOf = (id: string) => countOf('select count(*)::int as n from product.stock_moves where source_id = $1', [id]);
const eventsOf = (type: string, key: string) =>
  countOf('select count(*)::int as n from core.outbox_messages where type = $1 and key = $2', [type, key]);
const minLine = (doc: Doc, variantId: string, minQty: number | null) => ({
  variantId,
  minQty,
  version: doc.lines.find((l) => l.variantId === variantId)!.reorderVersion,
});

describe('POST /inventory/documents/:id/confirm', () => {
  it('CEO xác nhận một lần: ghi sổ ngay, đủ người lập, người duyệt, nhãn tự duyệt ở lịch sử và nhật ký', async () => {
    const s = await counted();
    const res = await confirm(s.ceo.token, s.doc);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ceo = (await testPool().query<{ id: string }>('select id from core.accounts where email = $1', [s.ceo.email])).rows[0]!.id;
    expect(res.body).toMatchObject({ status: 'posted', createdById: ceo, postedBy: 'Nguyễn Văn Thử' });
    expect(res.body.statusHistory.map((h: { to: string }) => h.to)).toEqual(['draft', 'posted']);
    expect(res.body.statusHistory.at(-1)).toMatchObject({ from: 'draft', to: 'posted', by: { id: ceo }, selfApproved: true });
    const { rows } = await testPool().query(
      'select created_by, approved_by, posted_by, self_approved, approved_at is not null as approved from product.stock_documents where id = $1',
      [s.doc.id],
    );
    expect(rows[0]).toEqual({ created_by: ceo, approved_by: ceo, posted_by: ceo, self_approved: true, approved: true });
    expect((await levelOf(s.companyId, s.v1))?.on_hand).toBe(12);
    expect(await eventsOf('inventory.stocktake_posted', s.doc.id)).toBe(1);
    expect(
      await countOf("select count(*)::int as n from core.audit_logs where entity_id = $1 and operation = 'confirm' and action = 'update'", [s.doc.id]),
    ).toBe(1);
  });

  it('đặt ngưỡng tồn cùng lúc; cảnh báo xét trên tồn sau ghi sổ nên không báo oan SKU còn nhiều hàng', async () => {
    const s = await counted();
    expect(s.doc.lines.every((l) => l.minQty === null && l.reorderVersion === 0)).toBe(true);
    const res = await confirm(s.ceo.token, s.doc, { thresholds: [minLine(s.doc, s.v1, 5), minLine(s.doc, s.v2, 3)] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.thresholdErrors).toEqual([]);
    expect(res.body.lines.map((l: Line) => [l.variantId, l.minQty])).toEqual([
      [s.v1, 5],
      [s.v2, 3],
    ]);
    expect(await levelOf(s.companyId, s.v1)).toEqual({ on_hand: 12, min_qty: 5, alert_active: false });
    expect(await levelOf(s.companyId, s.v2)).toEqual({ on_hand: 0, min_qty: 3, alert_active: true });
    expect([await eventsOf('inventory.below_threshold', s.v1), await eventsOf('inventory.below_threshold', s.v2)]).toEqual([0, 1]);
  });

  it('ngưỡng vừa bị người khác đổi: vẫn ghi sổ, không đè, báo đúng SKU', async () => {
    const s = await counted();
    const other = await inv(s.ceo.token).put(`/stock/${s.v1}/reorder-rule`, { minQty: 9, version: 0 });
    expect(other.status).toBe(200);
    const res = await confirm(s.ceo.token, s.doc, { thresholds: [minLine(s.doc, s.v1, 5), minLine(s.doc, s.v2, 3)] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.status).toBe('posted');
    expect(res.body.thresholdErrors).toEqual([{ variantId: s.v1, code: 'version_conflict' }]);
    expect([(await levelOf(s.companyId, s.v1))?.min_qty, (await levelOf(s.companyId, s.v2))?.min_qty]).toEqual([9, 3]);
    // Lưu lại bằng version mới đọc từ chính phiếu trả về
    const line = (res.body.lines as Line[]).find((l) => l.variantId === s.v1)!;
    expect(line.minQty).toBe(9);
    const retry = await inv(s.ceo.token).put(`/stock/${s.v1}/reorder-rule`, { minQty: 5, version: line.reorderVersion });
    expect([retry.status, retry.body.minQty]).toEqual([200, 5]);
  });

  it('kho gửi duyệt, CEO duyệt kèm ngưỡng tồn: không phải tự duyệt, ngưỡng vẫn lưu', async () => {
    const s = await counted();
    const kho = await addMember(s.companyId, 'warehouse');
    const sent = await inv(kho.token).post(`/documents/${s.doc.id}/submit`, { version: s.doc.version });
    expect(sent.status, JSON.stringify(sent.body)).toBe(200);
    const res = await inv(s.ceo.token).post(`/documents/${s.doc.id}/approve`, {
      version: sent.body.version,
      thresholds: [minLine(sent.body, s.v1, 4)],
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.statusHistory.at(-1)).toMatchObject({ to: 'posted', selfApproved: false });
    expect((await levelOf(s.companyId, s.v1))?.min_qty).toBe(4);
  });

  it('thiếu quyền duyệt (Nhân viên kho): 403, phiếu còn nháp', async () => {
    const s = await counted();
    const kho = await addMember(s.companyId, 'warehouse');
    const res = await confirm(kho.token, s.doc);
    expect([res.status, res.body.code]).toEqual([403, 'forbidden']);
    expect((await read(s.ceo.token, s.doc.id)).status).toBe('draft');
  });

  it('có quyền duyệt mà không được lập phiếu: 403', async () => {
    const s = await counted();
    const role = await createCustomRole(s.companyId, ['inventory.stock.view', 'inventory.document.approve']);
    const res = await confirm((await addMember(s.companyId, role)).token, s.doc);
    expect([res.status, res.body.code]).toEqual([403, 'forbidden']);
  });

  it('có cả hai quyền mà không được tự duyệt: 409 second_person_required, phiếu còn nháp', async () => {
    const s = await counted();
    const role = await createCustomRole(s.companyId, ['inventory.stock.view', 'inventory.receipt.create', 'inventory.document.approve']);
    const res = await confirm((await addMember(s.companyId, role)).token, s.doc);
    expect([res.status, res.body.code]).toEqual([409, 'second_person_required']);
    expect((await read(s.ceo.token, s.doc.id)).status).toBe('draft');
    expect(await movesOf(s.doc.id)).toBe(0);
  });

  it('thiếu quyền đặt ngưỡng mà gửi ngưỡng: 403, không ghi sổ', async () => {
    const s = await counted();
    const kho = await addMember(s.companyId, 'warehouse');
    const sent = await inv(kho.token).post(`/documents/${s.doc.id}/submit`, { version: s.doc.version });
    const role = await createCustomRole(s.companyId, ['inventory.stock.view', 'inventory.document.approve']);
    const res = await inv((await addMember(s.companyId, role)).token).post(`/documents/${s.doc.id}/approve`, {
      version: sent.body.version,
      thresholds: [minLine(sent.body, s.v1, 4)],
    });
    expect([res.status, res.body.code]).toEqual([403, 'forbidden']);
    expect((await read(s.ceo.token, s.doc.id)).status).toBe('pending');
  });

  it('phiếu kiểm kê lập tay, xuất huỷ: 409 not_opening_stocktake, phải gửi duyệt như cũ', async () => {
    const s = await counted();
    for (const body of [
      { type: 'stocktake', area: 'stock', note: '', lines: [{ variantId: s.v1, counted: 3 }] },
      { type: 'write_off', area: 'stock', note: 'hỏng', lines: [{ variantId: s.v1, quantity: 1 }] },
    ]) {
      const doc = (await inv(s.ceo.token).post('/documents', body)).body;
      const res = await confirm(s.ceo.token, doc);
      expect([res.status, res.body.code]).toEqual([409, 'not_opening_stocktake']);
      expect((await read(s.ceo.token, doc.id)).status).toBe('draft');
    }
  });

  it('phiếu đang chờ duyệt thì không xác nhận được: 409 invalid_transition', async () => {
    const s = await counted();
    const sent = (await inv(s.ceo.token).post(`/documents/${s.doc.id}/submit`, { version: s.doc.version })).body;
    const res = await confirm(s.ceo.token, sent);
    expect([res.status, res.body.code, res.body.current.status]).toEqual([409, 'invalid_transition', 'pending']);
  });

  it('version cũ: 409 version_conflict kèm bản mới nhất', async () => {
    const s = await counted();
    const res = await confirm(s.ceo.token, { id: s.doc.id, version: s.doc.version - 1 });
    expect([res.status, res.body.code, res.body.current.version]).toEqual([409, 'version_conflict', s.doc.version]);
    expect(await movesOf(s.doc.id)).toBe(0);
  });

  it('còn dòng chưa đếm hoặc thiếu giá vốn: 422 theo dòng, phiếu còn nháp, ngưỡng không lưu', async () => {
    const s = await counted((v1, v2) => [
      { variantId: v1, counted: null },
      { variantId: v2, counted: 4 },
    ]);
    const empty = await confirm(s.ceo.token, s.doc, { thresholds: [minLine(s.doc, s.v1, 5)] });
    expect([empty.status, Object.keys(empty.body.errors)]).toEqual([422, ['lines.0.counted']]);
    const next = (
      await inv(s.ceo.token).put(`/documents/${s.doc.id}`, {
        note: '',
        lines: [
          { variantId: s.v1, counted: 0 },
          { variantId: s.v2, counted: 4 },
        ],
        version: s.doc.version,
      })
    ).body;
    const noCost = await confirm(s.ceo.token, next);
    expect([noCost.status, Object.keys(noCost.body.errors)]).toEqual([422, ['lines.1.unitCost']]);
    expect((await read(s.ceo.token, s.doc.id)).status).toBe('draft');
    expect((await levelOf(s.companyId, s.v1))?.min_qty ?? null).toBeNull();
  });

  it('ngưỡng của SKU không có trên phiếu, hoặc lặp SKU: 422 theo dòng ngưỡng', async () => {
    const s = await counted();
    const res = await confirm(s.ceo.token, s.doc, {
      thresholds: [minLine(s.doc, s.v1, 5), { variantId: randomUUID(), minQty: 1, version: 0 }, minLine(s.doc, s.v1, 6)],
    });
    expect([res.status, Object.keys(res.body.errors)]).toEqual([422, ['thresholds.1.variantId', 'thresholds.2.variantId']]);
    expect((await read(s.ceo.token, s.doc.id)).status).toBe('draft');
  });

  it('hỏng giữa lúc ghi sổ: lùi hết, phiếu về đúng nháp cũ, không kẹt ở Chờ duyệt', async () => {
    const s = await counted((v1, v2) => [
      { variantId: v1, counted: 12, unitCost: 85000 },
      { variantId: v2, counted: 1000, unitCost: 1000 },
    ]);
    // SKU ghi sau (id lớn hơn) tràn kiểu integer: SKU trước, ngưỡng, trạng thái phiếu đã ghi trong cùng giao dịch
    await testPool().query('insert into product.stock_levels (company_id, variant_id, on_hand) values ($1, $2, 2147483000)', [s.companyId, s.v2]);
    const res = await confirm(s.ceo.token, s.doc, { thresholds: [minLine(s.doc, s.v1, 5)] });
    expect(res.status).toBe(500);
    const after = await read(s.ceo.token, s.doc.id);
    expect([after.status, after.version, after.statusHistory.length]).toEqual(['draft', s.doc.version, 1]);
    const v1 = await levelOf(s.companyId, s.v1);
    expect([v1?.on_hand ?? 0, v1?.min_qty ?? null]).toEqual([0, null]);
    expect([await movesOf(s.doc.id), await eventsOf('inventory.stocktake_posted', s.doc.id)]).toEqual([0, 0]);
  });

  it('bấm hai lần cùng lúc: một lần ghi sổ, lần kia 409; tồn chỉ cộng một lần', async () => {
    const s = await counted();
    const all = await raceBehindLock(
      (holder) => holder.query('select 1 from product.stock_documents where id = $1 for update', [s.doc.id]),
      2,
      () => Promise.all([confirm(s.ceo.token, s.doc).then((r) => r), confirm(s.ceo.token, s.doc).then((r) => r)]),
    );
    expect(all.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(all.find((r) => r.status === 409)!.body).toMatchObject({ code: 'version_conflict', current: { status: 'posted' } });
    expect((await levelOf(s.companyId, s.v1))?.on_hand).toBe(12);
    expect([await movesOf(s.doc.id), await eventsOf('inventory.stocktake_posted', s.doc.id)]).toEqual([1, 1]);
  });
});
