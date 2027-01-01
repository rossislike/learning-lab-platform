// The environment of the local control plane: the process environment, with
// the values below falling back to `.env.local`.

const FROM_ENV_LOCAL = [
  "RUNNER_SHARED_SECRET",
  "HOSTED_ENVIRONMENT",
  "VITE_AUTH_MODE",
  "COGNITO_USER_POOL_ID",
  "COGNITO_CLIENT_ID",
  "VITE_COGNITO_CLIENT_ID",
];
const AUTH_MODES = ["disabled", "configured"];

/**
 * @param {Record<string, string | undefined>} processEnv
 * @param {(name: string) => Promise<string | undefined>} readLocal reads one value of `.env.local`
 */
export async function resolveLocalControlPlaneEnv(processEnv, readLocal) {
  const env = { ...processEnv };
  for (const name of FROM_ENV_LOCAL) {
    env[name] = processEnv[name] || (await readLocal(name)) || undefined;
  }
  env.COGNITO_CLIENT_ID ??= env.VITE_COGNITO_CLIENT_ID;

  // A typo must not quietly turn sign-in off.
  const authMode = env.VITE_AUTH_MODE ?? "disabled";
  if (!AUTH_MODES.includes(authMode)) {
    throw new Error(
      `VITE_AUTH_MODE must be ${AUTH_MODES.join(" or ")}, not ${JSON.stringify(authMode)} (comments go on their own line in .env.local)`,
    );
  }
  const signIn = authMode === "configured";

  // `??`, not `||`: a blank value is a choice, and the server reads it as false.
  const unauthenticated = processEnv.ALLOW_UNAUTHENTICATED_LOCAL_MODE ?? (await readLocal("ALLOW_UNAUTHENTICATED_LOCAL_MODE"));
  env.ALLOW_UNAUTHENTICATED_LOCAL_MODE =
    unauthenticated ?? (signIn || env.HOSTED_ENVIRONMENT === "dev" ? "false" : "true");

  // The dashboard signs learners in, so the server has to verify who they are.
  if (signIn) {
    if (unauthenticated === "true") {
      throw new Error("VITE_AUTH_MODE=configured contradicts ALLOW_UNAUTHENTICATED_LOCAL_MODE=true: remove one of them");
    }
    const missing = ["COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID"].filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(`VITE_AUTH_MODE=configured needs ${missing.join(" and ")} (.env.local or the environment)`);
    }
  }
  return env;
}
