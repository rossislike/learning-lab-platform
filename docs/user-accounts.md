# User accounts with Amazon Cognito

Amazon Cognito User Pools (Essentials tier, Managed Login) is the identity provider for hosted user accounts. The control-plane API Lambda verifies Cognito access tokens cryptographically (RS256 via `aws-jwt-verify`) and stores application account records in DynamoDB (`User` items).

## Hosted setup (Terraform)

`infra/aws/modules/control-plane` provisions:
- A Cognito User Pool (`ESSENTIALS` tier) with email sign-in and password policy.
- A public SPA app client (Authorization Code + PKCE, no client secret, 5-minute access tokens, `openid email profile` scopes).
- A Cognito Managed Login domain.
- An AppSync Events API configured with the same Cognito User Pool for authenticated real-time subscriptions.

`npm run deploy:dev -- frontend` reads `api_url`, `cognito_domain`, `cognito_client_id`, `appsync_events_realtime_domain`, and `appsync_events_http_domain` directly from `terraform output -json` and injects them into the Vite production build.

## Local development

- By default, `.env.example` runs with `VITE_AUTH_MODE=disabled` and `ALLOW_UNAUTHENTICATED_LOCAL_MODE=true` against the local control-plane server (`npm run dev:all`).
- `ALLOW_UNAUTHENTICATED_LOCAL_MODE=true` is explicitly refused whenever `HOSTED_ENVIRONMENT=dev`.
- To test real Cognito sign-in locally, configure `VITE_AUTH_MODE=configured`, `VITE_COGNITO_DOMAIN`, `VITE_COGNITO_CLIENT_ID`, and `COGNITO_USER_POOL_ID` in `.env.local`, pointing to a sandbox pool. The local control plane then turns unauthenticated mode off, and refuses to start without the pool and client ID. Note that Cognito's plain-HTTP loopback exception applies only to `http://localhost:<port>` (not `http://app.lab.localhost:8080`), so test configured Cognito auth over `http://localhost:5174` or HTTPS.

## Account lifecycle & security boundaries

- `CognitoAuthProvider` (`src/lib/cognitoAuth.tsx`) keeps access, ID, and refresh tokens strictly **in memory** (never `localStorage` or parent-domain cookies) so same-site `pv-*` learner preview origins cannot steal credentials (ADR 0004).
- On first authenticated visit, `users:syncCurrent` upserts the DynamoDB `User` item keyed by `tokenIdentifier = "<issuer>|<sub>"` (with sparse `GSI1` by `subject` and sparse `GSI2` by lowercase `email`).
- A reload therefore starts signed out; *Sign in* returns without a password while Cognito's session lasts. This does not revoke gateway cookies: only a sign-out or an account switch does.
- Sign-out revokes the refresh token and the gateway cookies, signs out the app's other tabs, and ends the Cognito session. A cookie whose revocation the gateway did not confirm is revoked on the next page load.
- Losing the network does not sign anyone out: the token refresh is retried until Cognito refuses it.
- An email is stored only once Cognito verified it. Short (5-minute) access token lifetimes bound offline JWT validity after Cognito logout.
- Session requests never accept a client-supplied owner subject; `sessions:request` derives `ownerSubject` and `sessionOwnerKey` exclusively from the verified JWT.

## Operators

Administrative pages and mutations (`/admin`, `labs:seedScenarios`, `sessions:listAll`, stopping another learner's session) require `role = "operator"` on the DynamoDB `User` item. Grant or revoke it via the IAM-only `admin` Lambda once the account has signed in at least once:

```sh
npm run operator:grant -- --email you@example.com
npm run operator:grant -- --email you@example.com --revoke
npm run operator:grant -- --subject <cognito-sub>
```

If multiple accounts share an email, the command refuses and asks for `--subject`. Operators can stop any session and read its status/events, but never obtain workspace or step access to another learner's session.

To also receive real-time operator session updates over AppSync Events, add the operator user to the Cognito `operators` group in the User Pool.
