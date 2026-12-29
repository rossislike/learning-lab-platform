import { ConflictError, NotFoundError, ValidationError } from "../domain/errors.ts";
import { generateSortableId } from "../domain/ids.ts";
import {
  assertScenarioArtifactApproval,
  configuredHostedEnvironment,
  planScenarioArtifactApproval,
  type ScenarioRuntimeContract,
} from "../domain/scenarioArtifactPolicy.ts";
import type { Clock, ControlPlaneRepository } from "../ports/repository.ts";

const MAX_APPROVE_ATTEMPTS = 3;

export function createScenarioArtifactsService({
  repo,
  clock,
  hostedEnvironment,
}: {
  repo: ControlPlaneRepository;
  clock: Clock;
  hostedEnvironment?: () => "local" | "dev";
}) {
  return {
    async approve(args: {
      artifactKey: string;
      artifactSha256: string;
      artifactSizeBytes: number;
      environment: "dev";
      manifestKey: string;
      manifestSha256: string;
      slug: string;
      sourceManifestSha256: string;
      runtime: ScenarioRuntimeContract;
      schemaVersion: number;
    }): Promise<string> {
      assertScenarioArtifactApproval(args);
      const configuredEnvironment = hostedEnvironment ? hostedEnvironment() : configuredHostedEnvironment();
      if (args.environment !== configuredEnvironment) {
        throw new ValidationError("Artifact approval environment does not match deployment");
      }
      const lab = await repo.getLabBySlug(args.slug);
      if (!lab) throw new NotFoundError(`Scenario does not exist: ${args.slug}`);
      if (lab.status !== "active") {
        throw new ValidationError(`Scenario is not active: ${args.slug}`);
      }

      // Another approval can land between the read and the write; plan again from
      // what it left, so there is never more than one active approval.
      for (let attempt = 1; attempt <= MAX_APPROVE_ATTEMPTS; attempt += 1) {
        const timestamp = clock.now();
        const activeApprovals = await repo.listActiveApprovals(lab._id, args.environment);
        const plan = planScenarioArtifactApproval(activeApprovals, args);
        if (plan.unchangedId) return plan.unchangedId;

        const approvalId = generateSortableId(timestamp);
        const replaced = await repo.replaceActiveApprovals({
          supersedeIds: plan.supersedeIds,
          labId: lab._id,
          environment: args.environment,
          timestamp,
          newApproval: {
            ...args,
            _id: approvalId,
            labId: lab._id,
            status: "active",
            approvedAt: timestamp,
          },
        });
        if (replaced) return approvalId;
      }
      throw new ConflictError(`Approvals of ${args.slug} keep changing concurrently; try again`);
    },
  };
}
