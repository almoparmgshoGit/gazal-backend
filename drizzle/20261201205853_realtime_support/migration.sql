CREATE TYPE "support_category" AS ENUM('booking', 'payment', 'account', 'provider', 'technical', 'other');--> statement-breakpoint
CREATE TYPE "support_role" AS ENUM('customer', 'provider', 'worker');--> statement-breakpoint
CREATE TYPE "support_sender_kind" AS ENUM('user', 'staff', 'system');--> statement-breakpoint
CREATE TYPE "support_status" AS ENUM('open', 'answered', 'closed');--> statement-breakpoint
CREATE TABLE "support_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"seq" integer GENERATED ALWAYS AS IDENTITY (sequence name "support_messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"ticket_id" uuid NOT NULL,
	"sender_user_id" uuid,
	"sender_kind" "support_sender_kind" NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "support_tickets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"number" integer GENERATED ALWAYS AS IDENTITY (sequence name "support_tickets_number_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1001 CACHE 1),
	"user_id" uuid NOT NULL,
	"role" "support_role" NOT NULL,
	"subject" text NOT NULL,
	"category" "support_category" NOT NULL,
	"booking_id" uuid,
	"status" "support_status" DEFAULT 'open'::"support_status" NOT NULL,
	"assigned_to_user_id" uuid,
	"last_message_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_message_preview" text DEFAULT '' NOT NULL,
	"last_user_seq" integer DEFAULT 0 NOT NULL,
	"last_staff_seq" integer DEFAULT 0 NOT NULL,
	"user_last_read_seq" integer DEFAULT 0 NOT NULL,
	"staff_last_read_seq" integer DEFAULT 0 NOT NULL,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "support_messages_ticket_seq_idx" ON "support_messages" ("ticket_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "support_tickets_number_uq" ON "support_tickets" ("number");--> statement-breakpoint
CREATE INDEX "support_tickets_user_idx" ON "support_tickets" ("user_id","last_message_at");--> statement-breakpoint
CREATE INDEX "support_tickets_status_idx" ON "support_tickets" ("status","last_message_at");--> statement-breakpoint
CREATE INDEX "support_tickets_assignee_idx" ON "support_tickets" ("assigned_to_user_id","status");--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_ticket_id_support_tickets_id_fkey" FOREIGN KEY ("ticket_id") REFERENCES "support_tickets"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "support_messages" ADD CONSTRAINT "support_messages_sender_user_id_users_id_fkey" FOREIGN KEY ("sender_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_booking_id_bookings_id_fkey" FOREIGN KEY ("booking_id") REFERENCES "bookings"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "support_tickets" ADD CONSTRAINT "support_tickets_assigned_to_user_id_users_id_fkey" FOREIGN KEY ("assigned_to_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
-- Realtime: booking changes are announced on the "gazal_realtime" channel by the database itself,
-- so every code path that changes a status (API, scheduler, payment webhook) is covered.
-- NOTIFY is delivered only when the transaction commits: a rolled-back change announces nothing.
CREATE OR REPLACE FUNCTION "realtime_booking_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW."status" IS DISTINCT FROM OLD."status" THEN
    PERFORM pg_notify('gazal_realtime', json_build_object('t', 'booking', 'bookingId', NEW."id")::text);
  END IF;
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "bookings_realtime" AFTER INSERT OR UPDATE OF "status" ON "bookings"
  FOR EACH ROW EXECUTE FUNCTION "realtime_booking_notify"();--> statement-breakpoint
CREATE OR REPLACE FUNCTION "realtime_assignment_notify"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('gazal_realtime', json_build_object('t', 'booking', 'bookingId', COALESCE(NEW."booking_id", OLD."booking_id"))::text);
  RETURN NULL;
END $$;--> statement-breakpoint
CREATE TRIGGER "booking_assignments_realtime" AFTER INSERT OR DELETE ON "booking_assignments"
  FOR EACH ROW EXECUTE FUNCTION "realtime_assignment_notify"();--> statement-breakpoint
-- Data: the starter customer-service role answers support.
UPDATE "admin_roles" SET "permissions" = array_cat("permissions", '{support.view,support.reply}'::text[])
  WHERE "name" = 'خدمة العملاء' AND NOT ('support.view' = ANY("permissions"));
