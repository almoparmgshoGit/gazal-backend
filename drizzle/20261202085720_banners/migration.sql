CREATE TYPE "banner_placement" AS ENUM('home_hero', 'home_secondary', 'category_top');--> statement-breakpoint
CREATE TYPE "banner_target" AS ENUM('none', 'provider', 'category', 'service', 'url');--> statement-breakpoint
ALTER TYPE "file_purpose" ADD VALUE 'banner';--> statement-breakpoint
CREATE TABLE "banners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
	"title" text NOT NULL,
	"subtitle" text DEFAULT '' NOT NULL,
	"image_file_id" uuid NOT NULL,
	"placement" "banner_placement" DEFAULT 'home_hero'::"banner_placement" NOT NULL,
	"category" text,
	"target_type" "banner_target" DEFAULT 'none'::"banner_target" NOT NULL,
	"target_id" text,
	"target_url" text,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"impressions" integer DEFAULT 0 NOT NULL,
	"clicks" integer DEFAULT 0 NOT NULL,
	"created_by" uuid,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "banners_window_ck" CHECK ("ends_at" IS NULL OR "starts_at" IS NULL OR "ends_at" > "starts_at"),
	CONSTRAINT "banners_target_ck" CHECK (("target_type" = 'none' AND "target_id" IS NULL AND "target_url" IS NULL) OR ("target_type" = 'url' AND "target_id" IS NULL AND "target_url" ~ '^https://') OR ("target_type" IN ('provider', 'category', 'service') AND "target_id" IS NOT NULL AND "target_url" IS NULL)),
	CONSTRAINT "banners_counters_ck" CHECK ("impressions" >= 0 AND "clicks" >= 0)
);
--> statement-breakpoint
CREATE INDEX "banners_placement_idx" ON "banners" ("placement","is_active","sort_order");--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_image_file_id_files_id_fkey" FOREIGN KEY ("image_file_id") REFERENCES "files"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_category_categories_slug_fkey" FOREIGN KEY ("category") REFERENCES "categories"("slug") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_created_by_users_id_fkey" FOREIGN KEY ("created_by") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_updated_by_users_id_fkey" FOREIGN KEY ("updated_by") REFERENCES "users"("id") ON DELETE SET NULL;