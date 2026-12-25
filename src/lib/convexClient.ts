import { ConvexReactClient } from "convex/react";
import { env } from "./env";

// In a module of its own, so that a hot reload of App.tsx keeps the connection.
export const convex = env.convexUrl ? new ConvexReactClient(env.convexUrl) : null;
