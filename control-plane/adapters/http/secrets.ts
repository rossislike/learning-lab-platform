import { GetSecretValueCommand, SecretsManagerClient } from "@aws-sdk/client-secrets-manager";

const CACHE_TTL_MS = 5 * 60 * 1000;
/** How long a stale value is served before Secrets Manager is asked again after a failure. */
const STALE_RETRY_MS = 30 * 1000;

/** The secrets a runner may present: the current one and, during a rotation, the previous one. */
export type RunnerSecretsLoader = () => Promise<readonly string[]>;

type SecretsClient = Pick<SecretsManagerClient, "send">;

const nonEmpty = (values: unknown[]): string[] =>
  values.filter((value): value is string => typeof value === "string" && value.length > 0);

/**
 * A plain string, or JSON `{ runnerSharedSecret, previousRunnerSharedSecret? }`.
 * JSON without a usable `runnerSharedSecret` yields nothing (fail closed).
 */
export function parseRunnerSecrets(secretString: string | undefined): string[] {
  const raw = secretString?.trim();
  if (!raw) return [];
  if (!raw.startsWith("{")) return [raw];
  try {
    const parsed = JSON.parse(raw) as { runnerSharedSecret?: unknown; previousRunnerSharedSecret?: unknown };
    if (nonEmpty([parsed.runnerSharedSecret]).length === 0) return [];
    return nonEmpty([parsed.runnerSharedSecret, parsed.previousRunnerSharedSecret]);
  } catch {
    return [];
  }
}

/**
 * Loads the runner secrets from AWS Secrets Manager (`RUNNER_SECRET_ARN`) with
 * an in-memory cache, so secret values never live in Terraform state or Lambda
 * environment variables. While Secrets Manager fails, the last known value is
 * served. Without an ARN (local development, tests) the environment is used.
 */
export function createRunnerSecretsLoader({
  secretArn = process.env.RUNNER_SECRET_ARN,
  envSecret = process.env.RUNNER_SHARED_SECRET,
  previousEnvSecret = process.env.PREVIOUS_RUNNER_SHARED_SECRET,
  region = process.env.AWS_REGION,
  client,
  now = Date.now,
}: {
  secretArn?: string;
  envSecret?: string;
  previousEnvSecret?: string;
  region?: string;
  client?: SecretsClient;
  now?: () => number;
} = {}): RunnerSecretsLoader {
  if (!secretArn) return async () => nonEmpty([envSecret, previousEnvSecret]);

  const secretsManager = client ?? new SecretsManagerClient({ ...(region ? { region } : {}) });
  let cached: { secrets: readonly string[]; freshUntil: number } | null = null;

  return async () => {
    if (cached && now() < cached.freshUntil) return cached.secrets;
    try {
      const resp = await secretsManager.send(new GetSecretValueCommand({ SecretId: secretArn }));
      const secrets = parseRunnerSecrets(resp.SecretString);
      // An unusable value is not cached: it is picked up as soon as it is fixed.
      cached = secrets.length > 0 ? { secrets, freshUntil: now() + CACHE_TTL_MS } : null;
      return secrets;
    } catch (error) {
      if (!cached) throw error;
      console.warn("[control-plane] Secrets Manager unavailable; using the cached runner secret:", (error as Error)?.name);
      cached = { ...cached, freshUntil: now() + STALE_RETRY_MS };
      return cached.secrets;
    }
  };
}
