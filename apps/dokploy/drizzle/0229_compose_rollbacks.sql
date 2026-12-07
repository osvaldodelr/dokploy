ALTER TABLE "compose" ADD COLUMN IF NOT EXISTS "rollbackActive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "compose" ADD COLUMN IF NOT EXISTS "rollbackRegistryId" text;--> statement-breakpoint
ALTER TABLE "rollback" ADD COLUMN IF NOT EXISTS "composeImages" jsonb;--> statement-breakpoint
ALTER TABLE "rollback" ADD COLUMN IF NOT EXISTS "composeSnapshot" text;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "compose" ADD CONSTRAINT "compose_rollbackRegistryId_registry_registryId_fk" FOREIGN KEY ("rollbackRegistryId") REFERENCES "public"."registry"("registryId") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
