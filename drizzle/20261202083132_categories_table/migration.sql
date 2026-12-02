CREATE TABLE "categories" (
	"slug" text PRIMARY KEY,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"icon" text DEFAULT 'sparkles' NOT NULL,
	"sort_order" smallint DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "categories_slug_ck" CHECK ("slug" ~ '^[a-z][a-z0-9_]{1,39}$')
);
--> statement-breakpoint
-- Data: the five categories that were a fixed enum until now, same order as the app showed them.
INSERT INTO "categories" ("slug", "name", "icon", "sort_order") VALUES
  ('photographers', 'المصورين', 'camera', 10),
  ('qahwajis_men', 'القهوجيين', 'coffee', 20),
  ('qahwajis_women', 'القهوجيات', 'cup', 30),
  ('party_shops', 'محلات الحفلات', 'party', 40),
  ('corners', 'الكورنر', 'flower', 50);--> statement-breakpoint
ALTER TABLE "providers" ALTER COLUMN "category" SET DATA TYPE text USING "category"::text;--> statement-breakpoint
ALTER TABLE "discount_codes" ALTER COLUMN "categories" SET DATA TYPE text[] USING "categories"::text[];--> statement-breakpoint
CREATE UNIQUE INDEX "categories_name_uq" ON "categories" (lower("name"));--> statement-breakpoint
ALTER TABLE "providers" ADD CONSTRAINT "providers_category_categories_slug_fkey" FOREIGN KEY ("category") REFERENCES "categories"("slug") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
ALTER TABLE "services" ADD CONSTRAINT "services_category_categories_slug_fkey" FOREIGN KEY ("category") REFERENCES "categories"("slug") ON DELETE RESTRICT ON UPDATE CASCADE;--> statement-breakpoint
DROP TYPE "service_category";