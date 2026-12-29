import { lazy } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { CognitoAuthProvider } from "./lib/cognitoAuth";
import { useCognitoAuth } from "./lib/cognitoAuthContext";
import { ControlPlaneProvider } from "./lib/controlPlaneClient";
import { env } from "./lib/env";
import { Layout } from "./components/Layout";
import { AreasPage } from "./pages/AreasPage";
import { AreaPage } from "./pages/AreaPage";
import { AuthCallbackPage } from "./pages/AuthCallbackPage";
import { SetupPage } from "./pages/SetupPage";

// The catalog loads without the terminal and markdown code, which only a scenario needs.
const ScenarioPage = lazy(() => import("./pages/ScenarioPage").then((page) => ({ default: page.ScenarioPage })));
const AdminPage = lazy(() => import("./pages/AdminPage").then((page) => ({ default: page.AdminPage })));

function Router() {
  return (
    <BrowserRouter>
      <Routes>
        <Route element={<Layout />}>
          <Route index element={<AreasPage />} />
          <Route path="auth/callback" element={<AuthCallbackPage />} />
          <Route path="admin" element={<AdminPage />} />
          <Route path=":area" element={<AreaPage />} />
          <Route path=":area/:slug" element={<ScenarioPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

function AuthenticatedControlPlane({ apiUrl }: { apiUrl: string }) {
  const { accessToken, idToken, user } = useCognitoAuth();
  return (
    <ControlPlaneProvider
      apiUrl={apiUrl}
      accessToken={accessToken}
      idToken={idToken}
      userId={user?.id ?? null}
      userGroups={user?.groups}
      appsyncEventsUrl={env.appsyncEventsUrl}
      appsyncHttpDomain={env.appsyncHttpDomain}
    >
      <Router />
    </ControlPlaneProvider>
  );
}

export function App() {
  if (!env.apiUrl) {
    return (
      <SetupPage problem="VITE_API_URL is not set. Run `npm run dev:all` or set VITE_API_URL in .env.local." />
    );
  }
  if (env.authMode === "configured") {
    if (!env.cognitoDomain || !env.cognitoClientId) {
      return (
        <SetupPage problem="VITE_AUTH_MODE=configured requires VITE_COGNITO_DOMAIN and VITE_COGNITO_CLIENT_ID." />
      );
    }
    return (
      <CognitoAuthProvider>
        <AuthenticatedControlPlane apiUrl={env.apiUrl} />
      </CognitoAuthProvider>
    );
  }
  return (
    <ControlPlaneProvider apiUrl={env.apiUrl}>
      <Router />
    </ControlPlaneProvider>
  );
}
