// Build-time configuration (Vite).
export const env = {
  apiUrl: (import.meta.env.VITE_API_URL as string | undefined)?.replace(/\/+$/, ""),
  appsyncEventsUrl: (import.meta.env.VITE_APPSYNC_EVENTS_URL as string | undefined)?.replace(/\/+$/, ""),
  appsyncHttpDomain: (import.meta.env.VITE_APPSYNC_HTTP_DOMAIN as string | undefined)?.replace(/\/+$/, ""),
  authMode: (import.meta.env.VITE_AUTH_MODE as string | undefined) ?? "disabled",
  cognitoDomain: (import.meta.env.VITE_COGNITO_DOMAIN as string | undefined)?.replace(/\/+$/, ""),
  cognitoClientId: import.meta.env.VITE_COGNITO_CLIENT_ID as string | undefined,
  cognitoRedirectUri: (import.meta.env.VITE_COGNITO_REDIRECT_URI as string | undefined)?.trim() || undefined,
  productSurface: (import.meta.env.VITE_PRODUCT_SURFACE as string | undefined) ?? "local",
  /** Shown in the header and used as the default learner label when auth is disabled. */
  defaultLearnerLabel: (import.meta.env.VITE_LEARNER_LABEL as string | undefined) ?? "learner",
};

export const authConfigured =
  env.authMode === "configured" && Boolean(env.cognitoDomain) && Boolean(env.cognitoClientId);
