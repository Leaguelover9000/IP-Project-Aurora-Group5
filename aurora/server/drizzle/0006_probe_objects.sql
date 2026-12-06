CREATE TYPE "public"."probe_outcome" AS ENUM('active', 'deleted', 'failed');--> statement-breakpoint
CREATE TABLE "probe_objects" (
	"probe_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "probe_objects_probe_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"integration" varchar(20) NOT NULL,
	"external_identity" text,
	"outcome" "probe_outcome" NOT NULL,
	"error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "idx_probe_objects_expires_at" ON "probe_objects" USING btree ("expires_at");