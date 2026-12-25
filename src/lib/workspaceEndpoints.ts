import { createEndpointMemory } from "./endpointMemory";
import { logoutEndpoint } from "./gateway";

/** The workspace hosts this browser holds cookies for (one per page load). */
export const workspaceEndpoints = createEndpointMemory({ storage: () => localStorage, logout: logoutEndpoint });
