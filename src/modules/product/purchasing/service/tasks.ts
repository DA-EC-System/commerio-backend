import { lastEntries } from '../../../core/index.ts';
import { vnDateText } from '../../../../shared/vn-format.ts';
import { DAY_MS, type TaskSource, withinRow } from '../../../../shared/tasks.ts';
import { deliveryOverdueAt } from '../domain/tasks.ts';
import { overdueOrderedRequests, receiptsByStatus, requestsByStatus, sentSupplierReturns } from '../repository/tasks.ts';

// Nguồn nhắc của nhập hàng, theo bảng Documents/21 §14.2. Thời hạn là hằng ở đây (issue #209: không bảng cấu hình).
const GROUP = 'Nhập hàng';

export const purchasingTasks: readonly TaskSource[] = [
  {
    kind: 'purchase_request.approve',
    group: GROUP,
    permission: 'purchasing.request.approve',
    refType: 'purchase_request',
    async collect() {
      const rows = await requestsByStatus('pending_approval');
      // Mốc: lần vào `pending_approval` gần nhất (gửi duyệt, gửi lại), bỏ dòng đứng yên `from = to`.
      const entries = await lastEntries('purchase_requests', rows.map((r) => r.id), 'pending_approval');
      return rows.flatMap((r) => {
        const at = entries.get(r.id)?.at;
        return at ? [withinRow(r.id, r.number, 'Đề nghị nhập hàng chờ duyệt', at, DAY_MS)] : [];
      });
    },
  },
  {
    kind: 'goods_receipt.counting',
    group: GROUP,
    permission: 'purchasing.receipt.manage',
    refType: 'goods_receipt',
    async collect() {
      const rows = await receiptsByStatus('counting');
      return rows.map((r) => withinRow(r.id, r.number, 'Phiếu nhận đang kiểm hàng', r.createdAt, DAY_MS));
    },
  },
  {
    kind: 'goods_receipt.short',
    group: GROUP,
    permission: 'purchasing.request.manage',
    refType: 'goods_receipt',
    async collect() {
      const rows = await receiptsByStatus('short');
      return rows.flatMap((r) =>
        r.postedAt ? [withinRow(r.id, r.number, 'Phiếu nhận giao thiếu, chưa chốt cách xử lý', r.postedAt, 7 * DAY_MS)] : [],
      );
    },
  },
  {
    kind: 'supplier_return.sent',
    group: GROUP,
    permission: 'purchasing.return.manage',
    refType: 'supplier_return',
    async collect() {
      const rows = await sentSupplierReturns();
      return rows.map((r) => withinRow(r.id, r.number, 'Đã gửi trả nhà cung cấp, chờ ghi kết quả', r.sentAt!, 14 * DAY_MS));
    },
  },
  {
    kind: 'purchase_request.overdue',
    group: GROUP,
    permission: 'purchasing.request.manage',
    refType: 'purchase_request',
    async collect(now) {
      const rows = await overdueOrderedRequests(now);
      return rows.map((r) => {
        const day = r.expectedDeliveryDate!;
        return withinRow(r.id, r.number, `Quá ngày giao dự kiến ${vnDateText(day)}, chưa có phiếu nhận`, deliveryOverdueAt(day), 0);
      });
    },
  },
];
