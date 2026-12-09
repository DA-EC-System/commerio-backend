import { randomUUID } from 'node:crypto';
import { testPool } from '../../helpers/db.ts';

/** Gian hàng thật của công ty: tạo cấu hình phí kiểm gian hàng qua `ctx.shopsOf` (422 `errors.shopId` khi không có). */
export async function insertShop(companyId: string, platform: 'lazada' | 'tiktok' = 'lazada'): Promise<string> {
  const res = await testPool().query<{ id: string }>(
    `insert into channel.shops (company_id, platform, external_shop_id, shop_name, status, order_cutoff_at)
     values ($1, $2, $3, 'Shop thử', 'active', now()) returning id`,
    [companyId, platform, `fin-${randomUUID()}`],
  );
  return res.rows[0]!.id;
}
