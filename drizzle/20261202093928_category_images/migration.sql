ALTER TYPE "file_purpose" ADD VALUE 'category_image';--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "image_file_id" uuid;--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_image_file_id_files_id_fkey" FOREIGN KEY ("image_file_id") REFERENCES "files"("id") ON DELETE SET NULL;