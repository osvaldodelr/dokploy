import type { CreateServiceOptions } from "dockerode";
import { eq } from "drizzle-orm";
import { quote } from "shell-quote";
import type { z } from "zod";
import { db } from "../db";
import {
	type createRollbackSchema,
	deployments as deploymentsSchema,
	rollbacks,
} from "../db/schema";
import {
	buildRollbackComposeConfig,
	getBuiltServiceImages,
	getComposeConfigCommand,
	getComposeRollbackPaths,
	type ResolvedComposeConfig,
} from "../utils/builders/compose-rollback";
import { getRegistryTag } from "../utils/cluster/upload";
import {
	encodeBase64,
	generateBindMounts,
	generateConfigContainer,
	generateVolumeMounts,
	prepareEnvironmentVariables,
} from "../utils/docker/utils";
import { execAsync, execAsyncRemote } from "../utils/process/execAsync";
import { getRemoteDocker } from "../utils/servers/remote-docker";
import { withResolvedVaultRefs } from "../utils/vault";
import { type Application, findApplicationById } from "./application";
import { findComposeById } from "./compose";
import { findDeploymentById } from "./deployment";
import type { Environment } from "./environment";
import type { Mount } from "./mount";
import { resolveServiceNetworks } from "./network";
import type { Port } from "./port";
import type { Project } from "./project";
import {
	dockerLogin,
	findRegistryByIdWithCredentials,
	type Registry,
	safeDockerLoginCommand,
} from "./registry";
import {
	calculateServiceResources,
	enforceComposeResourceLimits,
} from "./resource-limit-profile";

type ComposeWithRelations = Awaited<ReturnType<typeof findComposeById>>;

const runCommand = (serverId: string | null | undefined, command: string) =>
	serverId ? execAsyncRemote(serverId, command) : execAsync(command);

export const createRollback = async (
	input: z.infer<typeof createRollbackSchema>,
) => {
	return await db.transaction(async (tx) => {
		const { fullContext, ...other } = input;
		const rollback = await tx
			.insert(rollbacks)
			.values(other)
			.returning()
			.then((res) => res[0]);

		if (!rollback) {
			throw new Error("Failed to create rollback");
		}

		const tagImage = `${input.appName}:v${rollback.version}`;
		const deployment = await findDeploymentById(rollback.deploymentId);

		if (!deployment?.applicationId) {
			throw new Error("Deployment not found");
		}

		const {
			deployments: _,
			bitbucket,
			github,
			gitlab,
			gitea,
			azureDevops,
			...rest
		} = await findApplicationById(deployment.applicationId);

		const registry = rest.registryId
			? await findRegistryByIdWithCredentials(rest.registryId)
			: rest.registry;
		const buildRegistry = rest.buildRegistryId
			? await findRegistryByIdWithCredentials(rest.buildRegistryId)
			: rest.buildRegistry;
		const rollbackRegistry = rest.rollbackRegistryId
			? await findRegistryByIdWithCredentials(rest.rollbackRegistryId)
			: rest.rollbackRegistry;

		const fullContextWithCredentials = {
			...rest,
			registry,
			buildRegistry,
			rollbackRegistry,
		};

		await tx
			.update(rollbacks)
			.set({
				image: tagImage,
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				fullContext: fullContextWithCredentials as any,
			})
			.where(eq(rollbacks.rollbackId, rollback.rollbackId));

		// Update the deployment to reference this rollback
		await tx
			.update(deploymentsSchema)
			.set({
				rollbackId: rollback.rollbackId,
			})
			.where(eq(deploymentsSchema.deploymentId, rollback.deploymentId));

		const updatedRollback = await tx.query.rollbacks.findFirst({
			where: eq(rollbacks.rollbackId, rollback.rollbackId),
		});

		return updatedRollback;
	});
};

export const findRollbackById = async (rollbackId: string) => {
	const result = await db.query.rollbacks.findFirst({
		where: eq(rollbacks.rollbackId, rollbackId),
		with: {
			deployment: true,
		},
	});

	if (!result) {
		throw new Error("Rollback not found");
	}

	return result;
};

const deleteRollbackImage = async (image: string, serverId?: string | null) => {
	const command = `docker image rm ${image} --force`;

	if (serverId) {
		await execAsyncRemote(serverId, command);
	} else {
		await execAsync(command);
	}
};

export const removeRollbackById = async (rollbackId: string) => {
	const rollback = await findRollbackById(rollbackId);

	if (!rollback) {
		throw new Error("Rollback not found");
	}

	if (rollback.composeImages) {
		try {
			const deployment = await findDeploymentById(rollback.deploymentId);

			if (!deployment?.composeId) {
				throw new Error("Deployment not found");
			}

			const compose = await findComposeById(deployment.composeId);
			const images = Object.values(rollback.composeImages);
			if (images.length > 0) {
				// The local tag may already be gone (e.g. after a cache cleanup); that must not keep the row around.
				await runCommand(
					compose.serverId,
					`docker image rm --force ${quote(images)} >/dev/null 2>&1 || true`,
				);
			}

			await db.delete(rollbacks).where(eq(rollbacks.rollbackId, rollbackId));
		} catch (error) {
			console.error(error);
		}
	} else if (rollback?.image) {
		try {
			const deployment = await findDeploymentById(rollback.deploymentId);

			if (!deployment?.applicationId) {
				throw new Error("Deployment not found");
			}

			const application = await findApplicationById(deployment.applicationId);
			await deleteRollbackImage(rollback.image, application.serverId);

			await db
				.delete(rollbacks)
				.where(eq(rollbacks.rollbackId, rollbackId))
				.returning()
				.then((res) => res[0]);
		} catch (error) {
			console.error(error);
		}
	}

	return rollback;
};

export const rollback = async (rollbackId: string) => {
	const result = await findRollbackById(rollbackId);

	const deployment = await findDeploymentById(result.deploymentId);

	if (deployment?.composeId) {
		const compose = await findComposeById(deployment.composeId);
		await rollbackCompose(compose, result);
		return;
	}

	if (!deployment?.applicationId) {
		throw new Error("Deployment not found");
	}

	const application = await findApplicationById(deployment.applicationId);

	if (!result.fullContext) {
		throw new Error("Rollback context not found");
	}
	await rollbackApplication(
		application.appName,
		result.image || "",
		application.serverId,
		application,
		result.fullContext,
	);
};

const rollbackApplication = async (
	appName: string,
	image: string,
	serverId: string | null | undefined,
	live: Pick<
		Application,
		| "resourceLimitsOverride"
		| "memoryLimit"
		| "memoryReservation"
		| "cpuLimit"
		| "cpuReservation"
	>,
	fullContext?: Application & {
		environment: Environment & {
			project: Project;
		};
		mounts: Mount[];
		ports: Port[];
		rollbackRegistry?: Registry | null;
	},
) => {
	if (!fullContext) {
		throw new Error("Full context is required for rollback");
	}

	const resolvedContext = await withResolvedVaultRefs(fullContext);

	const rollbackRegistry = resolvedContext.rollbackRegistry ?? undefined;

	// Ensure Docker daemon is authenticated with the rollback registry
	// before updating the swarm service. The authconfig in CreateServiceOptions
	// alone is not sufficient — Docker Swarm also relies on the daemon's
	// cached credentials (~/.docker/config.json) to distribute auth to nodes.
	if (rollbackRegistry) {
		await dockerLogin(
			rollbackRegistry.registryUrl,
			rollbackRegistry.username,
			rollbackRegistry.password,
			serverId,
		);
	}

	const docker = await getRemoteDocker(serverId);

	const { env, mounts, command, ports } = resolvedContext;

	// A locked service keeps its live limits, not the ones in the snapshot.
	const resources = await calculateServiceResources(
		{
			...resolvedContext,
			...(live.resourceLimitsOverride && {
				memoryLimit: live.memoryLimit,
				memoryReservation: live.memoryReservation,
				cpuLimit: live.cpuLimit,
				cpuReservation: live.cpuReservation,
			}),
			serverId: serverId ?? null,
			resourceLimitsOverride: live.resourceLimitsOverride,
		},
		"application",
	);

	const volumesMount = generateVolumeMounts(mounts);

	const resolvedNetworks = await resolveServiceNetworks(
		resolvedContext as Parameters<typeof resolveServiceNetworks>[0],
	);

	const {
		HealthCheck,
		RestartPolicy,
		Placement,
		Labels,
		Mode,
		RollbackConfig,
		UpdateConfig,
		Ulimits,
		LogDriver,
	} = generateConfigContainer(
		resolvedContext as Parameters<typeof generateConfigContainer>[0],
	);

	const bindsMount = generateBindMounts(mounts);
	const envVariables = prepareEnvironmentVariables(
		env,
		resolvedContext.environment.project.env,
		resolvedContext.environment.env,
	);

	let rollbackImage = image;
	if (rollbackRegistry) {
		rollbackImage = getRegistryTag(rollbackRegistry, image);
	}

	const settings: CreateServiceOptions = {
		authconfig: {
			password: rollbackRegistry?.password || "",
			username: rollbackRegistry?.username || "",
			serveraddress: rollbackRegistry?.registryUrl || "",
		},
		Name: appName,
		TaskTemplate: {
			ContainerSpec: {
				HealthCheck,
				Image: rollbackImage,
				Env: envVariables,
				Mounts: [...volumesMount, ...bindsMount],
				...(command
					? {
							Command: ["/bin/sh"],
							Args: ["-c", command],
						}
					: {}),
				...(Ulimits && { Ulimits }),
				Labels,
			},
			...(LogDriver && { LogDriver }),
			Networks: resolvedNetworks,
			RestartPolicy,
			Placement,
			Resources: {
				...resources,
			},
		},
		Mode,
		RollbackConfig,
		EndpointSpec: {
			Ports: ports.map((port) => ({
				PublishMode: port.publishMode,
				Protocol: port.protocol,
				TargetPort: port.targetPort,
				PublishedPort: port.publishedPort,
			})),
		},
		UpdateConfig,
	};

	try {
		const service = docker.getService(appName);
		const inspect = await service.inspect();

		await service.update({
			version: Number.parseInt(inspect.Version.Index),
			...settings,
			TaskTemplate: {
				...settings.TaskTemplate,
				ForceUpdate: inspect.Spec.TaskTemplate.ForceUpdate + 1,
			},
		});
	} catch (error) {
		console.error(error);
		await docker.createService(settings);
	}
};

export const createComposeRollback = async (
	compose: ComposeWithRelations,
	deployment: { deploymentId: string; logPath: string },
) => {
	if (
		!compose.rollbackActive ||
		!compose.rollbackRegistryId ||
		compose.composeType !== "docker-compose"
	) {
		return;
	}

	const log = (command: string) =>
		runCommand(
			compose.serverId,
			`(${command}) >> ${quote([deployment.logPath])} 2>&1`,
		);

	const registry = await findRegistryByIdWithCredentials(
		compose.rollbackRegistryId,
	);
	const { stdout } = await runCommand(
		compose.serverId,
		getComposeConfigCommand(compose),
	);
	const config = JSON.parse(stdout) as ResolvedComposeConfig;
	const builtImages = getBuiltServiceImages(config, compose.appName);

	if (Object.keys(builtImages).length === 0) {
		await log(
			`echo "🔄 [Rollbacks] No service is built from source, nothing to store"`,
		);
		return;
	}

	const rollback = await db
		.insert(rollbacks)
		.values({ deploymentId: deployment.deploymentId })
		.returning()
		.then((res) => res[0]);

	if (!rollback) {
		throw new Error("Failed to create rollback");
	}

	const registryImages = Object.fromEntries(
		Object.keys(builtImages).map((serviceName) => [
			serviceName,
			getRegistryTag(
				registry,
				`${compose.appName}-${serviceName}:v${rollback.version}`,
			),
		]),
	);

	try {
		const pushCommands = Object.entries(builtImages).flatMap(
			([serviceName, localImage]) => {
				const registryImage = registryImages[serviceName] as string;
				return [
					`echo ${quote([`📦 ${serviceName} -> ${registryImage}`])}`,
					`docker tag ${quote([localImage])} ${quote([registryImage])}`,
					`docker push ${quote([registryImage])}`,
				];
			},
		);
		await log(
			[
				"set -e",
				`echo "🔄 [Enabled Rollback Registry]"`,
				safeDockerLoginCommand(
					registry.registryUrl,
					registry.username,
					registry.password,
				),
				...pushCommands,
				`echo "✅ Rollback images stored (v${rollback.version})"`,
			].join("\n"),
		);

		await db
			.update(rollbacks)
			.set({
				composeImages: registryImages,
				composeSnapshot: JSON.stringify(
					buildRollbackComposeConfig(config, registryImages),
				),
			})
			.where(eq(rollbacks.rollbackId, rollback.rollbackId));

		await db
			.update(deploymentsSchema)
			.set({ rollbackId: rollback.rollbackId })
			.where(eq(deploymentsSchema.deploymentId, deployment.deploymentId));
	} catch (error) {
		await db
			.delete(rollbacks)
			.where(eq(rollbacks.rollbackId, rollback.rollbackId));
		throw error;
	}
};

const rollbackCompose = async (
	compose: ComposeWithRelations,
	rollback: Awaited<ReturnType<typeof findRollbackById>>,
) => {
	if (!rollback.composeSnapshot || !rollback.composeImages) {
		throw new Error("Rollback snapshot not found");
	}

	const { rollbackDir, rollbackFile } = getComposeRollbackPaths(compose);
	const registry = compose.rollbackRegistryId
		? await findRegistryByIdWithCredentials(compose.rollbackRegistryId)
		: null;

	// The snapshot is already fully resolved (absolute paths, interpolated env),
	// so it runs from its own directory: a .env left in the code directory by a
	// newer deployment must not be picked up again.
	const command = [
		"set -e",
		registry
			? safeDockerLoginCommand(
					registry.registryUrl,
					registry.username,
					registry.password,
				)
			: "",
		`mkdir -p ${quote([rollbackDir])}`,
		`echo ${quote([encodeBase64(rollback.composeSnapshot)])} | base64 -d > ${quote([rollbackFile])}`,
		`env -i PATH="$PATH" HOME="$HOME" docker compose -p ${quote([compose.appName])} -f ${quote([rollbackFile])} up -d --no-build --remove-orphans`,
		compose.isolatedDeployment
			? `docker network connect ${quote([compose.appName])} $(docker ps --filter "name=dokploy-traefik" -q) >/dev/null 2>&1 || true`
			: "",
	]
		.filter(Boolean)
		.join("\n");

	try {
		await runCommand(compose.serverId, command);
	} catch (error) {
		// A failed `up` can leave some containers running; cap them before failing.
		await enforceComposeResourceLimits(compose).catch(() => undefined);
		throw error;
	}
	await enforceComposeResourceLimits(compose);
};
