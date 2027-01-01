# Learning Lab Platform

Browser-based, Killercoda-style learning labs: terminal-first scenarios with
step-by-step instructions, plus OpenVSCode and a live preview for React
exercises. The control plane is an AWS serverless application (API Gateway,
Lambda, DynamoDB, Cognito) that also runs as a local Node server; every learner
session is a Kubernetes pod — `kind` locally, EKS in `dev`.

> **Status (2026-12-25):** the redesign (phases 0–6) is complete and runs locally
> on `kind`. The AWS `dev` environment is deliberately torn down; pushes to
> `main` run CI checks only, and `dev` deploys/teardowns are triggered manually
> via GitHub Actions once it is
> [brought back](infra/aws/README.md#bringing-it-back). See
> [`ROADMAP.md`](ROADMAP.md) for the status board and
> [`docs/2026-10-22/redesign-plan.md`](docs/2026-10-22/redesign-plan.md) for
> the design.

## Target experience

Reference screenshots are in [`docs/2026-10-22/`](docs/2026-10-22/).

1. **Areas** — a searchable grid of topics (Linux, Git, Node, React, …).
2. **Scenarios** — cards per area, with a check mark once completed and the
   learner's own fastest and average time.
3. **Scenario shell** — instructions on the left (`START` → steps with
   `BACK`/`NEXT` and verification → finish), a tabbed workspace on the right
   (`Terminal`, `Editor`, `Preview`, `+`), TTL countdown in the header. A timer
   under the instructions shows how long the learner has spent on the exercise,
   from `START` to the finish page. The intro and finish pages show the learner's
   fastest and average time and how often they completed the exercise. `RESTART`
   on the finish page starts the exercise over in a new environment.

The top bar switches between light and dark mode; until the learner chooses,
the app follows the system setting.

## Architecture

```mermaid
flowchart TB
  browser["Learner browser<br/>React + Vite UI"]
  cognito["Amazon Cognito<br/>Managed Login"]
  api["Control plane<br/>API Gateway + Lambda<br/>(local: Node server)"]
  db["DynamoDB<br/>scenarios, steps, sessions, progress"]
  events["AppSync Events<br/>(local: SSE)"]
  scenarios["Scenario bundles<br/>scenarios/&lt;area&gt;/&lt;slug&gt;"]

  subgraph cluster["Kubernetes (kind locally, EKS Auto Mode in dev)"]
    gateway["Session gateway<br/>auth cookie, HTTP + WS proxy"]
    dispatcher["Dispatcher<br/>polls the control plane, creates/reaps pods"]
    pod["Session pod (one per session)<br/>session agent: PTYs, editor proxy, step scripts<br/>OpenVSCode · Vite · bash"]
  end

  browser -->|sign-in, PKCE| cognito
  browser -->|queries + mutations, access token| api
  api --> db
  db -->|stream| events
  events -->|invalidations| browser
  scenarios -->|import + bundle| api
  dispatcher -->|claims requested sessions| api
  dispatcher -->|creates| pod
  browser -->|/s/:routeId/*| gateway
  gateway -->|:7000| pod
  gateway -->|checks grants| api
  pod -->|step results| api
```

Decisions: [`docs/decisions/`](docs/decisions/). The redesign is ADR 0005
(Kubernetes), 0006 (manifest v2), and 0007 (local + dev only); ADR 0008
moved the control plane and sign-in from Convex and Clerk to AWS. The design intent of ADRs
0002–0004 (workspace storage, routing, secure session access) carries over;
their ECS-specific mechanics are replaced by ADR 0005.

## Environments

| | local | dev |
|---|---|---|
| Cluster | `kind` on Docker Desktop | EKS Auto Mode, `us-east-2` |
| Frontend | Vite dev server | S3 + CloudFront |
| Control plane | `npm run control-plane:dev` (in-memory, or DynamoDB Local) | API Gateway + Lambda + DynamoDB |
| Sign-in | off, or a Cognito pool | Amazon Cognito, required |

Full detail in [`config/hosted-environments.json`](config/hosted-environments.json)
and ADR 0007. AWS infrastructure lives under [`infra/aws/`](infra/aws/README.md);
setting up and deploying `dev` is [`docs/dev-environment.md`](docs/dev-environment.md)
(`npm run infra:dev:apply`, then `npm run deploy:dev`). `dev` is not deployed
right now: see [Full teardown](infra/aws/README.md#full-teardown).

## Repository layout

| Path | Purpose |
|---|---|
| `src/` | React frontend: areas → scenarios → scenario shell (`pages/`, `components/`, `lib/useScenarioSession.ts`) |
| `control-plane/` | Control plane: `domain/` rules, `application/` services, `adapters/` (DynamoDB, HTTP, Lambda, AppSync Events), `local/` server ([data model](docs/dynamodb-data-model.md)) |
| `runner/` | `session-agent/` (inside each session pod), `dispatcher/` (sessions → pods), `gateway/` (ADR 0004 ingress), `shared/` |
| `deploy/` | Helm chart (`helm/learning-lab`) and the kind cluster template |
| `images/` | `session-workspace` (per-session: agent, OpenVSCode, Node, git) and `platform` (dispatcher + gateway) |
| `scenarios/` | Scenario catalog (manifest v2): `<area>/area.json`, `<area>/<slug>/` with steps, scripts, and react workspaces |
| `scripts/` | Import, smoke tests, dev supervisor, `deploy-dev.mjs`, `publish-scenarios.mjs` |
| `infra/aws/` | Terraform: state backend, account security, `modules/eks-platform`, `modules/control-plane` + the `environments/dev` root |
| `docs/` | Design, decisions, authoring guide, manual test scripts |

## Local setup

Requires Node 22, Docker Desktop, `kind`, `kubectl`, and `helm`
(`brew install kind kubectl helm`).

```bash
npm install
cp .env.example .env.local           # set RUNNER_SHARED_SECRET
npm run dev:all                      # control plane + vite + `cluster up` (kind, images, Helm chart)
```

The local control plane listens on `http://127.0.0.1:8787` and keeps its data in
memory: the catalog is seeded at startup and sessions are gone after a restart.
Set `DYNAMODB_ENDPOINT` to a DynamoDB Local to keep them. It accepts browser
requests only from the dashboard's own origins, because learner code runs on
`pv-<id>.lab.localhost` in the same browser.

Then open **http://app.lab.localhost:8080**. The gateway proxies the Vite
dev server under the app host, so the app and the session endpoints
(`ws-<id>.lab.localhost`, `pv-<id>.lab.localhost`) are same-site and the
workspace cookie set by `POST /__llp/bootstrap` is sent; `http://localhost:5174`
renders the catalog but cannot open a workspace. Pick an area and a scenario
(after editing manifests: `/admin` → `Seed scenarios`): the shell requests a
session, waits for the pod, bootstraps access, and shows the terminal (and the
editor/preview tabs for React scenarios). Sessions run as pods on the kind
cluster behind the gateway at `http://127.0.0.1:8080`; `npm run gateway:smoke`
proves the same path from the command line.

Keep `VITE_PRODUCT_SURFACE=local` and `VITE_AUTH_MODE=disabled` for local
development (`VITE_LEARNER_LABEL` names the local learner, default `learner`).
Account setup for configured auth is in
[`docs/user-accounts.md`](docs/user-accounts.md).

Useful commands:

```bash
npm run cluster:status        # pods + dispatcher/gateway logs
npm run cluster:deploy        # after changing runner/ or images/
npm run scenarios:import      # re-import manifests after editing
npm run scenarios:smoke -- --scenario first-commit
npm run agent:integration     # drive the session image over Docker
npm run test:runner           # unit tests for control-plane/, scripts/, runner/
npm run test:web              # unit tests for the frontend's pure pieces (src/lib)
npm run lint && npm run build
npm run infra:test            # Terraform tests of modules/control-plane and modules/eks-platform (mock providers)
npm run infra:dev:plan        # Terraform for dev (docs/dev-environment.md)
npm run deploy:dev            # images → control-plane → chart → dns → scenarios → frontend
npm run sandbox:deploy        # branch-linked AWS serverless control-plane sandbox (docs/sandbox-environment.md)
npm run sandbox:dev           # run Vite + local TLS proxy + kind sessions against your AWS sandbox (https://app.lab.localhost:8443)
npm run sandbox:test          # run AWS integration tests against the branch sandbox
npm run sandbox:destroy       # tear down the branch sandbox
```

Scenario authoring: [`docs/scenario-authoring.md`](docs/scenario-authoring.md).

## CI and deploys

Every pull request and push to `main` runs lint, types, unit tests,
Terraform/Helm checks and the session-image integration test
(`.github/workflows/ci.yml`) with no AWS credentials. All deploys and teardowns
are manual via GitHub Actions:
- **`Dev Deploy`** (`.github/workflows/dev-apply.yml`) — `all` (Terraform
  apply + full `npm run deploy:dev`), `plan-only`, `infra-only`, or a single
  app-only step (`app-only`, `images`, `control-plane`, `chart`, `dns`,
  `scenarios`, `frontend`, `status`)
- **`Dev Destroy`** (`.github/workflows/dev-destroy.yml`) — `deploy:dev teardown`
  + `terraform destroy` (requires typing `DESTROY`)
Details and one-time setup:
[`docs/dev-environment.md`](docs/dev-environment.md#ci-and-manual-deploys-to-dev).
For per-branch AWS serverless control-plane sandboxes and cloud integration
tests (`.github/workflows/sandbox-deploy.yml` and
`.github/workflows/sandbox-destroy.yml`), see
[`docs/sandbox-environment.md`](docs/sandbox-environment.md).

## Troubleshooting

- Session stuck in `requested`: the dispatcher is not running or cannot reach the control plane — `npm run cluster:status`.
- Session `errored` with "did not become ready": `kubectl -n sessions describe pod <podName>`; usually the image is not loaded into kind (`npm run cluster:deploy`) or the scenario mount is missing.
- Gateway 401 in the browser: bootstrap the host first (the Phase 4 shell does this; `npm run gateway:smoke -- --keep` prints a one-time dev link).
- Dispatcher or gateway gets "Runner authorization failed": the chart and the control plane read `RUNNER_SHARED_SECRET` from `.env.local` at different times — restart `npm run control-plane:dev`, then `npm run cluster:deploy`.
- Pods cannot reach the control plane although it runs: on Docker Desktop `host.docker.internal` reaches the host's loopback; elsewhere start it with `CONTROL_PLANE_HOST=0.0.0.0` (which also exposes it to your network).
- Dashboard shows "Blocked request. This host is not allowed" under `app.lab.localhost`: `vite.config.ts` must list `.lab.localhost` and `host.docker.internal` in `server.allowedHosts` (it does by default).
- `kind load docker-image` fails (containerd import errors, Docker Desktop quirks): `docker save learning-lab/platform:dev -o build/platform.tar && kind load image-archive build/platform.tar --name learning-lab` (same for the session image).
- `npm run dispatcher:once` from this machine: scale the in-cluster dispatcher to 0 first (`kubectl -n learning-lab scale deploy/llp-dispatcher --replicas=0`), otherwise it holds the lease and the local tick is skipped; scale back to 1 afterwards.
- Helm reports the release as `pending-upgrade`/`pending-install` (an interrupted deploy): `npm run cluster:deploy` rolls back or uninstalls it automatically before upgrading.
