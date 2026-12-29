// The environment of the local control plane: the process environment, with
// the values below falling back to `.env.local`.

const FROM_ENV_LOCAL = [
  "RUNNER_SHARED_SECRET",
  "VITE_AUTH_MODE",
  "ALLOW_UNAUTHENTICATED_LOCAL_MODE",
  "COGNITO_USER_POOL_ID",
  "COGNITO_CLIENT_ID",
  "VITE_COGNITO_CLIENT_ID",
];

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

  // The dashboard signs learners in, so the server has to verify who they are.
  if (env.VITE_AUTH_MODE === "configured") {
    env.ALLOW_UNAUTHENTICATED_LOCAL_MODE ??= "false";
    const missing = ["COGNITO_USER_POOL_ID", "COGNITO_CLIENT_ID"].filter((name) => !env[name]);
    if (missing.length > 0) {
      throw new Error(`VITE_AUTH_MODE=configured needs ${missing.join(" and ")} (.env.local or the environment)`);
    }
  }
  return env;
}
