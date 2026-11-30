CREATE TABLE "document_import_batches" (
	"id" uuid PRIMARY KEY NOT NULL,
	"entidad" text NOT NULL,
	"cambios" jsonb NOT NULL,
	"created_by" uuid,
	"created_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"undone_at" timestamp with time zone,
	"undone_by_name" text
);
--> statement-breakpoint
ALTER TABLE "document_import_batches" ADD CONSTRAINT "document_import_batches_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_import_batches_created_idx" ON "document_import_batches" USING btree ("created_at");