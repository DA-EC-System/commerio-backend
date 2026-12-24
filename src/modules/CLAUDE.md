# src/modules/

6 module lớn gồm 19 module con (`Documents/17` mục 2). Mỗi module lớn một schema PostgreSQL cùng tên (`Documents/19` D1); module con có đường dẫn `/api/v1/<con>`. `registry.ts` gộp mảng `<lớn>Modules` của 6 module lớn cho `app.ts`.

## Cấu trúc

```
<lớn>/
├─ index.ts        API công khai DUY NHẤT của module lớn: re-export index.ts của các module con, mảng <lớn>Modules
└─ <con>/
   ├─ index.ts     API của module con: ModuleDefinition, hàm cho module khác gọi, kiểu dữ liệu được phép lộ ra
   ├─ api/         routes, controller, schema Zod cho request/response. Chỉ lớp này biết Express
   ├─ service/     nghiệp vụ, mở transaction, gọi module khác qua index.ts
   ├─ domain/      entity, State Machine, luật thuần. Không I/O, không import lớp nào khác
   └─ repository/  schema.ts (bảng Drizzle trong pgSchema của module lớn) và các hàm truy vấn
```

Luồng gọi: `api` → `service` → (`domain`, `repository`). Lớp dưới không gọi ngược lên lớp trên. Repository lấy kết nối bằng `getDb()` để tự đi chung transaction của bên gọi.

Import giữa module (dependency-cruiser kiểm):
- Khác module lớn: chỉ import `modules/<lớn>/index.ts`.
- Cùng module lớn: import `index.ts` của module con kia (`../../payment/index.ts`), không import thẳng `service/`, `repository/`.
- Module con không import `index.ts` của module lớn chứa nó (thành vòng).
- Repository được join sang bảng của module con khác trong cùng module lớn (cùng schema); không join sang schema của module lớn khác. Khoá ngoại chỉ đặt trong một module con.

## Bảng module

| Module lớn | Module con | Dữ liệu | Ghi chú |
|---|---|---|---|
| `core` | `platform` | Công ty, phân hệ đang bật, khoá công ty | Các công ty dùng hệ thống |
| | `identity` | Mật khẩu băm, liên kết Google, refresh token | |
| | `staff` | Nhân viên, thư mời, khoá tài khoản | |
| | `access` | Vai trò có sẵn và tuỳ biến, quyền chi tiết | Mọi module kiểm quyền qua đây |
| | `audit` | Nhật ký thao tác | |
| | `files` | Thông tin tệp | Nội dung tệp ở SeaweedFS/S3 |
| | `notification` | Không có bảng | Đẩy thông báo qua `realtime`, không có `repository/schema.ts` |
| `product` | `catalog` | Danh mục, thuộc tính, sản phẩm, biến thể, quy tắc SKU | Đọc nhiều, sẽ có cache Redis |
| | `inventory` | Các con số tồn, thẻ kho, phiếu kho (kiểm kê, xuất huỷ, chuyển chờ xử lý, kiểm hàng về, xuất theo kiện), giá vốn, ngưỡng tồn | **Nơi duy nhất đổi số tồn** |
| | `purchasing` | Nhà cung cấp, đề nghị nhập, phiếu nhận, phiếu trả NCC | |
| `order` | `sales` | Đơn (4 trạng thái), kênh nguồn, hồ sơ khách hàng, yêu cầu trả | |
| | `fulfillment` | Kiện (giữ hàng, đóng gói, bàn giao, giao, hoàn), hàng trả không khớp, giá vốn theo đơn | Mỗi lần chuyển trạng thái ghi `core.state_transitions` |
| `finance` | `payment` | Mã thanh toán, giao dịch, cấu hình cổng | VNPay, MoMo, ZaloPay, VietQR, chỉ sandbox |
| | `finance` | Phiếu thu, hoá đơn nhà cung cấp, khoản thu chưa khớp, sổ tiền theo đơn, trạng thái tiền của đơn, đối soát, phiên bản cấu hình phí và thuế | Chứng từ đã ghi sổ không sửa, chỉ lập phiếu đảo; sổ tiền chỉ thêm |
| `channel` | `channel` | Gian hàng sàn, token, listing kiêm ghép SKU, lần tính giá theo sàn, dữ liệu gốc sàn | Chỉ đọc số tồn khả dụng, không đổi tồn |
| | `inbox` | Hội thoại, tin nhắn, nhãn, ghi chú | |
| `insight` | `report` | Không có bảng (`daily_channel_summary` xoá ở #333) | Số liệu Tổng quan gom thẳng sổ tiền qua `finance.getDailyLedgerFigures` mỗi lần gọi (#333, Documents/21 §21.5) |
| | `assistant` | Tài liệu nội bộ, vector | pgvector |
| | `onboarding` | Không có bảng | Checklist thiết lập ban đầu `GET /onboarding` (#461, #569: 8 mục bắt buộc, thêm `fee_config` và thuế trong `company_profile` 09/12/2026; `next`, `mustWizard`), `POST /onboarding/complete` đặt mốc `core.companies.onboarding_completed_at` qua cổng `markOnboardingCompleted` của core; đọc chéo core, product, channel, finance (`activeConfigState`) qua cổng công khai |

## Lớp module lớn: ai được gọi ai

Đồ thị gọi giữa module phải không vòng. Module lớn chỉ import `index.ts` của module lớn **cùng lớp hoặc lớp thấp hơn** (bảng dưới, trên xuống là thấp lên cao). `npm run depcruise` kiểm bằng hằng `LAYERS` trong `.dependency-cruiser.cjs`; đổi bảng này thì đổi cả hằng đó.

| Lớp | Module lớn |
|---|---|
| 1 | `core` (trong đó: `staff` gọi `access`, `access` không gọi `staff`) |
| 2 | `product` |
| 3 | `order` |
| 4 | `finance` (payment và finance đều đọc đơn của `sales`) |
| 5 | `channel`, `insight` |

Chỗ cần gọi ngược chiều có hai cách, cả hai đều qua `ModuleContext`: module con khai trường mình cần trong kiểu tham số của `router(ctx)`/`startBackground(ctx)`. Không dùng biến toàn cục kiểu `configure…`.
- **Khác module lớn** (vd finance cần tên gian hàng của channel): `src/wiring.ts` truyền hàm vào.
- **Cùng module lớn, import thẳng sẽ thành vòng** (webhook của payment giao cho finance): `index.ts` của module lớn bọc module con bằng `withContext` (`src/shared/module.ts`), xem `paymentContext` ở `finance/index.ts`.

## Router và quyền

`router` của module là hàm `(ctx: ModuleContext) => Router`; `app.ts` gắn tại `/api/v1/<tên>`. Mọi module đã có `api/routes.ts` và `api/openapi.ts` rỗng: thêm route vào đó, không cần sửa `index.ts`. Router của `access` và `staff` gắn dưới `/api/v1/identity` (`/identity/roles`, `/identity/permissions`, `/identity/staff`); `notification` chỉ có `openapi` (stream `/api/v1/notification/stream` do tiến trình realtime phục vụ).

```ts
router.post('/products', ctx.authorize('catalog.product.manage'), validate({ body: CreateProductBody }), async (_req, res) => {
  const { companyId } = getAuth(res);
  res.status(201).json(await withCompany(companyId!, () => createProduct(body(res))));
});
```

## Nhắc việc (`GET /api/v1/tasks`, Documents/21 §14.2, #209)

Module con khai nguồn nhắc ở `tasks` của `ModuleDefinition` (kiểu `TaskSource`, `src/shared/tasks.ts`): `kind`, `group`, `permission`, `refType`, `collect(now)` trả `TaskRow` (mốc, hạn, `severity` nếu không theo luật ≤ 25%). `app.ts` gom mọi nguồn vào `ctx.taskSources`; router `core/tasks` lọc theo quyền có hiệu lực, chạy mỗi nguồn trong một `withCompany` riêng, nguồn lỗi ghi log và vào `failedSources`, không làm hỏng cả lời gọi. Mốc lấy từ `core.state_transitions` thì dùng `lastEntries` (bỏ dòng `from = to`).

## Sự kiện giữa module

Phát bằng `publishEvent({ type, aggregateId, payload })` trong giao dịch nghiệp vụ, nghe bằng `registerConsumer(type, handler, { consumer })`, cả hai export từ `core/index.ts` (code ở `core/platform/`, thân do #38 viết). Danh mục loại sự kiện và schema Zod của payload ở `core/platform/domain/events.ts`; tiền trong payload là chuỗi thập phân. Topic `<KAFKA_TOPIC_PREFIX>.<module phát>`, key là `aggregateId`. Thêm loại sự kiện là sửa file dùng chung: PR riêng, báo bên nghe.

Việc nền của module (consumer, tra cứu định kỳ) khai ở `startBackground` của `ModuleDefinition`; `worker` gọi lúc khởi động và dừng khi tắt.

## Máy trạng thái (Documents/21 mục 14.1, #101)

Thực thể vòng đời khai bảng chuyển bằng `defineMachine([...])` (export từ `core/index.ts`, cùng trường với FE `src/lib/stateMachine.ts`) trong `domain/` của module. Thao tác `POST /<thực thể>/:id/<action>`:

1. `assertTransition(machine, current, action, { actor, record, reason, canSelfApprove, view })`: ném `invalid_transition` 409 (kèm `current` = `view` hoặc trạng thái), `forbidden` 403, `second_person_required` 409, mã của `guard` 409, `reason_required` 422; trả `{ to, selfApproved }`. `actor` = `{ accountId, permissions, enabledModules }` lấy nguyên từ `getAccess(res)`, khung tự bỏ quyền của phân hệ tắt; `actor` null khi hệ thống, sàn chuyển. `record.createdBy` là người mà bước cần người thứ hai phải khác, bên gọi tự nạp. Bước có `allowSelfApproval` (chỉ bảng có cột `self_approved`) thì truyền `canSelfApprove(accountId)` của `staff`.
2. Repository `UPDATE … WHERE id AND status = from AND version`, ghi `self_approved` nếu có; không trúng dòng thì đọc lại, 409.
3. `recordTransition({ entityType: '<tên bảng>', entityId, from, to, action, actorId, source?, reason?, selfApproved?, audit? })` trong cùng giao dịch. `selfApproved` lấy nguyên từ `assertTransition`: có `selfApproved` thì bắt buộc kèm `audit` (kiểu ép): `{ entityType: '<schema>.<bảng>', code: <số chứng từ> }` khi có số (ghi cả `after.code`), không có số thì `{ entityType, label: <tên đọc được> }`: lần tự duyệt ghi thêm một dòng nhật ký thao tác với `operation` = `action` và nhãn đó (#246, #352).
4. Chi tiết bản ghi trả `statusHistory: await getStatusHistory('<tên bảng>', id)` (`staff`) và nút hợp lệ bằng `availableActions`.

## Nhật ký thao tác

`recordAudit` (`core/index.ts`) bắt buộc `label`: tên người đọc được của đối tượng lúc ghi ("Họ tên (email)", số chứng từ, tên gian hàng, "<tên SP> · <SKU>"), không phải id hay tên bảng. `operation` tuỳ chọn: mã thao tác cụ thể khi `action` create/update/delete chưa nói đủ (`lock`, `change_roles`…), FE dịch ra chữ (#352, `Documents/21` M5).

## Thêm nghiệp vụ vào module

1. Khai bảng trong `repository/schema.ts` bằng `<tên>Schema.table(...)`, rồi `npm run db:generate`.
2. Viết `domain` và `service`, kèm unit test ở `test/unit/modules/<lớn>/<con>/...` (không đặt trong `src/`, xem `test/CLAUDE.md`).
3. Viết `api/` (router + Zod) trong `api/routes.ts` đã có sẵn; `app.ts` tự mount tại `/api/v1/<tên>`.
   Khai Swagger trong `api/openapi.ts` (đã gắn vào `openapi` của `ModuleDefinition`). Dùng **chính schema Zod** đã truyền cho `validate()`, đặt `.meta({ id: 'TenSchema' })` cho schema dùng lại; đường dẫn viết tương đối, giữ `:id` như Express:

   ```ts
   export function registerCatalogOpenApi(registry: OpenAPIRegistry) {
     registry.registerPath({
       method: 'get',
       path: '/products/:productId',
       summary: 'Xem một sản phẩm',
       request: { params: ProductParams },
       responses: {
         200: { description: 'Sản phẩm', content: { 'application/json': { schema: ProductSchema } } },
         404: problemResponse('Không tìm thấy sản phẩm'),
       },
     });
   }
   ```
4. Viết `CLAUDE.md` cho module: nghiệp vụ, bất biến, sự kiện phát và nghe, module nào gọi vào.
