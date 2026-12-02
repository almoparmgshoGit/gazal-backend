CREATE TYPE "booking_status" AS ENUM('pending', 'accepted', 'rejected', 'expired', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed', 'cancelled');--> statement-breakpoint
CREATE TYPE "entity_type" AS ENUM('freelance', 'company');--> statement-breakpoint
CREATE TYPE "file_purpose" AS ENUM('avatar', 'provider_cover', 'provider_gallery', 'provider_document', 'chat_attachment');--> statement-breakpoint
CREATE TYPE "ledger_status" AS ENUM('pending', 'settled', 'cancelled');--> statement-breakpoint
CREATE TYPE "ledger_type" AS ENUM('booking_credit', 'booking_reversal', 'payout');--> statement-breakpoint
CREATE TYPE "message_type" AS ENUM('text', 'system', 'voice', 'pdf', 'image', 'masked_phone');--> statement-breakpoint
CREATE TYPE "notification_role" AS ENUM('customer', 'provider', 'worker');--> statement-breakpoint
CREATE TYPE "otp_purpose" AS ENUM('register', 'login', 'reset_password');--> statement-breakpoint
CREATE TYPE "payment_method" AS ENUM('apple_pay', 'mada', 'card', 'tabby');--> statement-breakpoint
CREATE TYPE "payment_status" AS ENUM('initiated', 'succeeded', 'failed', 'refund_pending', 'refunded');--> statement-breakpoint
CREATE TYPE "payout_status" AS ENUM('requested', 'paid', 'failed');--> statement-breakpoint
CREATE TYPE "pricing_model" AS ENUM('packages', 'staff_capacity');--> statement-breakpoint
CREATE TYPE "provider_gender" AS ENUM('men', 'women', 'both');--> statement-breakpoint
CREATE TYPE "provider_status" AS ENUM('pending', 'approved', 'rejected', 'paused');--> statement-breakpoint
CREATE TYPE "sender_role" AS ENUM('customer', 'provider', 'worker', 'system');--> statement-breakpoint
CREATE TYPE "service_category" AS ENUM('photographers', 'qahwajis_men', 'qahwajis_women', 'party_shops', 'corners');--> statement-breakpoint
CREATE TYPE "team_member_status" AS ENUM('pending_invite', 'active', 'removed');--> statement-breakpoint
CREATE TYPE "user_status" AS ENUM('active', 'suspended');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"actor_user_id" uuid,
	"action" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_id" text,
	"metadata" jsonb DEFAULT '{}' NOT NULL,
	"ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "booking_assignments" (
	"booking_id" uuid,
	"team_member_id" uuid,
	CONSTRAINT "booking_assignments_pkey" PRIMARY KEY("booking_id","team_member_id")
);
--> statement-breakpoint
CREATE TABLE "bookings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"code" text NOT NULL,
	"customer_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"status" "booking_status" DEFAULT 'pending'::"booking_status" NOT NULL,
	"idempotency_key" text,
	"event_date" date NOT NULL,
	"start_time" text NOT NULL,
	"duration_hours" smallint NOT NULL,
	"venue_name" text NOT NULL,
	"district_name" text NOT NULL,
	"notes" text DEFAULT '' NOT NULL,
	"guest_count" integer,
	"gender" "provider_gender",
	"qahwaji_count" smallint DEFAULT 0 NOT NULL,
	"sabbab_count" smallint DEFAULT 0 NOT NULL,
	"package_id" uuid,
	"package_name" text,
	"add_ons" jsonb DEFAULT '[]' NOT NULL,
	"discount_code" text,
	"discount_amount" integer DEFAULT 0 NOT NULL,
	"subtotal" integer NOT NULL,
	"service_fee" integer NOT NULL,
	"vat_amount" integer NOT NULL,
	"total_amount" integer NOT NULL,
	"platform_commission" integer NOT NULL,
	"provider_net_payout" integer NOT NULL,
	"payment_method" "payment_method",
	"rejection_reason" text,
	"cancellation_reason" text,
	"cancelled_by" text,
	"response_deadline" timestamp with time zone NOT NULL,
	"payment_deadline" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"rejected_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	"on_the_way_at" timestamp with time zone,
	"arrived_at" timestamp with time zone,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"cancelled_at" timestamp with time zone,
	"expired_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"rated" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bookings_amounts_valid" CHECK ("subtotal" >= 0 AND "total_amount" >= 0 AND "discount_amount" >= 0 AND "provider_net_payout" >= 0)
);
--> statement-breakpoint
CREATE TABLE "discount_codes" (
	"code" text PRIMARY KEY,
	"amount" integer NOT NULL,
	"max_uses" integer NOT NULL,
	"used_count" integer DEFAULT 0 NOT NULL,
	"min_subtotal" integer DEFAULT 0 NOT NULL,
	"valid_from" timestamp with time zone,
	"valid_to" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discount_amount_pos" CHECK ("amount" > 0),
	CONSTRAINT "discount_usage_bounds" CHECK ("used_count" >= 0 AND "used_count" <= "max_uses")
);
--> statement-breakpoint
CREATE TABLE "discount_redemptions" (
	"code" text,
	"user_id" uuid,
	"booking_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "discount_redemptions_pkey" PRIMARY KEY("code","user_id")
);
--> statement-breakpoint
CREATE TABLE "favorites" (
	"user_id" uuid,
	"provider_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "favorites_pkey" PRIMARY KEY("user_id","provider_id")
);
--> statement-breakpoint
CREATE TABLE "files" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"owner_user_id" uuid NOT NULL,
	"purpose" "file_purpose" NOT NULL,
	"booking_id" uuid,
	"storage_key" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "message_reads" (
	"booking_id" uuid,
	"user_id" uuid,
	"last_read_seq" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "message_reads_pkey" PRIMARY KEY("booking_id","user_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"seq" integer GENERATED ALWAYS AS IDENTITY (sequence name "messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"booking_id" uuid NOT NULL,
	"sender_user_id" uuid,
	"sender_role" "sender_role" NOT NULL,
	"type" "message_type" NOT NULL,
	"body" text NOT NULL,
	"file_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"user_id" uuid NOT NULL,
	"role" "notification_role" NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"booking_id" uuid,
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "otp_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"phone" text NOT NULL,
	"purpose" "otp_purpose" NOT NULL,
	"code_hash" text NOT NULL,
	"delivered" boolean NOT NULL,
	"attempts" smallint DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"ticket_hash" text,
	"ticket_expires_at" timestamp with time zone,
	"ticket_used_at" timestamp with time zone,
	"request_ip" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"currency" text DEFAULT 'SAR' NOT NULL,
	"method" "payment_method" NOT NULL,
	"status" "payment_status" DEFAULT 'initiated'::"payment_status" NOT NULL,
	"gateway_ref" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payments_amount_pos" CHECK ("amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "payouts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" uuid NOT NULL,
	"amount" integer NOT NULL,
	"status" "payout_status" DEFAULT 'requested'::"payout_status" NOT NULL,
	"iban_last4" text NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payouts_amount_pos" CHECK ("amount" > 0)
);
--> statement-breakpoint
CREATE TABLE "platform_config" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"provider_response_minutes" smallint DEFAULT 5 NOT NULL,
	"customer_payment_minutes" smallint DEFAULT 7 NOT NULL,
	"max_customer_expired_payments" smallint DEFAULT 3 NOT NULL,
	"max_provider_rejections_30_days" smallint DEFAULT 2 NOT NULL,
	"commission_rate_bps" integer DEFAULT 1000 NOT NULL,
	"service_fee" integer DEFAULT 9000 NOT NULL,
	"vat_rate_bps" integer DEFAULT 1500 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_config_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "provider_add_ons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" uuid NOT NULL,
	"name" text NOT NULL,
	"quantity_label" text DEFAULT '' NOT NULL,
	"price" integer NOT NULL,
	"hidden_from_customer" boolean DEFAULT false NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "addons_price_nonneg" CHECK ("price" >= 0)
);
--> statement-breakpoint
CREATE TABLE "provider_busy_dates" (
	"provider_id" uuid,
	"date" date,
	CONSTRAINT "provider_busy_dates_pkey" PRIMARY KEY("provider_id","date")
);
--> statement-breakpoint
CREATE TABLE "provider_documents" (
	"provider_id" uuid,
	"file_id" uuid NOT NULL,
	"kind" text,
	CONSTRAINT "provider_documents_pkey" PRIMARY KEY("provider_id","kind")
);
--> statement-breakpoint
CREATE TABLE "provider_gallery" (
	"provider_id" uuid,
	"file_id" uuid,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	CONSTRAINT "provider_gallery_pkey" PRIMARY KEY("provider_id","file_id")
);
--> statement-breakpoint
CREATE TABLE "provider_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" uuid NOT NULL,
	"booking_id" uuid,
	"payout_id" uuid,
	"type" "ledger_type" NOT NULL,
	"amount" integer NOT NULL,
	"status" "ledger_status" NOT NULL,
	"description" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_packages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" uuid NOT NULL,
	"name" text NOT NULL,
	"hours" smallint NOT NULL,
	"price" integer NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "packages_price_pos" CHECK ("price" > 0 AND "hours" > 0)
);
--> statement-breakpoint
CREATE TABLE "provider_schedule" (
	"provider_id" uuid,
	"day_of_week" smallint,
	"enabled" boolean NOT NULL,
	"from_time" text NOT NULL,
	"to_time" text NOT NULL,
	CONSTRAINT "provider_schedule_pkey" PRIMARY KEY("provider_id","day_of_week")
);
--> statement-breakpoint
CREATE TABLE "providers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"owner_user_id" uuid NOT NULL,
	"status" "provider_status" DEFAULT 'pending'::"provider_status" NOT NULL,
	"category" "service_category" NOT NULL,
	"gender" "provider_gender" DEFAULT 'both'::"provider_gender" NOT NULL,
	"sub_categories" text[] DEFAULT '{}'::text[] NOT NULL,
	"display_name" text NOT NULL,
	"entity_type" "entity_type" NOT NULL,
	"legal_name_enc" text NOT NULL,
	"national_id_enc" text NOT NULL,
	"national_id_last4" text NOT NULL,
	"city" text NOT NULL,
	"bio" text DEFAULT '' NOT NULL,
	"cover_file_id" uuid,
	"pricing_model" "pricing_model" NOT NULL,
	"qahwaji_capacity" integer DEFAULT 0 NOT NULL,
	"qahwaji_unit_price" integer DEFAULT 0 NOT NULL,
	"sabbab_capacity" integer DEFAULT 0 NOT NULL,
	"sabbab_unit_price" integer DEFAULT 0 NOT NULL,
	"bank_name" text NOT NULL,
	"account_holder_name" text NOT NULL,
	"iban_enc" text NOT NULL,
	"iban_last4" text NOT NULL,
	"rating_sum" integer DEFAULT 0 NOT NULL,
	"rating_count" integer DEFAULT 0 NOT NULL,
	"available_balance" integer DEFAULT 0 NOT NULL,
	"pending_balance" integer DEFAULT 0 NOT NULL,
	"review_note" text,
	"approved_at" timestamp with time zone,
	"paused_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "providers_balances_nonneg" CHECK ("available_balance" >= 0 AND "pending_balance" >= 0)
);
--> statement-breakpoint
CREATE TABLE "refresh_tokens" (
	"id" text PRIMARY KEY,
	"family_id" text NOT NULL,
	"user_id" uuid NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"family_expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"claims" jsonb
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"booking_id" uuid NOT NULL,
	"provider_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"rating" smallint NOT NULL,
	"tags" text[] DEFAULT '{}'::text[] NOT NULL,
	"comment" text DEFAULT '' NOT NULL,
	"anonymous" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reviews_rating_range" CHECK ("rating" BETWEEN 1 AND 5)
);
--> statement-breakpoint
CREATE TABLE "revoked_token_families" (
	"family_id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "team_members" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"provider_id" uuid NOT NULL,
	"user_id" uuid,
	"phone" text NOT NULL,
	"name" text NOT NULL,
	"role_title" text NOT NULL,
	"status" "team_member_status" DEFAULT 'pending_invite'::"team_member_status" NOT NULL,
	"can_view_schedule_and_location" boolean DEFAULT true NOT NULL,
	"can_update_status" boolean DEFAULT true NOT NULL,
	"can_message_customer" boolean DEFAULT false NOT NULL,
	"can_view_financials" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"phone" text NOT NULL,
	"username" text NOT NULL,
	"email" text,
	"password_hash" text NOT NULL,
	"name" text NOT NULL,
	"full_name" text,
	"city" text,
	"district" text,
	"avatar_file_id" uuid,
	"is_admin" boolean DEFAULT false NOT NULL,
	"status" "user_status" DEFAULT 'active'::"user_status" NOT NULL,
	"expired_payment_count" integer DEFAULT 0 NOT NULL,
	"customer_paused_at" timestamp with time zone,
	"failed_login_count" integer DEFAULT 0 NOT NULL,
	"locked_until" timestamp with time zone,
	"password_changed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "webhook_events" (
	"id" text PRIMARY KEY,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "audit_created_idx" ON "audit_logs" ("created_at");--> statement-breakpoint
CREATE INDEX "audit_entity_idx" ON "audit_logs" ("entity_type","entity_id");--> statement-breakpoint
CREATE INDEX "assign_member_idx" ON "booking_assignments" ("team_member_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_code_uq" ON "bookings" ("code");--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_idem_uq" ON "bookings" ("customer_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "bookings_customer_idx" ON "bookings" ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "bookings_provider_idx" ON "bookings" ("provider_id","status","event_date");--> statement-breakpoint
CREATE INDEX "bookings_deadlines_idx" ON "bookings" ("status","response_deadline");--> statement-breakpoint
CREATE UNIQUE INDEX "bookings_provider_day_confirmed_uq" ON "bookings" ("provider_id","event_date") WHERE status IN ('accepted', 'paid', 'onTheWay', 'arrived', 'inProgress', 'completed');--> statement-breakpoint
CREATE UNIQUE INDEX "redemption_booking_uq" ON "discount_redemptions" ("booking_id");--> statement-breakpoint
CREATE UNIQUE INDEX "files_storage_key_uq" ON "files" ("storage_key");--> statement-breakpoint
CREATE INDEX "files_owner_idx" ON "files" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "messages_booking_seq_idx" ON "messages" ("booking_id","seq");--> statement-breakpoint
CREATE INDEX "notifications_user_idx" ON "notifications" ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "otp_phone_purpose_idx" ON "otp_codes" ("phone","purpose","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "otp_ticket_uq" ON "otp_codes" ("ticket_hash");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_gateway_ref_uq" ON "payments" ("gateway_ref");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_idem_uq" ON "payments" ("customer_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "payments_one_success_uq" ON "payments" ("booking_id") WHERE status IN ('succeeded', 'refund_pending', 'refunded');--> statement-breakpoint
CREATE INDEX "payouts_provider_idx" ON "payouts" ("provider_id","created_at");--> statement-breakpoint
CREATE INDEX "addons_provider_idx" ON "provider_add_ons" ("provider_id");--> statement-breakpoint
CREATE INDEX "ledger_provider_idx" ON "provider_ledger" ("provider_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "ledger_booking_type_uq" ON "provider_ledger" ("booking_id","type");--> statement-breakpoint
CREATE INDEX "packages_provider_idx" ON "provider_packages" ("provider_id");--> statement-breakpoint
CREATE UNIQUE INDEX "providers_owner_uq" ON "providers" ("owner_user_id");--> statement-breakpoint
CREATE INDEX "providers_listing_idx" ON "providers" ("status","category","city");--> statement-breakpoint
CREATE INDEX "refresh_tokens_user_idx" ON "refresh_tokens" ("user_id");--> statement-breakpoint
CREATE INDEX "refresh_tokens_family_idx" ON "refresh_tokens" ("family_id");--> statement-breakpoint
CREATE UNIQUE INDEX "reviews_booking_uq" ON "reviews" ("booking_id");--> statement-breakpoint
CREATE INDEX "reviews_provider_idx" ON "reviews" ("provider_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "team_provider_phone_uq" ON "team_members" ("provider_id","phone");--> statement-breakpoint
CREATE INDEX "team_user_idx" ON "team_members" ("user_id");--> statement-breakpoint
CREATE INDEX "team_phone_idx" ON "team_members" ("phone");--> statement-breakpoint
CREATE UNIQUE INDEX "users_phone_uq" ON "users" ("phone");--> statement-breakpoint
CREATE UNIQUE INDEX "users_username_uq" ON "users" ("username");--> statement-breakpoint
CREATE UNIQUE INDEX "users_email_uq" ON "users" ("email");--> statement-breakpoint
ALTER TABLE "booking_assignments" ADD CONSTRAINT "booking_assignments_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "booking_assignments" ADD CONSTRAINT "booking_assignments_team_member_id_team_members_id_fkey" FOREIGN KEY ("team_member_id") REFERENCES "team_members"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_customer_id_users_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "bookings" ADD CONSTRAINT "bookings_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "discount_redemptions" ADD CONSTRAINT "discount_redemptions_code_discount_codes_code_fkey" FOREIGN KEY ("code") REFERENCES "discount_codes"("code") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "discount_redemptions" ADD CONSTRAINT "discount_redemptions_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "discount_redemptions" ADD CONSTRAINT "discount_redemptions_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "favorites" ADD CONSTRAINT "favorites_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "favorites" ADD CONSTRAINT "favorites_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "files" ADD CONSTRAINT "files_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_reads" ADD CONSTRAINT "message_reads_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "message_reads" ADD CONSTRAINT "message_reads_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_user_id_users_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_file_id_files_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "payments" ADD CONSTRAINT "payments_customer_id_users_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "payouts" ADD CONSTRAINT "payouts_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "provider_add_ons" ADD CONSTRAINT "provider_add_ons_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_busy_dates" ADD CONSTRAINT "provider_busy_dates_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_documents" ADD CONSTRAINT "provider_documents_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_documents" ADD CONSTRAINT "provider_documents_file_id_files_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_gallery" ADD CONSTRAINT "provider_gallery_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_gallery" ADD CONSTRAINT "provider_gallery_file_id_files_id_fkey" FOREIGN KEY ("file_id") REFERENCES "files"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_ledger" ADD CONSTRAINT "provider_ledger_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_ledger" ADD CONSTRAINT "provider_ledger_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "provider_packages" ADD CONSTRAINT "provider_packages_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_schedule" ADD CONSTRAINT "provider_schedule_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_owner_user_id_users_id_fkey" FOREIGN KEY ("owner_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "refresh_tokens" ADD CONSTRAINT "refresh_tokens_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_customer_id_users_id_fkey" FOREIGN KEY ("customer_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_provider_id_providers_id_fkey" FOREIGN KEY ("provider_id") REFERENCES "providers"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "team_members" ADD CONSTRAINT "team_members_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE SET NULL;