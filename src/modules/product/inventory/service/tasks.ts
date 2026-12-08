import { lastEntries } from '../../../core/index.ts';
import { DAY_MS, type TaskSource, withinRow } from '../../../../shared/tasks.ts';
import { inspectionDocuments, pendingDocuments } from '../repository/tasks.ts';

// Nguồn nhắc của phiếu kho (Documents/21 §14.2).
const GROUP = 'Kho';

export const inventoryTasks: readonly TaskSource[] = [
  {
    kind: 'stock_document.approve',
    group: GROUP,
    permission: 'inventory.document.approve',
    refType: 'stock_document',
    async collect() {
      const rows = await pendingDocuments();
      // Mốc: lần vào `pending` gần nhất (gửi duyệt, gửi lại), bỏ dòng đứng yên `from = to`.
      const entries = await lastEntries('stock_documents', rows.map((d) => d.id), 'pending');
      return rows.flatMap((d) => {
        const at = entries.get(d.id)?.at;
        return at ? [withinRow(d.id, d.number, 'Phiếu kho chờ duyệt', at, DAY_MS)] : [];
      });
    },
  },
  {
    kind: 'stock_document.inspection',
    group: GROUP,
    permission: 'inventory.receipt.create',
    refType: 'stock_document',
    async collect() {
      const rows = await inspectionDocuments();
      return rows.map((d) =>
        withinRow(
          d.id,
          d.number,
          d.kind === 'return_inspection' ? 'Phiếu kiểm hàng hoàn chưa xong' : 'Xuất huỷ bị từ chối, chọn cách xử lý hàng',
          d.createdAt,
          DAY_MS,
        ),
      );
    },
  },
];
