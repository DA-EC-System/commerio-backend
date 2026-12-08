import { lastTransitionsAt } from '../../../core/index.ts';
import type { TaskSource } from '../../../../shared/tasks.ts';
import { shopReauthRow } from '../domain/tasks.ts';
import { listShopRows } from '../repository/shops.ts';

// Nguồn nhắc của gian hàng (Documents/21 §14.2). Mail của cùng việc ở `service/reauth-mail.ts` (#312).
export const channelTasks: readonly TaskSource[] = [
  {
    kind: 'shop.reauth',
    group: 'Gian hàng',
    permission: 'channel.shop.connect',
    refType: 'shop',
    async collect(now) {
      const shops = await listShopRows();
      // Chỉ `lose_auth` dẫn tới `needs_reauth`, nên lần chuyển cuối của gian hàng đang `needs_reauth` là lúc mất uỷ quyền.
      const lost = await lastTransitionsAt('shops', shops.filter((s) => s.status === 'needs_reauth').map((s) => s.id));
      return shops.flatMap((s) => shopReauthRow(s, lost.get(s.id) ?? null, now) ?? []);
    },
  },
];
