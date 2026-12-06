CREATE TYPE "public"."provider_state" AS ENUM('pending', 'created', 'failed', 'deleted');--> statement-breakpoint
CREATE TABLE "provider_states" (
	"provider_state_id" integer PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "provider_states_provider_state_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"appointment_id" integer NOT NULL,
	"provider" varchar(50) NOT NULL,
	"external_identity" text,
	"state" "provider_state" NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_states" ADD CONSTRAINT "provider_states_appointment_id_appointments_appointment_id_fk" FOREIGN KEY ("appointment_id") REFERENCES "public"."appointments"("appointment_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idx_provider_states_appointment_provider" ON "provider_states" USING btree ("appointment_id","provider");