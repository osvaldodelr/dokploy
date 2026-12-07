ALTER TABLE "compose" ADD COLUMN "rollbackActive" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "compose" ADD COLUMN "rollbackRegistryId" text;--> statement-breakpoint
ALTER TABLE "rollback" ADD COLUMN "composeImages" jsonb;--> statement-breakpoint
ALTER TABLE "rollback" ADD COLUMN "composeSnapshot" text;--> statement-breakpoint
ALTER TABLE "compose" ADD CONSTRAINT "compose_rollbackRegistryId_registry_registryId_fk" FOREIGN KEY ("rollbackRegistryId") REFERENCES "public"."registry"("registryId") ON DELETE set null ON UPDATE no action;