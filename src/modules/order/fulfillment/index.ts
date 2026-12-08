// API công khai của module `fulfillment`: kiện (giữ hàng, đóng gói, bàn giao, giao, hoàn), hàng trả không khớp.
// Module khác chỉ được import từ file này. Máy trạng thái kiện làm ở issue vòng đời D2 (Documents/21 mục 19.2).
import { registerConsumer, workQueue } from '../../core/index.ts';
import type { ModuleDefinition } from '../../../shared/module.ts';
import { registerFulfillmentOpenApi } from './api/openapi.ts';
import { fulfillmentRouter } from './api/routes.ts';
import { allocationJobs, onAllocationJob, onStockChanged, onStocktakePosted } from './service/allocation.ts';
import type { FulfillmentContext } from './service/packages.ts';
import { fulfillmentTasks } from './service/tasks.ts';

export const fulfillmentModule: ModuleDefinition = {
  name: 'fulfillment',
  router: fulfillmentRouter,
  openapi: registerFulfillmentOpenApi,
  tasks: fulfillmentTasks,
  async startBackground(ctx) {
    // Phân hàng cho kiện (#199 phần b): tồn đổi thì chạy một lượt cho SKU đó; kiện huỷ, ghép SKU, dỡ kiện xếp việc nền.
    const allocation = ctx as FulfillmentContext;
    registerConsumer('inventory.stock_changed', onStockChanged(allocation), { consumer: 'fulfillment-allocation' });
    // Phiếu kiểm kê thường ghi sổ (#208): lượt do kiểm kê, kiện đã đóng giữ SKU đếm thiếu bật Cần xử lý (25 §7.4).
    registerConsumer('inventory.stocktake_posted', onStocktakePosted(allocation), { consumer: 'fulfillment-stocktake' });
    await workQueue(allocationJobs, onAllocationJob(allocation));
    // pg-boss dừng chung ở platform (dừng nhận việc, chờ việc đang chạy).
    return async () => {};
  },
};

export { getOrderCogs } from './service/cogs.ts';
// Trạng thái ghép SKU của dòng (spec 237): biến thể / không quản tồn / chưa ghép.
export { lineSkuOf, nothingToHold, type LineSku, type MappedSku, type RemapOutcome } from './domain/remap.ts';
// Áp ghép SKU lên kiện đã có (spec 237 §5.5): sales `applySkuMapping` gọi trong giao dịch ghép.
export { remapPackageLines, type RemapOptions } from './service/remap.ts';
export {
  arrowAction,
  holdsStock,
  isHandedOver,
  isSealed,
  isStopped,
  packageMachine,
  platformUpdate,
  PRE_HANDOVER,
  type PackageAction,
  type PackageStatus,
} from './domain/package.ts';
export {
  type CancelKind,
  type PackageEvent,
  type PlatformLineStatus,
  type PlatformPackageLine,
  syncPlatformPackages,
} from './service/platform-packages.ts';
export { findPackagesOfOrders, type PackageViewRow } from './repository/packages.ts';
export { PackageSummary, ScanLines, ShopRef, StatusChange } from './api/schemas.ts';
// Số kho quét lúc nhận hàng về (21 §15.3): sales dùng chung cho `/returns/receive`.
export { mergeReceiveLines, type ReceiveLine, type ScanLine } from './domain/delivery.ts';
export { type PackageOrderLineRef, type PackageOrderRef, type PackageVariantRef, packageVariantsOf, toPackageSummary } from './service/views.ts';
export type { FulfillmentContext } from './service/packages.ts';
// Hàm bù cho #198 (phiếu kiểm kê đầu kỳ ghi sổ) và dòng ghép SKU muộn cho #237; chạy trong `withCompany` của bên gọi.
export { settleDeferredHandovers, shipLateMappedLines } from './service/handover-stock.ts';
// Xếp lượt phân hàng cho #237 (ghép xong SKU), #239 (dỡ kiện về kệ); chạy trong `withCompany` của bên gọi.
export { requestAllocation } from './service/allocation.ts';
/** Xoá gian hàng đã ngắt (#398): channel xoá kiện của đơn gian hàng, nhả giữ hàng; chạy trước `purgeShopOrders`. */
export { type OrderPackagesPurge, purgeOrderPackages, type ShopOrderRefs } from './service/shop-purge.ts';
// Cho channel (#198 phần 2): gọi trong giao dịch thoát chờ kiểm kê, sau khi đặt `openingStocktake = null` (spec 199b §5.5).
export { settleOpeningStocktake } from './service/allocation.ts';
// Cho finance (E139, spec 199c §5.6): trạng thái kiện theo id, chạy trong `withCompany` của bên gọi.
export { packageStatusOf, type PackageStatusInfo } from './service/delivery.ts';
// Yêu cầu trả (#202): kiện của dòng trả khi sàn mở yêu cầu, kiện trả không khớp; chạy trong giao dịch của sales.
export {
  countOpenUnmatchedParcels,
  deliverForReturn,
  findUnmatchedParcel,
  findUnmatchedParcels,
  insertUnmatchedParcel,
  packageLinesOfOrderLines,
  resolveUnmatchedParcel,
  type ReturnPackageOutcome,
  setParcelInspection,
  unmatchedParcelLines,
  type UnmatchedParcelRow,
  type UnmatchedParcelStatus,
} from './service/returns.ts';
