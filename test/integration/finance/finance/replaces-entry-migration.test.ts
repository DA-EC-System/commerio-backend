import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { testPool } from '../../helpers/db.ts';

const DIR = join(process.cwd(), 'db', 'migrations');

/** Câu của migration kiểm, hai bảng thật đổi thành bảng tạm. */
const guardSql = (): string => {
  const file = readdirSync(DIR).find((f) => f.endsWith('_kiem-cap-thay-so-tien.sql'));
  if (!file) throw new Error('Không thấy migration *_kiem-cap-thay-so-tien.sql');
  const sql = readFileSync(join(DIR, file), 'utf8')
    .replaceAll('finance.ledger_entries', 't_entries')
    .replaceAll('finance.ledger_replacements', 't_replacements');
  expect(sql).not.toMatch(/finance\./);
  return sql;
};

// Bỏ `ledger_entries.replaces_entry_id` (spec chuẩn hoá CSDL 5.2, AC-1c): cặp thay phải đã có ở `ledger_replacements`.
describe('migration kiểm cặp thay của sổ tiền', () => {
  it('AC-1c: còn dòng chưa có cặp thì ném lỗi; đủ cặp thì qua', async () => {
    const client = await testPool().connect();
    try {
      await client.query('begin');
      await client.query('create temp table t_entries (id uuid primary key, replaces_entry_id uuid) on commit drop');
      await client.query('create temp table t_replacements (actual_id uuid not null, estimate_id uuid not null) on commit drop');
      const [estimate, actual] = [randomUUID(), randomUUID()];
      await client.query('insert into t_entries (id, replaces_entry_id) values ($1, null), ($2, $1)', [estimate, actual]);
      await client.query('savepoint truoc');
      await expect(client.query(guardSql())).rejects.toThrow(/chưa có cặp/);
      await client.query('rollback to savepoint truoc');
      await client.query('insert into t_replacements (actual_id, estimate_id) values ($1, $2)', [actual, estimate]);
      await expect(client.query(guardSql())).resolves.toBeDefined();
    } finally {
      await client.query('rollback');
      client.release();
    }
  });
});
