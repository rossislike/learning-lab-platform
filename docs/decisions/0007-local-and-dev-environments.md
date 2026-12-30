# ADR 0007: Two Environments — local And dev

- Status: Accepted
- Date: 2026-10-22
- Decision owners: Learning Lab Platform maintainers

## Context

The previous plan defined development, staging, and production with
one-directional promotion and a long list of production gates. None of that
carried learner traffic, and the staging/production AWS roots were destroyed
on 2026-08-16. The platform currently has one maintainer and no external
learners.

## Decision

Maintain exactly two environments.

| | local | dev |
|---|---|---|
| Cluster | `kind` on the developer machine | EKS Auto Mode, `us-east-2`, account `442359104502` |
| Frontend | Vite dev server | S3 + CloudFront |
| Control plane | `npx convex dev` deployment | Convex `prod:upbeat-crab-254` |
| Identity | Clerk development instance, optional (`VITE_AUTH_MODE=disabled` allowed) | Same Clerk development instance, required |
| Scenario bundles | Mounted from the repository (`BUNDLE_MODE=hostPath`: `scenarios/` is mounted into the kind node, `solution/` included) | Digest-addressed tarballs in S3 (`BUNDLE_MODE=s3`, Phase 5), approved in Convex, `solution/` excluded |
| Runner | Dispatcher + gateway from the Helm chart on kind (`npm run cluster:up`); gateway on `127.0.0.1:8080`, plain http, `llp` cookie, dev page on | Same chart on EKS behind an ALB with TLS; `__Host-llp` cookie, dev page off |
| Terraform | none | `infra/aws/environments/dev`, state key `learning-lab-platform/dev/terraform.tfstate` in the existing backend |
| Deletion protection | n/a | off |

`config/hosted-environments.json` is the single description of both.

The production Clerk instance and Convex deployment created under the old
plan are parked, not deleted, and are referenced by nothing.

## Consequences

- `HOSTED_ENVIRONMENT` accepts `local` (the default; `npx convex dev`
  deployments) or `dev`. `ALLOW_UNAUTHENTICATED_LOCAL_MODE=true` is refused
  when `HOSTED_ENVIRONMENT=dev`.
- There is no promotion pipeline; `main` deploys to dev *(superseded: deploys
  and teardowns moved from automatic push-to-`main` triggers to manual
  `workflow_dispatch` GitHub Actions workflows — `Dev Deploy`, `Dev Destroy`,
  and `deploy-dev` — run from `main`)*.
- Adding a third environment later means adding a Terraform root, a Convex
  deployment, Helm values, and an entry in `hosted-environments.json`.
