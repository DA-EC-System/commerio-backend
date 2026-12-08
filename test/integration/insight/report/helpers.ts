import { randomUUID } from 'node:crypto';
import { shops } from '#src/modules/channel/channel/repository/schema.ts';
import { getDb, withCompany } from '#src/shared/db/client.ts';
import { testPool } from '../../helpers/db.ts';

// Dữ liệu cho test báo cáo. API gom thẳng sổ tiền (#333), nên test ghi thẳng `finance.ledger_entries`,
// `finance.ledger_replacements` bằng role chủ bảng.

/** Gian hàng TikTok của công ty, trả id. */
export async function shopOf(companyId: string, shopName: string): Promise<string> {
  const id = randomUUID();
  await withCompany(companyId, () =>
    getDb().insert(shops).values({ id, companyId, platform: 'tiktok', externalShopId: randomUUID(), shopName }),
  );
  return id;
}

/** Một dòng sổ tiền (mặc định thực tế); trả id. Tiền có dấu như sổ: khoản ra âm. */
export async function ledgerRow(
  companyId: string,
  row: {
    kind: string;
    amount: number;
    day: string;
    shopId?: string | null;
    estimate?: boolean;
    sourceId?: string;
    reason?: string;
    orderId?: string;
  },
): Promise<string> {
  const { rows } = await testPool().query<{ id: string }>(
    `insert into finance.ledger_entries (company_id, kind, amount, is_estimate, occurred_on, shop_id, source_type, source_id, reason, order_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) returning id`,
    [
      companyId,
      row.kind,
      row.amount,
      row.estimate ?? false,
      row.day,
      row.shopId ?? null,
      row.sourceId ? 'package' : null,
      row.sourceId ?? null,
      row.reason ?? null,
      row.orderId ?? null,
    ],
  );
  return rows[0]!.id;
}

/** Dòng thực tế `actualId` thay dòng ước tính `estimateId` (bảng nối, #231). */
export async function replaces(companyId: string, actualId: string, estimateId: string): Promise<void> {
  await testPool().query('insert into finance.ledger_replacements (company_id, actual_id, estimate_id) values ($1, $2, $3)', [
    companyId,
    actualId,
    estimateId,
  ]);
}
