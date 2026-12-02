CREATE TYPE "maps_provider" AS ENUM('none', 'google', 'mapbox');--> statement-breakpoint
ALTER TYPE "otp_purpose" ADD VALUE 'auth';--> statement-breakpoint
CREATE TABLE "integration_settings" (
	"id" smallint PRIMARY KEY DEFAULT 1,
	"google_auth" jsonb DEFAULT '{}' NOT NULL,
	"maps_provider" "maps_provider" DEFAULT 'none'::"maps_provider" NOT NULL,
	"maps_public" jsonb DEFAULT '{}' NOT NULL,
	"maps_secrets_enc" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "integration_settings_singleton" CHECK ("id" = 1)
);
--> statement-breakpoint
CREATE TABLE "oauth_identities" (
	"provider" text,
	"subject" text,
	"user_id" uuid NOT NULL,
	"email" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_at" timestamp with time zone,
	CONSTRAINT "oauth_identities_pkey" PRIMARY KEY("provider","subject")
);
--> statement-breakpoint
CREATE TABLE "oauth_pending" (
	"token_hash" text PRIMARY KEY,
	"provider" text NOT NULL,
	"subject" text NOT NULL,
	"email" text,
	"name" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "profile_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "last_seen_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "password_hash" DROP NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "oauth_user_provider_uq" ON "oauth_identities" ("user_id","provider");--> statement-breakpoint
ALTER TABLE "oauth_identities" ADD CONSTRAINT "oauth_identities_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;