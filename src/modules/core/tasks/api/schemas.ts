import { z } from 'zod';

export const TaskItem = z
  .object({
    id: z.string().meta({ description: '`<kind>:<ref.id>`, giữ nguyên giữa các lần gọi' }),
    kind: z.string().meta({ description: 'Loại việc, vd `goods_receipt.counting` (Documents/21 §14.2)' }),
    group: z.string().meta({ description: 'Nhóm hiển thị: Nhập hàng, Kho, Giao vận, Gian hàng, Đơn hàng…' }),
    title: z.string(),
    detail: z.string(),
    dueAt: z.iso.datetime().nullable().meta({ description: 'Hạn xử lý; null khi việc không có hạn' }),
    severity: z.enum(['overdue', 'due_soon', 'info']),
    ref: z.object({
      type: z.enum([
        'shop', 'order', 'stock_document', 'goods_receipt', 'purchase_request', 'supplier_return', 'package', 'return_request',
        'return_parcel',
      ]),
      id: z.string(),
    }),
  })
  .strict()
  .meta({ id: 'TaskItem' });

export const TaskList = z
  .object({
    items: z.array(TaskItem),
    failedSources: z.array(z.string()).meta({ description: '`kind` của các nguồn đọc lỗi lần này; rỗng khi mọi nguồn chạy được' }),
  })
  .strict()
  .meta({ id: 'TaskList' });
