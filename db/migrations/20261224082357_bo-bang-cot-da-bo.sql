ALTER TABLE "channel"."webhook_events" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance"."payment_vouchers" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance"."sales_invoice_lines" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "finance"."sales_invoices" DISABLE ROW LEVEL SECURITY;--> statement-breakpoint
DROP TABLE "channel"."webhook_events" CASCADE;--> statement-breakpoint
DROP TABLE "finance"."payment_vouchers" CASCADE;--> statement-breakpoint
DROP TABLE "finance"."sales_invoice_lines" CASCADE;--> statement-breakpoint
DROP TABLE "finance"."sales_invoices" CASCADE;--> statement-breakpoint
ALTER TABLE "finance"."ledger_entries" DROP CONSTRAINT "ledger_entries_actual_replaces";--> statement-breakpoint
ALTER TABLE "finance"."ledger_entries" DROP CONSTRAINT "ledger_entries_replaces_entry_id_ledger_entries_id_fk";
--> statement-breakpoint
DROP INDEX "finance"."ledger_entries_replaces_uq";--> statement-breakpoint
ALTER TABLE "finance"."ledger_entries" DROP COLUMN "replaces_entry_id";--> statement-breakpoint
DROP TYPE "finance"."invoice_status";--> statement-breakpoint
DROP TYPE "finance"."voucher_purpose";