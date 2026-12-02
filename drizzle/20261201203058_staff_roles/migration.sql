CREATE TABLE "admin_roles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"name" text NOT NULL,
	"description" text,
	"color" text DEFAULT 'amber' NOT NULL,
	"permissions" text[] DEFAULT '{}'::text[] NOT NULL,
	"is_owner" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "admin_role_id" uuid;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "job_title" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "staff_since" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "admin_roles_name_uq" ON "admin_roles" (lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "admin_roles_single_owner_uq" ON "admin_roles" ("is_owner") WHERE "is_owner";--> statement-breakpoint
CREATE INDEX "users_admin_role_idx" ON "users" ("admin_role_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_admin_role_id_admin_roles_id_fkey" FOREIGN KEY ("admin_role_id") REFERENCES "admin_roles"("id") ON DELETE RESTRICT;--> statement-breakpoint
-- Data: the owner role, starter roles, and every existing admin becomes an owner (they had full access before).
INSERT INTO "admin_roles" ("name", "description", "color", "permissions", "is_owner") VALUES
  ('مالك المنصة', 'صلاحيات كاملة على كل أقسام لوحة التحكم، ولا يمكن تعديلها أو حذفها', 'ink', '{}', true),
  ('مدير العمليات', 'متابعة الحجوزات ومقدّمي الخدمة وطلبات الانضمام', 'amber', '{overview.view,bookings.view,bookings.manage,providers.view,providers.manage,applications.review,teams.view,customers.view,reviews.view,reviews.manage}', false),
  ('خدمة العملاء', 'الرد على العملاء ومتابعة حجوزاتهم', 'info', '{bookings.view,customers.view,customers.manage,reviews.view}', false),
  ('المحاسب', 'المدفوعات والتسويات والاسترداد وأكواد الخصم', 'success', '{overview.view,finance.view,finance.payouts,finance.refunds,discounts.view}', false);--> statement-breakpoint
UPDATE "users" SET "admin_role_id" = (SELECT "id" FROM "admin_roles" WHERE "is_owner"), "staff_since" = "created_at" WHERE "is_admin";--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_staff_role_ck" CHECK ("is_admin" = ("admin_role_id" IS NOT NULL));
