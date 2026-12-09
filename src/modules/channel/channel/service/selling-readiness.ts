// Gian hàng đã bán được trên sàn chưa (onboarding bán được, 09/12/2026; Documents/21 §18.7.1 `sellingReadiness`).
// Gọi sàn ngoài giao dịch, lưu kết quả vào `shops.selling_readiness`. Lỗi gọi sàn chỉ thành cảnh báo (`error`), không chặn.
import { defineQueue, sendJob } from '../../../core/index.ts';
import { withCompany } from '../../../../shared/db/client.ts';
import { AppError } from '../../../../shared/errors/app-error.ts';
import { logger } from '../../../../shared/logger.ts';
import type { ReadinessCheck, SellingReadiness } from '../domain/selling-readiness.ts';
import { shopOwnerOf } from '../repository/category-sync-state.ts';
import { writeSellingReadiness } from '../repository/shops.ts';
import { MarketplaceError } from './marketplaces/index.ts';
import { type ShopJob, ShopJobSchema } from './shop-jobs.ts';
import { shopSession, toAppError } from './shops.ts';

/** Kiểm lại sau khi nối, nối lại (một việc chờ mỗi gian hàng). */
export const sellingReadinessQueue = defineQueue('channel.selling_readiness', ShopJobSchema, { policy: 'stately', attempts: 2, retryDelaySeconds: 30 });

/**
 * Hỏi sàn rồi lưu. Gian hàng không có (kể cả công ty khác): 404. Mất kết nối hay sàn lỗi: lưu `error`, không ném. Adapter
 * không có `checkSellingReadiness` (Lazada): không có mục nào.
 */
export async function refreshSellingReadiness(companyId: string, shopId: string, now = new Date()): Promise<SellingReadiness> {
  const result = await readinessFromMarketplace(companyId, shopId, now);
  await withCompany(companyId, () => writeSellingReadiness(shopId, result));
  return result;
}

async function readinessFromMarketplace(companyId: string, shopId: string, now: Date): Promise<SellingReadiness> {
  const checkedAt = now.toISOString();
  let session: Awaited<ReturnType<typeof shopSession>>;
  try {
    session = await withCompany(companyId, () => shopSession(shopId));
  } catch (err) {
    if (err instanceof AppError && err.code === 'shop_not_connected') {
      return { checkedAt, checks: [], error: { message: 'Gian hàng chưa kết nối hoặc cần kết nối lại nên chưa kiểm được trên sàn. Kết nối lại rồi bấm Kiểm tra lại' } };
    }
    throw err;
  }
  const { adapter, accessToken } = session;
  if (!adapter.checkSellingReadiness) return { checkedAt, checks: [], error: null };
  try {
    const checks: ReadinessCheck[] = await adapter.checkSellingReadiness(accessToken);
    return { checkedAt, checks, error: null };
  } catch (err) {
    // Kiểm chỉ để báo sớm: lỗi nào (kể cả lỗi lạ của adapter) cũng thành cảnh báo, không chặn hoàn tất thiết lập.
    if (!(err instanceof MarketplaceError)) logger.error({ err, shopId }, 'selling_readiness: lỗi không dự kiến');
    else logger.warn({ err, shopId }, 'selling_readiness: không hỏi được sàn');
    const reason = err instanceof MarketplaceError ? toAppError(err).message : 'lỗi hệ thống';
    return { checkedAt, checks: [], error: { message: `Chưa kiểm được gian hàng trên ${adapter.name}: ${reason}. Bấm Kiểm tra lại sau ít phút` } };
  }
}

/**
 * Consumer `channel.shop_status_changed`: gian hàng vừa nối (`connecting`) hoặc nối lại (`active`) thì xếp một lượt kiểm.
 * Hoàn tất thiết lập (`connecting → active`) vừa kiểm trong request nên bỏ.
 */
export async function onShopConnectedForReadiness(payload: { shopId: string; from: string | null; to: string }): Promise<void> {
  if (payload.to !== 'connecting' && payload.to !== 'active') return;
  if (payload.from === 'connecting' && payload.to === 'active') return;
  const owner = await shopOwnerOf(payload.shopId);
  if (!owner) return;
  await sendJob(sellingReadinessQueue, { shopId: payload.shopId, companyId: owner.companyId }, { key: payload.shopId });
}

export async function runSellingReadiness(job: ShopJob): Promise<void> {
  try {
    await refreshSellingReadiness(job.companyId, job.shopId);
  } catch (err) {
    // Gian hàng đã xoá giữa lúc xếp và lúc chạy: bỏ.
    if (err instanceof AppError && err.status === 404) return;
    throw err;
  }
}
