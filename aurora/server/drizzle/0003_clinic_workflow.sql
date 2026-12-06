CREATE TYPE "public"."inventory_reason" AS ENUM('Stock In', 'Used', 'Adjustment', 'Expired');--> statement-breakpoint
CREATE TYPE "public"."plan_status" AS ENUM('Proposed', 'Approved', 'Declined', 'Completed');--> statement-breakpoint
CREATE TYPE "public"."tooth_condition" AS ENUM('Healthy', 'Caries', 'Missing', 'Filled', 'Crown', 'Fractured', 'Extracted', 'Root Canal', 'Impacted');--> statement-breakpoint
ALTER TYPE "public"."appointment_status" ADD VALUE 'Checked In';--> statement-breakpoint
ALTER TYPE "public"."appointment_status" ADD VALUE 'In Progress';--> statement-breakpoint
ALTER TYPE "public"."user_role" ADD VALUE 'receptionist';--> statement-breakpoint
ALTER TYPE "public"."user_role" ADD VALUE 'assistant';--> statement-breakpoint
CREATE TABLE "inventory_items" (
	"item_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "inventory_items_item_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"name" varchar(100) NOT NULL,
	"category" varchar(50) DEFAULT 'Supplies' NOT NULL,
	"unit" varchar(20) DEFAULT 'pcs' NOT NULL,
	"quantity" integer DEFAULT 0 NOT NULL,
	"reorder_level" integer DEFAULT 10 NOT NULL,
	"expiry_date" date,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inventory_transactions" (
	"txn_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "inventory_transactions_txn_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"item_id" integer NOT NULL,
	"change" integer NOT NULL,
	"quantity_after" integer NOT NULL,
	"reason" "inventory_reason" NOT NULL,
	"note" varchar(255),
	"user_id" integer,
	"record_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"notification_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "notifications_notification_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"user_id" integer NOT NULL,
	"message" varchar(255) NOT NULL,
	"link" varchar(255),
	"read_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "tooth_findings" (
	"finding_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "tooth_findings_finding_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"patient_id" integer NOT NULL,
	"tooth" integer NOT NULL,
	"condition" "tooth_condition" NOT NULL,
	"surfaces" varchar(5),
	"notes" varchar(255),
	"dentist_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "treatment_plan_items" (
	"item_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "treatment_plan_items_item_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"plan_id" integer NOT NULL,
	"service_id" integer NOT NULL,
	"tooth" integer,
	"price" numeric(8, 2) NOT NULL,
	"record_id" integer,
	"done_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "treatment_plans" (
	"plan_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "treatment_plans_plan_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"patient_id" integer NOT NULL,
	"dentist_id" integer,
	"diagnosis" text NOT NULL,
	"notes" text,
	"status" "plan_status" DEFAULT 'Proposed' NOT NULL,
	"decision_note" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "treatment_records" ALTER COLUMN "treatment" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reason" varchar(255);--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "patient_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "reminder_sent_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "appointments" ADD COLUMN "checked_in_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "chief_complaint" text;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "findings" text;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "consent_given" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "materials_used" text;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "post_op_notes" text;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "aftercare" text;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD COLUMN "follow_up_date" date;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "active" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_item_id_inventory_items_item_id_fk" FOREIGN KEY ("item_id") REFERENCES "public"."inventory_items"("item_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "inventory_transactions" ADD CONSTRAINT "inventory_transactions_record_id_treatment_records_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."treatment_records"("record_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tooth_findings" ADD CONSTRAINT "tooth_findings_patient_id_users_user_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tooth_findings" ADD CONSTRAINT "tooth_findings_dentist_id_dentists_dentist_id_fk" FOREIGN KEY ("dentist_id") REFERENCES "public"."dentists"("dentist_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_plan_items" ADD CONSTRAINT "treatment_plan_items_plan_id_treatment_plans_plan_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."treatment_plans"("plan_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_plan_items" ADD CONSTRAINT "treatment_plan_items_service_id_services_service_id_fk" FOREIGN KEY ("service_id") REFERENCES "public"."services"("service_id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_plan_items" ADD CONSTRAINT "treatment_plan_items_record_id_treatment_records_record_id_fk" FOREIGN KEY ("record_id") REFERENCES "public"."treatment_records"("record_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_plans" ADD CONSTRAINT "treatment_plans_patient_id_users_user_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_plans" ADD CONSTRAINT "treatment_plans_dentist_id_dentists_dentist_id_fk" FOREIGN KEY ("dentist_id") REFERENCES "public"."dentists"("dentist_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_inventory_transactions_item" ON "inventory_transactions" USING btree ("item_id");--> statement-breakpoint
CREATE INDEX "idx_notifications_user" ON "notifications" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "idx_tooth_findings_patient" ON "tooth_findings" USING btree ("patient_id","tooth");--> statement-breakpoint
CREATE INDEX "idx_treatment_plan_items_plan" ON "treatment_plan_items" USING btree ("plan_id");--> statement-breakpoint
CREATE INDEX "idx_treatment_plans_patient" ON "treatment_plans" USING btree ("patient_id");