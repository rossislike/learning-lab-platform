// How the Docker-based checks start a container the way a session pod would.

/**
 * `docker run` arguments for a scenario with `workspace.user: root`: uid 0
 * without any capability, as runner/dispatcher/pod-spec.mjs sets it, so a
 * script that needs more fails here and not first in front of a learner.
 * Other scenarios run as the image's own user.
 */
export function rootContainerArgs(manifest) {
  if (manifest.workspace.user !== "root") return [];
  return [
    "--user", "0:0",
    "--cap-drop", "ALL",
    "--security-opt", "no-new-privileges",
    "-e", "HOME=/root",
    // A pod mounts empty, writable volumes here. The image's own workspace
    // belongs to the learner, and root without capabilities may not write to it.
    "--tmpfs", "/workspace:mode=1777",
    "--tmpfs", "/root:mode=1777",
  ];
}
