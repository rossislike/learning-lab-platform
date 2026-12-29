// Starts the local AWS-compatible control plane (HTTP + SSE) for `npm run dev:all`
// and `npm run control-plane:dev`. Secrets and sign-in settings that are not in
// the environment come from .env.local.

import { startLocalControlPlane } from "../control-plane/local/server.ts";
import { readEnvLocalValue } from "./env-local.mjs";
import { resolveLocalControlPlaneEnv } from "./local-control-plane-env.mjs";

const envLocal = new URL("../.env.local", import.meta.url);
const env = await resolveLocalControlPlaneEnv(process.env, (name) => readEnvLocalValue(name, envLocal));
const handle = await startLocalControlPlane({ env });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    void handle.close().finally(() => process.exit(0));
  });
}
