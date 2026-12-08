// API công khai của module `purchasing`: nhà cung cấp, đề nghị nhập, phiếu nhận, phiếu trả NCC.
// Module khác chỉ được import từ file này.
import type { ModuleDefinition } from '../../../shared/module.ts';
import { registerPurchasingOpenApi } from './api/openapi.ts';
import { purchasingRouter } from './api/routes.ts';
import { purchasingTasks } from './service/tasks.ts';

export const purchasingModule: ModuleDefinition = {
  name: 'purchasing',
  router: purchasingRouter,
  openapi: registerPurchasingOpenApi,
  tasks: purchasingTasks,
};

/** Đang về theo biến thể (Documents/25 §3.1); inventory nhận qua `ctx` (`product/index.ts`). */
export { incomingByVariant as incomingOf, type LastCost, lastCostsByVariant as lastCostsOf } from './repository/requests.ts';

/** Chặn tắt phân hệ Nhập hàng khi đã có dữ liệu (#152); `src/wiring.ts` đưa cho `platform`. */
export { hasPurchasingData } from './repository/suppliers.ts';

/** Số phiếu nhận, phiếu trả NCC theo id cho thẻ kho; inventory nhận qua `ctx` (`product/index.ts`). */
export { type PurchaseDocumentIds, type PurchaseDocumentNumbers, purchaseDocumentNumbers } from './repository/document-numbers.ts';
export { draftSupplierReturn, type SupplierReturnDraftInput } from './service/supplier-returns.ts';
export { returnsFromStockDocuments } from './repository/returns.ts';
/** Lý do chặn lưu trữ SKU phần mua hàng cho catalog (#204); `product/index.ts` nối vào `ctx` của catalog. */
export { purchaseArchiveBlockers, purchaseInUse } from './service/archive-blockers.ts';
