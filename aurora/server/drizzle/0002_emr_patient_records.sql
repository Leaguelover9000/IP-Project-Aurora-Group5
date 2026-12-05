CREATE TABLE "patient_records" (
	"patient_id" integer PRIMARY KEY NOT NULL,
	"birth_date" date,
	"sex" varchar(10),
	"blood_type" varchar(5),
	"address" varchar(255),
	"emergency_contact_name" varchar(100),
	"emergency_contact_phone" varchar(20),
	"allergies" text,
	"medical_conditions" text,
	"medications" text,
	"notes" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "treatment_records" (
	"record_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "treatment_records_record_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"patient_id" integer NOT NULL,
	"appointment_id" integer,
	"dentist_id" integer,
	"visit_date" date NOT NULL,
	"teeth" varchar(100),
	"diagnosis" text NOT NULL,
	"treatment" text NOT NULL,
	"notes" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "patient_records" ADD CONSTRAINT "patient_records_patient_id_users_user_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD CONSTRAINT "treatment_records_patient_id_users_user_id_fk" FOREIGN KEY ("patient_id") REFERENCES "public"."users"("user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD CONSTRAINT "treatment_records_appointment_id_appointments_appointment_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("appointment_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "treatment_records" ADD CONSTRAINT "treatment_records_dentist_id_dentists_dentist_id_fk" FOREIGN KEY ("dentist_id") REFERENCES "public"."dentists"("dentist_id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_treatment_records_patient" ON "treatment_records" USING btree ("patient_id");