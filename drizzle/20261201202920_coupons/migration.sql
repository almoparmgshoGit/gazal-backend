CREATE TYPE "discount_audience" AS ENUM('public', 'private');--> statement-breakpoint
CREATE TYPE "discount_kind" AS ENUM('fixed', 'percent');--> statement-breakpoint
ALTER TYPE "notification_role" ADD VALUE 'admin';--> statement-breakpoint
CREATE TABLE "coupon_grants" (
	"code" text,
	"user_id" uuid,
	"granted_by" uuid,
	"note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "coupon_grants_pkey" PRIMARY KEY("code","user_id")
);
--> statement-breakpoint
CREATE TABLE "notification_broadcasts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"sent_by_user_id" uuid,
	"audiences" "notification_role"[] NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"recipients" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "push_tokens" (
	"token" text PRIMARY KEY,
	"user_id" uuid NOT NULL,
	"platform" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "discount_codes" DROP CONSTRAINT "discount_amount_pos";--> statement-breakpoint
DROP INDEX "redemption_booking_uq";--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "title" text;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "description" text;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "kind" "discount_kind" DEFAULT 'fixed'::"discount_kind" NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "percent_bps" integer;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "max_discount" integer;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "audience" "discount_audience" DEFAULT 'public'::"discount_audience" NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "show_in_wallet" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "first_booking_only" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "categories" "service_category"[];--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "per_user_limit" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "created_by" uuid;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD COLUMN "updated_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "broadcast_id" uuid;--> statement-breakpoint
ALTER TABLE "notifications" ADD COLUMN "pushed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "discount_redemptions" DROP CONSTRAINT "discount_redemptions_pkey";--> statement-breakpoint
ALTER TABLE "discount_redemptions" ADD PRIMARY KEY ("booking_id");--> statement-breakpoint
ALTER TABLE "discount_codes" ALTER COLUMN "amount" SET DEFAULT 0;--> statement-breakpoint
CREATE INDEX "coupon_grants_user_idx" ON "coupon_grants" ("user_id");--> statement-breakpoint
CREATE INDEX "redemption_code_user_idx" ON "discount_redemptions" ("code","user_id");--> statement-breakpoint
CREATE INDEX "notifications_unpushed_idx" ON "notifications" ("created_at") WHERE "pushed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "notifications_broadcast_idx" ON "notifications" ("broadcast_id");--> statement-breakpoint
CREATE INDEX "push_tokens_user_idx" ON "push_tokens" ("user_id");--> statement-breakpoint
ALTER TABLE "coupon_grants" ADD CONSTRAINT "coupon_grants_code_discount_codes_code_fkey" FOREIGN KEY ("code") REFERENCES "discount_codes"("code") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "coupon_grants" ADD CONSTRAINT "coupon_grants_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "coupon_grants" ADD CONSTRAINT "coupon_grants_granted_by_users_id_fkey" FOREIGN KEY ("granted_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD CONSTRAINT "discount_codes_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "notification_broadcasts" ADD CONSTRAINT "notification_broadcasts_sent_by_user_id_users_id_fkey" FOREIGN KEY ("sent_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "push_tokens" ADD CONSTRAINT "push_tokens_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "discount_codes" ADD CONSTRAINT "discount_value_valid" CHECK (("kind" = 'fixed' AND "amount" > 0) OR ("kind" = 'percent' AND "percent_bps" BETWEEN 1 AND 10000));--> statement-breakpoint
ALTER TABLE "discount_codes" ADD CONSTRAINT "discount_max_discount_pos" CHECK ("max_discount" IS NULL OR "max_discount" > 0);--> statement-breakpoint
ALTER TABLE "discount_codes" ADD CONSTRAINT "discount_per_user_limit" CHECK ("per_user_limit" >= 1);