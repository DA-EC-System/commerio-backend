# src/modules/product/inventory/

Các con số tồn, thẻ kho, phiếu kho, giá vốn bình quân, ngưỡng tồn. **Nơi duy nhất đổi số tồn.** Bảng nằm trong schema `product` (`Documents/19` mục 3.2). Hợp đồng API: `Documents/21` mục 15.

Hiện có: xem tồn, thẻ kho, đặt ngưỡng, lõi ghi sổ và ghi sổ theo phiếu nhận (#111), cổng tồn theo kiện: giữ, nhả, bàn giao, đảo bàn giao, hàng quay về (#206, spec `docs/superpowers/specs/2026-11-06-206-cong-ton-theo-kien-design.md`). Phiếu kho có duyệt (kiểm kê, xuất huỷ, chuyển chờ xử lý, kiểm hàng về; #208). Phiếu nhập/xuất tay và giữ hàng theo đơn của mô hình cũ đã bỏ cùng bảng của chúng (28/10/2026).

## Con số và bất biến

| Số | Lưu ở | Ghi chú |
|---|---|---|
| Tồn thực `on_hand`, đang giữ `reserved`, chờ xử lý `quarantine` | `stock_levels` | Đang giữ có nguồn là dòng kiện (`order.package_lines.reserved_qty`) |
| Đang về | Tính khi đọc | Còn chờ của đề nghị nhập đã đặt NCC; `incomingOf` của purchasing tiêm qua `ctx` (`product/index.ts`), vì purchasing import inventory |
| Tạm khoá | Tính khi đọc | Phần giảm tồn thực của phiếu kho `pending` (`repository/documents.ts` `pendingLocks`, `lockedOf`): xuất huỷ từ tồn thực, chuyển chờ xử lý lấy số lượng, kiểm kê lấy phần đếm thiếu; phiếu lấy từ chờ xử lý không khoá (#208) |
| Đang thiếu | Tính khi đọc | Từ kiện thiếu hàng; tới khi có nguồn đó thì bằng 0 |
| Khả dụng | Tính | `max(0, tồn thực − đang giữ − tạm khoá)`, là số đẩy lên sàn |
| Ngưỡng `min_qty` | `stock_levels` | `null` = chưa đặt; `reorderVersion` là `version` của dòng tồn |
| Lệch tồn `drift` | Chưa có | Luôn `false` tới #206 phần 2b (cần dữ liệu đẩy tồn của `channel`) |

- CHECK `stock_levels_invariant`: tồn thực ≥ 0 và đang giữ ≤ tồn thực, trừ khi bật `invariant_broken` (cờ Tồn âm: bàn giao bắt buộc theo sàn, kiểm kê CEO đã duyệt; `25` §7.1). Chờ xử lý, đang giữ không bao giờ âm.
- Thẻ kho `stock_moves` chỉ thêm (role ứng dụng không UPDATE/DELETE). Mỗi dòng có ngăn (`on_hand`/`quarantine`), số dư sau biến động và chứng từ gốc (`source_type`, `source_id`, `source_line_id`).
- API thẻ kho (`getStock`) đổi tên theo FE: ngăn `on_hand` ra `area: 'stock'`, `balance_after` ra `onHandAfter`. `document.type` là loại phiếu kho hoặc `goods_receipt`/`supplier_return`; `document.kind` suy ra, không lưu (`domain/moves.ts`). Số phiếu tra theo lô: phiếu kho đọc `stock_documents` (`repository/move-sources.ts`), phiếu nhận và phiếu trả NCC qua `purchaseDocumentNumbers` của purchasing (id tách theo `source_type`), tiêm vào `ctx` cạnh `incomingOf`. Mỗi loại chứng từ tối đa một câu, chỉ khi thẻ kho có dòng loại đó. Dòng trỏ chứng từ không tồn tại hoặc sai loại thì ghi log (`moveId`, `sourceType`, `sourceId`) rồi trả 500.
- Giá vốn bình quân gia quyền (`domain/stock.ts`); DB lưu `numeric(18,2)`, API trả số nguyên đồng; `stockValue = round(onHand × avg_cost)` (V29, V30).
- Chỉ tạo dòng `stock_levels` cho biến thể đã qua `catalog.getVariants` của công ty. Khoá chính `(company_id, variant_id)`.

## Ghi sổ (`service/posting.ts`)

Mọi thay đổi `stock_levels` (tồn thực, đang giữ, chờ xử lý, giá vốn) đi qua lõi `applyChange`; `applyMoves` (chỉ move) gọi qua nó. Lõi không export ra `index.ts`, module khác gọi hàm theo nghiệp vụ. Lõi:
- khoá dòng tồn theo `variantId` tăng dần (`lockLevels`), chỉ nhận biến thể thuộc công ty (`getVariants`; sai thì lỗi lập trình 500);
- `precheck` tuỳ chọn chạy sau khi khoá, trên số trước khi ghi; trả false thì không ghi gì (`reserve` nguyên kiện, `release`);
- ghi một dòng thẻ kho cho mỗi move, `balance_after` là số của ngăn đó sau move. Đang giữ không ghi thẻ kho;
- `version + 1` cho dòng tồn có move; SKU chỉ đổi đang giữ thì không tăng, vì `version` là `reorderVersion` của ngưỡng (Q24);
- tính lại giá vốn khi nhập `on_hand` có giá; tồn trước khi nhập ≤ 0 thì giá vốn bằng giá nhập;
- kiểm theo thứ tự: đang giữ âm (lỗi lập trình 500) → chờ xử lý âm → "không làm tệ hơn" (`domain/stock.ts` `worsens`: chặn khi sau khi ghi bất biến vỡ **và** phần hụt `đang giữ − tồn thực` tăng; Q14). Hai lỗi sau là `InsufficientStock`. `forced` (bàn giao bắt buộc) bỏ bước cuối. `invariant_broken` luôn bằng "bất biến đang vỡ sau khi ghi";
- phát `inventory.stock_changed { variantId, onHand, reserved, available }` một lần cho mỗi SKU có move `on_hand` (giữ, nhả hàng cho kiện không phát; tạm khoá của phiếu kho đổi thì `service/documents.ts` phát). Payload là số tuyệt đối sau khi ghi: bên nghe đọc lại `availableOf`, không cộng dồn;
- SKU có move dương (tồn thực hoặc chờ xử lý tăng) mà đang lưu trữ thì gọi `restoreArchivedBySystem` của catalog: SKU về Ngừng nhập (#204, Documents/21 §17.3), trước bước xét ngưỡng;
- xét lại ngưỡng các SKU có tồn thực hoặc đang giữ đổi (`recheckThresholds`, Q15).

**Cảnh báo dưới ngưỡng** (V31, Documents/25 mục 7.5, `service/thresholds.ts`): dưới ngưỡng khi `có thể bán + đang về − còn thiếu cho đơn ≤ ngưỡng`, trừ SKU ngừng bán, lưu trữ. Chạm ngưỡng thì bật `alert_active` và phát `inventory.below_threshold` một lần; lên trên ngưỡng mới tắt. Xét lại khi ghi sổ, khi đặt ngưỡng, khi catalog đổi trạng thái kinh doanh SKU (consumer `inventory-variant-status` nghe `catalog.variant_status_changed`, `service/background.ts`, #204), và khi purchasing đổi đang về (đề nghị vào/ra Đã đặt, Nhận một phần; ghi sổ phiếu nhận; đóng thiếu). Đang về lấy qua `setIncomingSource` do `product/index.ts` nối. Giữ, nhả hàng cho kiện cũng xét lại (qua lõi).

Lõi không tự chống gọi lặp: bên gọi chặn bằng chuyển trạng thái chứng từ có điều kiện trong cùng giao dịch. Cổng theo kiện có thêm lưới riêng (mục dưới).

## Phiếu do hệ thống lập (`service/system-documents.ts`, `service/shipment.ts`, `service/returns.ts`)

| Loại | Số | Lập khi | Trạng thái |
|---|---|---|---|
| `shipment` | `XK-000001` | `ship` | `posted`; mỗi dòng kiện một dòng phiếu, `source_line_id` = id dòng kiện, giá = giá vốn bình quân lúc khoá; `note` "Bàn giao bắt buộc theo sàn" khi `forced` |
| `shipment_reversal` | `DX-000001` | `reverseShipment` | `posted`; dòng giá = bình quân giá các dòng xuất của SKU trong lượt; `note` = lý do |
| `return_inspection` | `KT-000001` | `receiveBack` | `draft`; dòng có `expected_qty`, `scanned_qty` (chưa chia bán lại/hỏng/trả NCC), giá vốn dòng kiện gốc nếu bên gọi đưa; chờ xử lý đã cộng theo số quét |

Mỗi loại một bộ đếm `doc_counters` (`docType` = tên loại). `created_at = clock_timestamp()` (giờ lúc chèn, sau khi khoá dòng tồn) vì **lượt đang xuất** của kiện (các phiếu `shipment` sau phiếu `shipment_reversal` gần nhất) sắp theo cột này. Mỗi phiếu ghi `state_transitions` (`stock_documents`, `null → posted|draft`). Thẻ kho của `XK`, `DX` trỏ `stock_document` + id dòng phiếu (`XK`: một dòng thẻ kho cho mỗi dòng kiện).

## Gọi vào

Mọi hàm chạy trong `withCompany` của bên gọi (`docs/superpowers/specs/2026-10-28-111-cong-ton-ghi-so-design.md`).
- `receiveGoods(receiptId, lines, actorId)`: phiếu nhận ghi sổ (#109); đạt vào tồn thực theo giá nhập, lỗi vào chờ xử lý (giá lưu trên thẻ kho, không vào giá vốn).
- `availableOf(variantIds)`: khả dụng của biến thể thuộc công ty; id lạ không có trong Map. Channel đẩy số này lên sàn.
- `countedOf(variantIds)` (#460, `repository/counted.ts`): tập SKU **đã có số tồn**: có thẻ `on_hand` tăng (trừ thẻ của phiếu `shipment_reversal`) hoặc nằm trên phiếu kiểm kê `stocktake` đã `posted` (kể cả đếm 0). Thẻ giảm do bàn giao bắt buộc không tính. Channel không đẩy tồn SKU chưa có số lên sàn, để không đè tồn có sẵn trên listing vừa ghép.
- `recheckThresholds(variantIds)`: purchasing gọi sau khi đang về đổi.
- `stockOf(variantIds)`: các con số và giá vốn (chưa có dòng tồn thì 0); purchasing lấy giá cho `add-line`.
- `nextDocNumber(docType)`: số kế tiếp từ `doc_counters` dùng chung cả module lớn `product`; bên gọi ghép tiền tố (`DN-000001`).
- Cổng tồn theo kiện (Documents/21 mục 11.1; `lines` là `{ variantId, quantity }[]` (`ship` thêm `packageLineId`), gộp theo SKU khi kiểm và đổi đang giữ; `quantity` không nguyên dương, SKU công ty khác là lỗi lập trình 500):
  - `reserve(packageId, lines)` → `{ reserved }`: nguyên kiện, mọi SKU đủ khả dụng thì giữ hết, thiếu một SKU thì không giữ gì. `lines` rỗng trả `true`.
  - `release(packageId, lines)`: trừ đang giữ; nhả quá số đang giữ thì 500 kèm mã kiện, không ghi gì.
  - `ship(packageId, lines: { variantId, quantity, packageLineId }[], { actorId, forced? })` → `{ documentId, number }`: phiếu `XK`, trừ tồn thực và đang giữ. Kiện chưa giữ đủ mà không `forced` thì 500 trước khi lấy số phiếu. `forced`: trừ tồn thực, không trừ đang giữ, được vỡ bất biến. Lưới gọi lặp theo `packageLineId` (Q12): trong lượt đang xuất, đúng tập dòng kiện của một phiếu thì trả phiếu đó; không dòng nào đã trừ thì lập phiếu mới (dòng ghép SKU sau trùng SKU, số với lần trước vẫn được trừ); lẫn dòng đã trừ với dòng mới, hoặc `packageLineId` lặp trong một lần gọi, thì 500.
  - `reverseShipment(packageId, lines, { actorId, reason })` → `{ documentId, number }`: đảo cả lượt đang xuất, cộng lại tồn thực và đang giữ; `lines` phải gồm đúng mọi SKU của lượt với đúng tổng đã xuất (`25` §8.3 không đảo một phần), lệch hay không còn lượt thì 500; `reason` sau khi trim khác rỗng, ≤ 500 ký tự.
  - `receiveBack({ type: 'package' | 'return_request' | 'unmatched_parcel', id }, lines: { variantId, expected, scanned }[], meta?)` → `{ documentId, number }` (đổi 11/11/2026, Documents#102, #103): phiếu `KT` nháp có sẵn số dự kiến, số quét từng dòng và **cộng chờ xử lý ngay theo số quét** (thẻ kho ngăn `quarantine`, nguồn là phiếu), tồn thực chưa đổi. Bên gọi gộp dòng nguồn với số quét trước khi gọi (món vắng `scanned = 0`, món ngoài nguồn `expected = 0`); kho không tự suy. `meta`: `actorId` (người quét, thành `created_by` của phiếu và `done_by` của thẻ kho), mã chứng từ nguồn, đơn, gian hàng, giá vốn dòng kiện gốc, `fromUnmatchedParcelId` (gắn kiện không khớp vào yêu cầu: chuyển phiếu của kiện sang nguồn yêu cầu, đặt lại dự kiến, không cộng lần hai). `unmatched_parcel`: dự kiến bằng số quét, nhận cả khi chưa món nào rõ SKU. Nguồn đã có phiếu thì trả phiếu đó, không cộng lần nữa. Mỗi nguồn tối đa một phiếu (unique một phần `stock_documents_return_inspection_source_uq`): lần gọi song song đụng unique thì lùi savepoint (không nhảy số, không cộng), trả phiếu của bên commit trước; giao dịch bên gọi vẫn dùng tiếp được.
- `stockArchiveBlockers(variantIds, { lock? })` (#204): câu lý do chặn lưu trữ SKU phần kho (tồn thực, đang giữ, chờ xử lý, phiếu kho `draft`/`pending`), catalog nhận qua `ctx` (`product/index.ts`). `lock` (thao tác lưu trữ) khoá dòng tồn bằng `lockLevel` (tạo dòng 0 nếu chưa có) theo `variantId` tăng dần, giữ tới hết giao dịch của catalog; không `lock` thì chỉ đọc, không tạo dòng.
- `minQtyOf(variantIds)` (#204, `service/stock.ts`): ngưỡng tồn cho nhãn độ hoàn thiện của catalog, Map đủ mọi id, chưa có dòng là null, không khoá, không tạo dòng. `stockInUse(variantIds)`: SKU có thẻ kho hoặc nằm trên phiếu kho ở mọi trạng thái (kể cả `actual_variant_id`), catalog không xoá hẳn sản phẩm có SKU này. `deleteStockLevels(variantIds)`: catalog xoá dòng tồn khi xoá hẳn sản phẩm chưa dùng. Ba hàm qua `ctx` ở `product/index.ts`.
- `detachShopStockDocuments({ shopId, shopName, orderIds, packageIds, returnRequestIds, parcelIds })` → `{ deleted, detached }` (**channel xoá gian hàng**, #398, chờ Bình duyệt): phiếu có `shop_id`, kiểm kê đầu kỳ `shop_setup` của gian hàng, phiếu theo kiện, yêu cầu trả, kiện trả lạc, hay `order_id` của đơn gian hàng; `draft`, `pending` xoá cả dòng, còn lại giữ, `shop_id` null, nối ghi chú `Gian hàng <tên> đã xoá`, `version` tăng. Không đụng tồn, thẻ kho. Phiếu nháp, chờ duyệt đã có thẻ kho trỏ tới (`KT` nháp: `receiveBack` cộng chờ xử lý lúc quét) thì 409 `shop_has_open_inspection` kèm `documents` (`{ id, number }`), không xoá gì: xoá phiếu sẽ để lại dòng thẻ kho trỏ chứng từ không còn (API thẻ kho 500, thẻ kho chỉ thêm nên không sửa được) và số chờ xử lý không còn phiếu để chia (review #398 C1).
- `createQuarantineWriteOff(source, lines, note, actorId)`: xuất huỷ nháp từ chờ xử lý (phiếu trả NCC bị huỷ, #210).
- `createOpeningStocktake(shopId, { actorId })` (Documents/21 mục 11.3, #245, #569): kiểm kê đầu kỳ nháp nguồn `shop_setup` cho channel (#198), mỗi SKU đang bán một dòng, `book_qty` = tồn thực lúc lập, số đếm để trống (`counted_qty` null); gọi lại hoặc gọi đua trả phiếu đang mở (`created: false`, unique `stock_documents_opening_uq`). Phiếu do hệ thống lập (`created_by` null, `actorId` ghi ở lịch sử); người gửi duyệt thành người lập. Không giới hạn số dòng khi sửa. Công ty chưa có SKU nào: phiếu rỗng ghi sổ ngay (`posted_by` null, lịch sử `draft → posted` do hệ thống) và phát `inventory.stocktake_posted` `lines: []` cùng giao dịch.

## Bên gọi cổng theo kiện phải làm

- Khoá kiện (`FOR UPDATE`) trước khi gọi. Thứ tự khoá: kiện → dòng tồn theo `variantId` → `doc_counters`.
- Chống gọi lặp `reserve`, `release` (Q11): chỉ gọi `reserve` cho dòng có `reserved_qty = 0`, đặt `reserved_qty = quantity` khi nhận `true`; `release` ngược lại. Inventory cộng trừ đúng số được truyền, không có sổ giữ hàng riêng.
- `ship` gọi đúng một lần theo `stock_deducted` (Q12); giá vốn dòng kiện đọc `stockOf(...).avgCost` ngay sau `ship` trong cùng giao dịch (Q16).
- Mỗi dòng của `ship` mang đúng id dòng kiện (`package_lines.id`); dòng ghép SKU sau (`25` §8.4 quy tắc 3) trừ bằng một lần `ship` riêng chỉ gồm các dòng đó.
- Sau `reverseShipment`, đặt lại `reserved_qty = quantity`, `stock_deducted = false` cho dòng được đảo: inventory đã cộng lại đang giữ, kể cả khi lượt đó là bàn giao bắt buộc (Q17). Quên thì đang giữ kẹt mãi, khả dụng thấp hơn thật.

## Phiếu kho có duyệt (`service/documents.ts`, #208)

- Bảng chuyển ở `domain/stock-document.ts` (chép FE `src/lib/machines/stockDocument.ts`): duyệt, từ chối cần người khác người lập (kiểm hàng về: người quét do `receiveBack` ghi qua `meta.actorId`, chưa có thì người gửi duyệt; kiểm kê đầu kỳ: người gửi duyệt), CEO hoặc công ty một người tự duyệt được (`self_approved`, nhãn trong lịch sử, nhật ký, báo cáo CEO).
- **Xác nhận tồn đầu kỳ** (Thành chốt 02/01/2027, `POST /documents/:id/confirm`, thao tác `confirm` `draft → posted`): chỉ phiếu `is_opening` (phiếu khác 409 `not_opening_stocktake`), cần cả `inventory.receipt.create` (route) và `inventory.document.approve`, và được tự duyệt; người bấm là người lập kiêm người duyệt, `self_approved`, lịch sử một dòng. Người không tự duyệt được vẫn `submit` rồi người khác `approve`.
- **Ngưỡng tồn khi ghi sổ phiếu đầu kỳ**: `confirm`, `approve` nhận `thresholds: { variantId, minQty, version }[]` (cần `inventory.reorder.manage`), ghi cùng giao dịch (`setOpeningThresholds`): khoá đủ dòng tồn, so `version`, ghi ngưỡng **trước** `post` (ghi sổ tăng `version`), xét cảnh báo **sau** `post` (trước đó tồn còn 0, báo oan). Ngưỡng lệch `version` không chặn ghi sổ, trả ở `thresholdErrors`. Dòng phiếu đầu kỳ trả `minQty`, `reorderVersion` đang đặt của SKU.
- Kiểm kê chụp tồn sổ của ngăn (`book_qty`) mỗi lần lưu; Δ = đếm − sổ. Số đếm chưa nhập là `null` (API `counted: null`, Δ = 0), `PUT` giữ null; gửi duyệt hoặc ghi sổ khi còn dòng null thì 422 `errors["lines.<i>.counted"]` (#569, 21 §18.6.2). Kiểm kê đầu kỳ (#569): dòng trả `platformStock` (tồn trên sàn ở gian hàng nguồn, `remoteStockByVariant` của channel tiêm qua `ctx.platformStockOf` ở `src/wiring.ts`, route gắn vào `Viewer`; chỉ tham khảo, không vào Δ; phiếu khác, biến thể không liên kết SKU sàn, hoặc test gọi thẳng service không có cổng thì null) và `countSource` (cột `count_source`, CHECK `stock_document_lines_count_source`: `manual`/`platform`, null khi chưa đếm). `PUT` nhận `countSource` từng dòng, BE chốt bằng `countSourceOf` (`domain/count-source.ts`): `platform` chỉ giữ khi số đếm bằng tồn sàn lúc ghi, còn lại `manual`; phiếu không phải đầu kỳ luôn null. Giữ sau khi ghi sổ. **Giá vốn đầu kỳ** (Thành chốt 03/12/2026, Documents/21 §15.2, 25 §7.1, `domain/opening-cost.ts`): dòng phiếu đầu kỳ có `unit_cost` (API `unitCost` số nguyên đồng); `createOpeningStocktake` điền sẵn bình quân hiện có nếu > 0; `PUT` nhận `unitCost` (`null` xoá, bỏ trường giữ giá đang lưu; người không có `inventory.cost.view` gửi gì cũng giữ giá đang lưu; phiếu khác bỏ qua). Gửi duyệt, ghi sổ khi dòng đếm > 0 thiếu giá thì 422 `errors["lines.<i>.unitCost"]` (dòng đếm 0 không cần). Chi tiết phiếu trả `costMissing` từng dòng (`isOpeningCostMissing` trên dòng đã lưu) cho **mọi** người xem, kể cả người thiếu `inventory.cost.view`, để FE khoá trước Gửi duyệt (Thành chốt 08/12/2026); phiếu khác `false`. Ghi sổ: Δ > 0 mang giá này vào lõi (tính lại bình quân như nhập hàng; tồn trước ≤ 0 thì bằng giá nhập), Δ ≤ 0 không đổi giá vốn; `setLineCosts` không đè giá đã nhập. Kiểm kê thường vẫn không đổi giá vốn. Duyệt kiểm kê được làm tồn âm (`applyMoves` `allowBreak`, 25 §7.1) và phát `inventory.stocktake_posted` (có `countedAt` là lúc lưu số đếm, `postedAt` trùng `posted_at`).
- Gửi duyệt xuất huỷ, chuyển chờ xử lý: thiếu khả dụng (hoặc chờ xử lý) thì 422 `stock_insufficient` theo dòng. Xuất huỷ chờ xử lý bị từ chối thì `needsDecision` tới khi `/decide` (nhập lại tồn, hoặc lập phiếu trả NCC nháp).
- Tạm khoá đổi (gửi duyệt giữ lại, từ chối nhả) thì phát `inventory.stock_changed` cho SKU của phiếu như khi tồn thực đổi (Documents/21 §11.1; `publishLockChanges`). Trạng thái phiếu đổi trước khi ghi sổ để số khả dụng lõi phát ra không còn trừ tạm khoá của chính phiếu.
- Kiểm hàng về: cả số quét đã ở chờ xử lý từ lúc nhận; sửa số quét trên phiếu nháp (`PUT`) đổi chờ xử lý đúng phần chênh; ghi sổ chuyển phần bán lại từ chờ xử lý sang tồn thực **theo giá vốn dòng kiện** (tính lại bình quân; dòng không có giá thì giữ bình quân), hỏng và trả NCC ở lại chờ xử lý, không cộng lần hai; chưa chia đủ số quét thì 422; hỏng sinh xuất huỷ nháp (nguồn là phiếu này), trả NCC sinh phiếu trả NCC nháp qua `setSupplierReturnPort` (purchasing import inventory nên nối ở `product/index.ts`); nguồn `return_request` thì phát `inventory.return_inspected`.
- Dòng phiếu chèn với `created_at` lệch từng mili giây để đọc đúng thứ tự nhập.

## Nhắc việc (#209)

`service/tasks.ts` (Documents/21 §14.2): `stock_document.approve` (phiếu `pending` trừ kiểm hàng hoàn, 24 giờ từ lần vào `pending` gần nhất qua `lastEntries`), `stock_document.inspection` (kiểm hàng hoàn `draft`/`pending`, xuất huỷ chờ xử lý bị từ chối chưa chọn cách xử lý như `needsDecision`; 24 giờ từ lúc lập).

## Quyền ở API (`api/routes.ts`)

`inventory.stock.view` xem tồn (lọc `belowMin`, `quarantine`, `negative` gộp AND; `summary` không theo lọc) và thẻ kho; `inventory.reorder.manage` đặt ngưỡng. `inventory.cost.view` thấy giá vốn, giá trị tồn, giá trên thẻ kho (đọc từ DB mỗi request, `getAccess(res)`). `inventory.receipt.create`, `inventory.document.approve` dành cho phiếu kho (mục 15.3).

## Giới hạn đã biết

- Danh sách tồn lọc và phân trang trong bộ nhớ sau `getVariants()` (D10): ổn tới khoảng 2000 biến thể.
- `stockValue` ra JSON là `number`: trên ~9×10^15 đồng thì mất chính xác.
- Thứ tự khoá chỉ đúng **trong một lần gọi** cổng. Bên gọi gọi cổng nhiều lần trong một giao dịch (một đơn nhiều kiện) có thể deadlock với giao dịch khác: đã giữ `doc_counters` sau `ship` kiện 1 rồi mới khoá SKU của kiện 2. PostgreSQL huỷ một bên (`40P01`, 500), việc nền chạy lại; nếu hay gặp thì bên gọi khoá đủ SKU của mọi kiện trước.
- Dòng `doc_counters` loại `shipment` khoá tới khi giao dịch commit: mọi `ship` trong một công ty xếp hàng ở đó (chấp nhận ở tải vài trăm kiện mỗi ngày). Nếu thành nút thắt thì cấp số bằng sequence riêng (chấp nhận nhảy số). Xem phiên đang chờ khoá: `select pid, wait_event_type, wait_event, now() - xact_start as age, left(query, 80) from pg_stat_activity where wait_event_type = 'Lock';` (chỉ đọc).
