import { lazy } from "react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router";
import { ClerkProvider, useAuth } from "@clerk/react";
import { ConvexProvider } from "convex/react";
import { ConvexProviderWithClerk } from "convex/react-clerk";
import { convex } from "./lib/convexClient";
import { env } from "./lib/env";
import { Layout } from "./components/Layout";
import { AreasPage } from "./pages/AreasPage";
import { AreaPage } from "./pages/AreaPage";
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
          <Route path="admin" element={<AdminPage />} />
          <Route path=":area" element={<AreaPage />} />
          <Route path=":area/:slug" element={<ScenarioPage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

export function App() {
  if (!env.convexUrl || !convex) {
    return <SetupPage problem="VITE_CONVEX_URL is not set. Run `npx convex dev` and copy the printed URL into .env.local." />;
  }
  if (env.authMode === "configured") {
    if (!env.clerkPublishableKey) {
      return <SetupPage problem="VITE_AUTH_MODE=configured requires VITE_CLERK_PUBLISHABLE_KEY." />;
    }
    return (
      <ClerkProvider publishableKey={env.clerkPublishableKey}>
        <ConvexProviderWithClerk client={convex} useAuth={useAuth}>
          <Router />
        </ConvexProviderWithClerk>
      </ClerkProvider>
    );
  }
  return (
    <ConvexProvider client={convex}>
      <Router />
    </ConvexProvider>
  );
}
