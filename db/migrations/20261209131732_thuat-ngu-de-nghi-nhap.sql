-- Đổi "đơn đặt hàng nhập" thành "đề nghị nhập hàng" trong mô tả hai quyền nhập hàng (FE#512, theo Documents/29 mục 2). Chỉ đổi description, không đổi mã quyền. Khớp access/domain/catalog.ts.
UPDATE "core"."permissions" SET "description" = 'Quản lý NCC; lập, gửi, rút đề nghị nhập hàng; chốt đặt với NCC; ghi nhận NCC giao thiếu' WHERE "code" = 'purchasing.request.manage';
--> statement-breakpoint
UPDATE "core"."permissions" SET "description" = 'Duyệt, yêu cầu sửa, từ chối, đóng đề nghị thiếu hàng, huỷ đề nghị nhập hàng; duyệt, huỷ phiếu trả hàng NCC' WHERE "code" = 'purchasing.request.approve';
