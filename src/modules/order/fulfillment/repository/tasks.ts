import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm';
import { getDb } from '../../../../shared/db/client.ts';
import { PRE_HANDOVER } from '../domain/package.ts';
import { packages, unmatchedReturnParcels } from './schema.ts';

// Truy vấn của nguồn nhắc giao vận (Documents/21 §14.2). Gọi trong `withCompany`, RLS lọc theo công ty.

export function openUnmatchedParcels() {
  return getDb()
    .select({ id: unmatchedReturnParcels.id, code: unmatchedReturnParcels.code, createdAt: unmatchedReturnParcels.createdAt })
    .from(unmatchedReturnParcels)
    .where(eq(unmatchedReturnParcels.status, 'open'));
}

/**
 * Kiện chưa bàn giao có hạn chuẩn bị hàng, của đơn còn mở. Bỏ kiện chờ mở để huỷ: không còn phải giao (đơn huỷ, sàn
 * huỷ mọi món), giống cờ hạn của đơn (`shipByFlag`, sales).
 */
export function packagesDueToShip() {
  return getDb()
    .select({ id: packages.id, code: packages.code, createdAt: packages.createdAt, shipBy: packages.shipBy })
    .from(packages)
    .where(
      and(
        inArray(packages.status, PRE_HANDOVER),
        isNotNull(packages.shipBy),
        sql`${packages.openPurpose} is distinct from 'cancel'`,
        sql`exists (select 1 from "order".orders o where o.id = ${packages.orderId} and o.status in ('unpaid', 'processing'))`,
      ),
    );
}

/** Kiện đã báo thất lạc, chưa có người thứ hai xác nhận (kiện chưa sang `lost`). */
export function lostReportedPackages() {
  return getDb()
    .select({ id: packages.id, code: packages.code, lostReportedAt: packages.lostReportedAt })
    .from(packages)
    .where(and(isNotNull(packages.lostReportedAt), ne(packages.status, 'lost')));
}

export function packagesNeedingOpen() {
  return getDb()
    .select({ id: packages.id, code: packages.code, createdAt: packages.createdAt, openPurpose: packages.openPurpose })
    .from(packages)
    .where(eq(packages.needsOpen, true));
}
