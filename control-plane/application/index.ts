import { summarizeExerciseTimes, type ExerciseTimes } from "../domain/exerciseTimes.ts";
import type { Clock, ControlPlaneRepository, EventPublisher } from "../ports/repository.ts";
import { learnerOwnerKey, type RequestContext } from "./access.ts";
import { createCatalogService } from "./catalogService.ts";
import { createRunnersService } from "./runnersService.ts";
import { createScenarioArtifactsService } from "./scenarioArtifactsService.ts";
import { createSessionsService, type SessionsConfig } from "./sessionsService.ts";
import { createStepsService } from "./stepsService.ts";
import { createUsersService } from "./usersService.ts";
import { createWorkspaceAccessService } from "./workspaceAccessService.ts";

export type ControlPlaneConfig = SessionsConfig;

export function readControlPlaneConfig(env: Record<string, string | undefined> = process.env): ControlPlaneConfig {
  const hostedRaw = env.HOSTED_ENVIRONMENT;
  const hostedEnvironment = hostedRaw === "dev" ? "dev" : "local";
  const parsedMax = Number.parseInt(env.MAX_ACTIVE_SESSIONS ?? "", 10);
  return {
    allowUnauthenticatedLocalMode: env.ALLOW_UNAUTHENTICATED_LOCAL_MODE === "true",
    hostedEnvironment,
    runnerSharedSecret: env.RUNNER_SHARED_SECRET,
    previousRunnerSharedSecret: env.PREVIOUS_RUNNER_SHARED_SECRET,
    maxActiveSessions: Number.isFinite(parsedMax) && parsedMax > 0 ? parsedMax : 5,
  };
}

export function createControlPlane({
  repo,
  config,
  clock = { now: () => Date.now() },
  publisher,
}: {
  repo: ControlPlaneRepository;
  config: ControlPlaneConfig;
  clock?: Clock;
  publisher?: EventPublisher;
}) {
  const users = createUsersService({ repo, clock, config });
  const catalog = createCatalogService({ repo, clock, config, publisher });
  const scenarioArtifacts = createScenarioArtifactsService({
    repo,
    clock,
    hostedEnvironment: () => config.hostedEnvironment,
  });
  const runners = createRunnersService({ repo, clock, config, publisher });
  const sessions = createSessionsService({ repo, clock, config, publisher });
  const steps = createStepsService({ repo, clock, config, publisher });
  const workspaceAccess = createWorkspaceAccessService({ repo, clock, config });

  const progress = {
    async completedLabs(ctx: RequestContext): Promise<string[]> {
      const ownerKey = learnerOwnerKey(ctx, config);
      return await repo.listCompletedLabIds(ownerKey);
    },
    /** The learner's own fastest and average time, for every exercise they completed. */
    async exerciseTimes(ctx: RequestContext): Promise<ExerciseTimes[]> {
      const ownerKey = learnerOwnerKey(ctx, config);
      return summarizeExerciseTimes(await repo.listExerciseTimes(ownerKey));
    },
  };

  return {
    users,
    areas: {
      list: catalog.listAreas,
      getBySlug: catalog.getAreaBySlug,
    },
    labs: {
      list: catalog.listLabs,
      listByArea: catalog.listLabsByArea,
      getBySlug: catalog.getLabBySlug,
      get: catalog.getLab,
      seedScenarios: catalog.seedScenarios,
      seedCatalogInternal: catalog.seedCatalogInternal,
    },
    progress,
    runners,
    scenarioArtifacts,
    sessions,
    steps,
    workspaceAccess,
  };
}

export type ControlPlane = ReturnType<typeof createControlPlane>;
