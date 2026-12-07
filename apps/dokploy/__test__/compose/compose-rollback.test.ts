import {
	buildRollbackComposeConfig,
	getBuiltServiceImages,
	getComposeConfigCommand,
	type ResolvedComposeConfig,
} from "@dokploy/server/utils/builders/compose-rollback";
import { describe, expect, it } from "vitest";

const config: ResolvedComposeConfig = {
	name: "shop-abc123",
	services: {
		api: {
			build: { context: "/etc/dokploy/compose/shop-abc123/code" },
			pull_policy: "build",
			environment: { NODE_ENV: "production" },
		},
		worker: {
			build: { context: "/etc/dokploy/compose/shop-abc123/code/worker" },
			image: "shop/worker:dev",
		},
		postgres: {
			image: "postgres:18.6",
			volumes: [{ type: "volume", source: "pg-data", target: "/data" }],
		},
	},
	volumes: { "pg-data": { name: "shop-abc123_pg-data" } },
};

describe("getBuiltServiceImages", () => {
	it("returns the image compose builds for each service with a build section", () => {
		expect(getBuiltServiceImages(config, "shop-abc123")).toEqual({
			api: "shop-abc123-api",
			worker: "shop/worker:dev",
		});
	});

	it("ignores services that only pull an image", () => {
		const images = getBuiltServiceImages(config, "shop-abc123");
		expect(images).not.toHaveProperty("postgres");
	});

	it("returns nothing when no service is built from source", () => {
		expect(
			getBuiltServiceImages(
				{ services: { redis: { image: "redis:8" } } },
				"cache",
			),
		).toEqual({});
	});
});

describe("buildRollbackComposeConfig", () => {
	const registryImages = {
		api: "registry.example.com/team/shop-abc123-api:v3",
		worker: "registry.example.com/team/shop-abc123-worker:v3",
	};
	const rollbackConfig = buildRollbackComposeConfig(config, registryImages);

	it("replaces the build section with the stored registry image", () => {
		expect(rollbackConfig.services?.api).toEqual({
			image: "registry.example.com/team/shop-abc123-api:v3",
			environment: { NODE_ENV: "production" },
		});
		expect(rollbackConfig.services?.worker).toEqual({
			image: "registry.example.com/team/shop-abc123-worker:v3",
		});
	});

	it("drops pull_policy: build so compose does not try to rebuild", () => {
		expect(rollbackConfig.services?.api).not.toHaveProperty("pull_policy");
	});

	it("keeps services without a stored image and top-level keys untouched", () => {
		expect(rollbackConfig.services?.postgres).toEqual(
			config.services?.postgres,
		);
		expect(rollbackConfig.volumes).toEqual(config.volumes);
		expect(rollbackConfig.name).toBe("shop-abc123");
	});

	it("does not mutate the original config", () => {
		expect(config.services?.api).toHaveProperty("build");
	});
});

describe("getComposeConfigCommand", () => {
	const base = {
		appName: "shop-abc123",
		serverId: null,
		sourceType: "github",
		composePath: "./deploy/docker-compose.yml",
		createEnvFile: true,
		mounts: [],
	};

	it("uses the same project, env file and compose path as the deploy", () => {
		const cmd = getComposeConfigCommand(base as any);
		expect(cmd).toMatch(/^cd \S+\/compose\/shop-abc123\/code /);
		expect(cmd).toContain("docker compose -p shop-abc123");
		expect(cmd).toContain("--env-file deploy/.env");
		expect(cmd).toContain("-f ./deploy/docker-compose.yml");
		expect(cmd).toContain("config --format json");
		expect(cmd).not.toContain("--project-directory");
	});

	it("pins the project directory when the compose has mounts", () => {
		const cmd = getComposeConfigCommand({
			...base,
			mounts: [{ mountId: "m1" }],
		} as any);
		expect(cmd).toMatch(/--project-directory \S+\/compose\/shop-abc123\/code /);
	});

	it("reads the root docker-compose.yml for raw sources and skips the env file when disabled", () => {
		const cmd = getComposeConfigCommand({
			...base,
			sourceType: "raw",
			createEnvFile: false,
		} as any);
		expect(cmd).toContain("-f docker-compose.yml");
		expect(cmd).not.toContain("--env-file");
	});
});
