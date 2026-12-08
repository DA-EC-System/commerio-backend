import { and, eq, exists, inArray, sql } from 'drizzle-orm';
import { getDb } from '../../../../shared/db/client.ts';
import { unmappedLine } from './orders.ts';
import { orderLines, orders, returnRequests } from './schema.ts';

// Truy vấn của nguồn nhắc đơn, yêu cầu trả (Documents/21 §14.2). Gọi trong `withCompany`, RLS lọc theo công ty.

const OPEN = ['unpaid', 'processing'] as const;

/** Đơn còn mở có dòng chưa ghép SKU (biến thể trống, không phải "không quản tồn"). */
export function openOrdersWithUnmappedLines() {
  return getDb()
    .select({ id: orders.id, code: orders.code })
    .from(orders)
    .where(
      and(
        inArray(orders.status, OPEN),
        exists(getDb().select({ one: sql`1` }).from(orderLines).where(and(eq(orderLines.orderId, orders.id), unmappedLine(orderLines)))),
      ),
    );
}

/** Đơn có cờ khách xin huỷ (CHECK `orders_cancel_requested_open`: chỉ đơn còn mở). */
export function cancelRequestedOrders() {
  return getDb().select({ id: orders.id, code: orders.code }).from(orders).where(eq(orders.cancelRequested, true));
}

export function requestedReturns() {
  return getDb()
    .select({ id: returnRequests.id, code: returnRequests.code, createdAt: returnRequests.createdAt })
    .from(returnRequests)
    .where(eq(returnRequests.status, 'requested'));
}
