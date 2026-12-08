import { and, eq, isNotNull, lt, ne, notExists, sql } from 'drizzle-orm';
import { getDb } from '../../../../shared/db/client.ts';
import { goodsReceipts, purchaseRequests, supplierReturns } from './schema.ts';

// Truy vấn của nguồn nhắc nhập hàng (Documents/21 §14.2). Gọi trong `withCompany`, RLS lọc theo công ty.

export function requestsByStatus(status: 'pending_approval') {
  return getDb()
    .select({ id: purchaseRequests.id, number: purchaseRequests.number })
    .from(purchaseRequests)
    .where(eq(purchaseRequests.status, status));
}

export function receiptsByStatus(status: 'counting' | 'short') {
  return getDb()
    .select({ id: goodsReceipts.id, number: goodsReceipts.number, createdAt: goodsReceipts.createdAt, postedAt: goodsReceipts.postedAt })
    .from(goodsReceipts)
    .where(eq(goodsReceipts.status, status));
}

export function sentSupplierReturns() {
  return getDb()
    .select({ id: supplierReturns.id, number: supplierReturns.number, sentAt: supplierReturns.sentAt })
    .from(supplierReturns)
    .where(and(eq(supplierReturns.status, 'sent'), isNotNull(supplierReturns.sentAt)));
}

/** Đề nghị `ordered` đã qua ngày giao dự kiến (theo ngày Việt Nam của `now`), chưa có phiếu nhận chưa huỷ. */
export function overdueOrderedRequests(now: Date) {
  const today = sql`(${now.toISOString()}::timestamptz at time zone 'Asia/Ho_Chi_Minh')::date`;
  return getDb()
    .select({ id: purchaseRequests.id, number: purchaseRequests.number, expectedDeliveryDate: purchaseRequests.expectedDeliveryDate })
    .from(purchaseRequests)
    .where(
      and(
        eq(purchaseRequests.status, 'ordered'),
        lt(purchaseRequests.expectedDeliveryDate, today),
        notExists(
          getDb()
            .select({ one: sql`1` })
            .from(goodsReceipts)
            .where(and(eq(goodsReceipts.requestId, purchaseRequests.id), ne(goodsReceipts.status, 'cancelled'))),
        ),
      ),
    );
}
