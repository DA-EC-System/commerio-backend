// Luật của nguồn nhắc `shop.reauth` (Documents/21 §14.2, §18.4). Thuần, không I/O.
import type { TaskRow } from '../../../../shared/tasks.ts';
import { authDeadline, type ShopStatus, tokenExpiringSoon } from './shop.ts';

export interface ShopReauthInput {
  id: string;
  status: ShopStatus;
  shopName: string;
  displayName: string | null;
  authExpiresAt: Date | null;
  refreshExpiresAt: Date | null;
}

/**
 * `needs_reauth`: quá hạn ngay, mốc và hạn là lúc chuyển sang `needs_reauth` (`lostAt`). `active` còn dưới 3 ngày tới hạn
 * uỷ quyền (`tokenExpiringSoon`): sắp đến hạn, hạn là `authDeadline`; không dùng luật ≤ 25%. Còn lại không có việc.
 */
export function shopReauthRow(shop: ShopReauthInput, lostAt: Date | null, now: Date): TaskRow | null {
  const title = shop.displayName ?? shop.shopName;
  if (shop.status === 'needs_reauth') {
    return { refId: shop.id, title, detail: 'Gian hàng mất uỷ quyền, cần kết nối lại', anchor: lostAt, dueAt: lostAt, severity: 'overdue' };
  }
  const deadline = authDeadline(shop.authExpiresAt, shop.refreshExpiresAt);
  if (!tokenExpiringSoon(shop.status, deadline, now.getTime())) return null;
  return { refId: shop.id, title, detail: 'Uỷ quyền gian hàng sắp hết hạn, cần kết nối lại', anchor: null, dueAt: deadline, severity: 'due_soon' };
}
