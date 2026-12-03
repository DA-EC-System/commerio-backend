-- Nhân viên kho xem giá vốn để nhập giá vốn đầu kỳ khi kiểm kê đầu kỳ (Documents/21 K3, K12; Thành chốt 03/12/2026).
-- Khớp access/domain/catalog.ts.
INSERT INTO "core"."role_permissions" ("role_id", "permission_code") VALUES
  ('00000000-0000-4000-8000-000000000004', 'inventory.cost.view')
ON CONFLICT DO NOTHING;
