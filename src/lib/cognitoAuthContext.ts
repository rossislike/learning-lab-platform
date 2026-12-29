import { createContext, useContext } from "react";

export type CognitoUser = {
  id: string;
  name?: string;
  email?: string;
  groups: string[];
};

export type CognitoAuthState = {
  isLoaded: boolean;
  isSignedIn: boolean;
  user: CognitoUser | null;
  accessToken: string | null;
  idToken: string | null;
  authError: string | null;
  signIn: (returnTo?: string) => Promise<void>;
  signOut: () => Promise<void>;
  completeCallback: (code: string, state: string) => Promise<string>;
};

export const CognitoAuthContext = createContext<CognitoAuthState | null>(null);

const DISABLED_AUTH: CognitoAuthState = {
  isLoaded: true,
  isSignedIn: false,
  user: null,
  accessToken: null,
  idToken: null,
  authError: null,
  signIn: async () => undefined,
  signOut: async () => undefined,
  completeCallback: async () => "/",
};

export function useCognitoAuth(): CognitoAuthState {
  return useContext(CognitoAuthContext) ?? DISABLED_AUTH;
}
