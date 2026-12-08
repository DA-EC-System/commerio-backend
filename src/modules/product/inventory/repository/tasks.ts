import { and, eq, inArray, isNull, ne, or } from 'drizzle-orm';
import { getDb } from '../../../../shared/db/client.ts';
import { stockDocuments } from './schema.ts';

// Truy vấn của nguồn nhắc phiếu kho (Documents/21 §14.2). Gọi trong `withCompany`, RLS lọc theo công ty.

const cols = { id: stockDocuments.id, number: stockDocuments.number, kind: stockDocuments.kind, createdAt: stockDocuments.createdAt };

/** Phiếu chờ duyệt, trừ phiếu kiểm hàng hoàn (thuộc `stock_document.inspection`). */
export function pendingDocuments() {
  return getDb()
    .select(cols)
    .from(stockDocuments)
    .where(and(eq(stockDocuments.status, 'pending'), ne(stockDocuments.kind, 'return_inspection')));
}

/** Kiểm hàng hoàn chưa xong; xuất huỷ hàng chờ xử lý bị từ chối mà chưa chọn cách xử lý (`needsDecision`). */
export function inspectionDocuments() {
  return getDb()
    .select(cols)
    .from(stockDocuments)
    .where(
      or(
        and(eq(stockDocuments.kind, 'return_inspection'), inArray(stockDocuments.status, ['draft', 'pending'])),
        and(
          eq(stockDocuments.kind, 'write_off'),
          eq(stockDocuments.area, 'quarantine'),
          eq(stockDocuments.status, 'rejected'),
          isNull(stockDocuments.rejectDecision),
        ),
      ),
    );
}
