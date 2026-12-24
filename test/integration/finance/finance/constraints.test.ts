import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { testPool } from '../../helpers/db.ts';
import { asCompany } from '../../helpers/rls.ts';

const number = (prefix: string) => `${prefix}-${randomUUID().slice(0, 8)}`;

const insertReceipt = (companyId: string, amount: number, reversal: { of?: string; reason?: string } = {}) =>
  testPool().query<{ id: string }>(
    `insert into finance.receipts (company_id, number, order_id, source, amount, reversal_of_id, reversal_reason)
     values ($1, $2, $3, 'cod', $4, $5, $6) returning id`,
    [companyId, number('PT'), randomUUID(), amount, reversal.of ?? null, reversal.reason ?? null],
  );

// Ràng buộc chứng từ của finance (plan chuẩn bị 4.2, 4.3, A7; D14; 19-D20; AC-9).
describe('ràng buộc bảng finance (AC-9)', () => {
  it('mỗi phiếu thu chỉ bị đảo một lần (19-D20)', async () => {
    const company = randomUUID();
    const original = (await insertReceipt(company, 50000)).rows[0]!.id;
    await insertReceipt(company, -50000, { of: original, reason: 'Ghi nhầm' });
    await expect(insertReceipt(company, -50000, { of: original, reason: 'Lần hai' })).rejects.toThrow(/receipts_reversal_of_id_unique/);
  });

  it('phiếu thu số 0 và phiếu đảo số dương bị từ chối (D14)', async () => {
    const company = randomUUID();
    await expect(insertReceipt(company, 0)).rejects.toThrow(/"receipts_amount_sign"/);
    const original = (await insertReceipt(company, 50000)).rows[0]!.id;
    await expect(insertReceipt(company, 50000, { of: original, reason: 'Sai' })).rejects.toThrow(/"receipts_amount_sign"/);
  });

  it('phiếu thu cùng luật dấu tiền: phiếu thường số âm bị từ chối, phiếu đảo số âm được', async () => {
    const company = randomUUID();
    await expect(insertReceipt(company, -1)).rejects.toThrow(/"receipts_amount_sign"/);
    const original = await insertReceipt(company, 150000);
    await expect(
      insertReceipt(company, -150000, { of: original.rows[0]!.id, reason: 'Đảo phiếu thu' }),
    ).resolves.toBeDefined();
  });

  it('phiếu thu không có nháp', async () => {
    await expect(
      testPool().query(
        `insert into finance.receipts (company_id, number, source, amount, status) values ($1, $2, 'cod', 1000, 'draft')`,
        [randomUUID(), number('PT')],
      ),
    ).rejects.toThrow(/"receipts_not_draft"/);
  });

  it('phiếu đảo bắt buộc có lý do; phiếu thường không có lý do đảo', async () => {
    const company = randomUUID();
    const original = (await insertReceipt(company, 50000)).rows[0]!.id;
    await expect(insertReceipt(company, -50000, { of: original })).rejects.toThrow(/"receipts_reversal_reason"/);
    await expect(insertReceipt(company, 50000, { reason: 'thừa' })).rejects.toThrow(/"receipts_reversal_reason"/);
  });

  it('bộ đếm số chứng từ cấp số dưới role ứng dụng, chỉ thấy của công ty mình', async () => {
    const company = randomUUID();
    await testPool().query(
      "insert into finance.doc_counters (company_id, doc_type, period) values ($1, 'receipt', '202610')",
      [company],
    );
    const next = await asCompany(company, (c) =>
      c.query<{ issued: number }>(
        `update finance.doc_counters set next_number = next_number + 1
         where doc_type = 'receipt' and period = '202610' returning next_number - 1 as issued`,
      ),
    );
    expect(next.rows).toEqual([{ issued: 1 }]);
    const other = await asCompany(randomUUID(), (c) =>
      c.query('select 1 from finance.doc_counters where company_id = $1', [company]),
    );
    expect(other.rowCount).toBe(0);
  });
});
