import { dirname, join } from "node:path";
import { paths } from "@dokploy/server/constants";
import { quote } from "shell-quote";
import type { ComposeNested } from "./compose";

type ComposeService = {
	image?: string;
	build?: unknown;
	pull_policy?: string;
	[key: string]: unknown;
};

export type ResolvedComposeConfig = {
	name?: string;
	services?: Record<string, ComposeService>;
	[key: string]: unknown;
};

export const getComposeRollbackPaths = (
	compose: Pick<ComposeNested, "appName" | "serverId">,
) => {
	const { COMPOSE_PATH } = paths(!!compose.serverId);
	const projectPath = join(COMPOSE_PATH, compose.appName, "code");
	const rollbackDir = join(COMPOSE_PATH, compose.appName, "rollback");
	return {
		projectPath,
		rollbackDir,
		rollbackFile: join(rollbackDir, "docker-compose.rollback.json"),
	};
};

/**
 * Prints the compose file exactly as `docker compose up` sees it during a deploy
 * (same project name, env file and project directory), so the snapshot matches
 * what is actually running.
 */
export const getComposeConfigCommand = (compose: ComposeNested) => {
	const { projectPath } = getComposeRollbackPaths(compose);
	const path =
		compose.sourceType === "raw" ? "docker-compose.yml" : compose.composePath;
	const projectDirectoryFlag =
		compose.mounts.length > 0
			? `--project-directory ${quote([projectPath])} `
			: "";
	const envFileFlag = compose.createEnvFile
		? `--env-file ${quote([join(dirname(compose.composePath || "docker-compose.yml"), ".env")])} `
		: "";

	return `cd ${quote([projectPath])} && env -i PATH="$PATH" HOME="$HOME" docker compose -p ${quote([compose.appName])} ${projectDirectoryFlag}${envFileFlag}-f ${quote([path])} config --format json`;
};

/**
 * Returns the local image of every service that compose builds itself.
 * Services that only pull an image (databases, caches...) are left out: their
 * tag is already pinned in the snapshot and can be pulled again.
 */
export const getBuiltServiceImages = (
	config: ResolvedComposeConfig,
	projectName: string,
) => {
	const images: Record<string, string> = {};
	for (const [serviceName, service] of Object.entries(config.services ?? {})) {
		if (!service?.build) continue;
		images[serviceName] = service.image || `${projectName}-${serviceName}`;
	}
	return images;
};

export const buildRollbackComposeConfig = (
	config: ResolvedComposeConfig,
	registryImages: Record<string, string>,
): ResolvedComposeConfig => {
	const services: Record<string, ComposeService> = {};
	for (const [serviceName, service] of Object.entries(config.services ?? {})) {
		const registryImage = registryImages[serviceName];
		if (!registryImage) {
			services[serviceName] = service;
			continue;
		}
		const { build: _build, pull_policy: _pullPolicy, ...rest } = service;
		services[serviceName] = { ...rest, image: registryImage };
	}
	return { ...config, services };
};
