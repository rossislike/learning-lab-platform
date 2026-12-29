import { CognitoJwtVerifier } from "aws-jwt-verify";
import type { AuthIdentity } from "../../domain/types.ts";

export type JwtVerifier = {
  verifyBearer(accessToken: string, idToken?: string): Promise<AuthIdentity | null>;
};

type Profile = Pick<AuthIdentity, "name" | "email" | "pictureUrl">;

/**
 * Profile claims of a verified ID token, provided it belongs to the subject of
 * the access token. An email counts only once Cognito verified it: operators
 * are granted by email, so an unverified one would let anybody claim it.
 */
export function profileFromIdToken(
  payload: Record<string, unknown>,
  { subject, issuer }: Pick<AuthIdentity, "subject" | "issuer">,
): Profile {
  if (String(payload.sub) !== subject || String(payload.iss) !== issuer) return {};
  const claim = (name: string) => {
    const value = payload[name];
    return typeof value === "string" && value ? value : undefined;
  };
  const name = claim("name") ?? claim("given_name");
  const email = payload.email_verified === true ? claim("email") : undefined;
  const pictureUrl = claim("picture");
  return { ...(name ? { name } : {}), ...(email ? { email } : {}), ...(pictureUrl ? { pictureUrl } : {}) };
}

/**
 * Verifies Cognito User Pool access tokens cryptographically (RS256 JWKS) and
 * optionally extracts profile claims (`name`, `email`, `picture`) from a
 * verified Cognito ID token belonging to the exact same `sub` and `iss`.
 */
export function createCognitoJwtVerifier({
  userPoolId,
  clientId,
}: {
  userPoolId: string;
  clientId: string;
}): JwtVerifier {
  const accessVerifier = CognitoJwtVerifier.create({
    userPoolId,
    tokenUse: "access",
    clientId,
  });
  const idVerifier = CognitoJwtVerifier.create({
    userPoolId,
    tokenUse: "id",
    clientId,
  });

  return {
    async verifyBearer(accessToken: string, idToken?: string): Promise<AuthIdentity | null> {
      try {
        const access = await accessVerifier.verify(accessToken);
        const subject = String(access.sub);
        const issuer = String(access.iss);
        const tokenIdentifier = `${issuer}|${subject}`;

        let profile: Profile = {};

        if (idToken) {
          try {
            profile = profileFromIdToken(await idVerifier.verify(idToken), { subject, issuer });
          } catch {
            // Invalid optional ID token never overrides a valid access token;
            // profile fields simply fall back to subject suffix.
          }
        }

        return { subject, issuer, tokenIdentifier, ...profile };
      } catch {
        return null;
      }
    },
  };
}
