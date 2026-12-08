import { DAY_MS, type TaskSource, withinRow } from '../../../../shared/tasks.ts';
import { cancelRequestedOrders, openOrdersWithUnmappedLines, requestedReturns } from '../repository/tasks.ts';

// Nguồn nhắc của đơn và yêu cầu trả (Documents/21 §14.2). Hai việc của đơn không có hạn (`dueAt` null, `info`).
const noDue = (refId: string, title: string, detail: string) => ({ refId, title, detail, anchor: null, dueAt: null });

export const salesTasks: readonly TaskSource[] = [
  {
    kind: 'order.unmapped_sku',
    group: 'Đơn hàng',
    permission: 'channel.listing.match',
    refType: 'order',
    async collect() {
      return (await openOrdersWithUnmappedLines()).map((o) => noDue(o.id, o.code, 'Đơn có món chưa liên kết SKU'));
    },
  },
  {
    kind: 'order.cancel_requested',
    group: 'Đơn hàng',
    permission: 'sales.order.cancel',
    refType: 'order',
    async collect() {
      return (await cancelRequestedOrders()).map((o) => noDue(o.id, o.code, 'Khách xin huỷ đơn, chờ đồng ý hoặc từ chối'));
    },
  },
  {
    kind: 'return.requested',
    group: 'Bán hàng',
    permission: 'sales.return.process',
    refType: 'return_request',
    async collect() {
      return (await requestedReturns()).map((r) => withinRow(r.id, r.code, 'Yêu cầu trả hàng chờ xử lý', r.createdAt, 2 * DAY_MS));
    },
  },
];
