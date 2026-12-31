# DynamoDB Single-Table Data Model

This document is the source of truth for the AWS serverless control plane's DynamoDB table (`learning-lab-<env>-control-plane`). It follows the access-pattern-first, single-table design method: ERD, access patterns, entity chart, secondary index overloading, conditional/transactional invariants, and consistency boundaries.

---

## 1. Entity-Relationship Diagram

```text
User (1) ───────── owns ───────── (N) Session
Area (1) ──────── groups ──────── (N) Lab  [steps[], runtime, react embedded as bounded complex attrs]
Lab  (1) ─────── approved as ──── (N) ScenarioArtifactApproval  [<=1 active per (lab, env)]
Lab  (1) ─────── launched as ──── (N) Session
Session (1) ────── has ────────── (N) SessionStep               [bounded <= 30 steps]
Session (1) ────── logs ───────── (N) SessionEvent              [append-only audit log]
Session (1) ───── issues ──────── (N) BootstrapCode             [60s TTL, single-use]
Session (1) ───── grants ──────── (N) AccessGrant               [<=1h TTL, host-bound]
Session (1) ──── tracked by ───── (1) ProgressRecord
User (M) ─────── completed ────── (N) Lab                       [materialized as LabCompletion]
Session (1) ───── timed by ─────── (0..1) ExerciseTime          [only once a timed attempt is completed]

Operational / invariant singletons & markers:
- ActiveOwnerLock       (1 per active ownerKey; enforces <=1 active session per learner)
- ActiveSessionQuota    (singleton counter; enforces active sessions < MAX_ACTIVE_SESSIONS)
- LabSlug               (1 per slug; enforces unique slug + O(1) strongly-consistent slug->labId)
- ActiveApprovalPointer (1 per (lab, env); makes "<=1 active approval" a condition every approve must pass)
- Route                 (1 per routeId; strongly-consistent primary-key route registry for gateway)
- Lease                 (1 per lease name, e.g. "dispatcher"; atomic leadership election)
- RunnerHeartbeat       (1 per runnerId under runner="kubernetes")
```

### Bounded complex attributes folded into parent items
- `Lab.steps[]` (<= 30 steps per `scenarioArtifactPolicy.ts`), `Lab.workspace`, `Lab.tabs`, `Lab.react`, `Lab.tags` — read/written as a unit, bounded well under 400 KB.
- `Session.hostedScenario` — immutable runtime contract snapshot pinned at `sessions.request` in `dev`.

---

## 2. Table & Index Specification

- **Table name:** `learning-lab-<env>-control-plane`
- **Billing mode:** `PAY_PER_REQUEST` (on-demand)
- **Primary key:** `PK` (`S`), `SK` (`S`)
- **Secondary indexes (generic overloaded keys, `ProjectionType: ALL`, no attribute shared across indexes):**
  - `GSI1`: `GSI1PK` (`S`), `GSI1SK` (`S`)
  - `GSI2`: `GSI2PK` (`S`), `GSI2SK` (`S`) — sparse operational work queue & email/area lookups
  - `GSI3`: `GSI3PK` (`S`), `GSI3SK` (`S`) — global recent-sessions feed for operators
- **TTL:** `TTL` (`N`, epoch seconds) on `BootstrapCode` and `AccessGrant`. Every authoritative read also enforces logical `expiresAt` in application code because TTL deletion can lag up to 48 hours.
- **Stream:** `NEW_AND_OLD_IMAGES` (Transactional Outbox via CDC → `streamPublisher` Lambda → AWS AppSync Events).

---

## 3. Entity Chart

Every item carries a `Type` (`S`) attribute and stores all application attributes separately from `PK`/`SK`/`GSI*` indexing attributes. Sortable IDs (`<id>`) are 26-char lowercase alphanumeric `[0-9a-z]` strings (10-char base36 ms timestamp + 16-char random) satisfying both chronological ordering and `gateway.mjs`'s `/^[a-z0-9]{10,64}$/` pattern.

| Entity (`Type`) | `PK` | `SK` | `GSI1PK` | `GSI1SK` | `GSI2PK` | `GSI2SK` | `GSI3PK` / `GSI3SK` | Notes |
|---|---|---|---|---|---|---|---|---|
| `User` | `USER#<tokenIdentifier>` | `USER` | `USER_SUB#<subject>` | `USER#<tokenIdentifier>` | `USER_EMAIL#<lowerEmail>` *(sparse)* | `USER#<tokenIdentifier>` | | `subject` = Cognito `sub`. `GSI2` present only when `email` exists. |
| `Area` | `AREA#<slug>` | `AREA` | `CATALOG#AREAS` | `AREA#<pad5(displayOrder)>#<slug>` | | | | `getBySlug` on base table; `areas.list` sorted on `GSI1`. |
| `Lab` | `LAB#<labId>` | `LAB` | `CATALOG#LABS` | `<UPPER(status)>#<labId>` | `LAB_AREA#<area>` *(sparse: active only)* | `ORDER#<pad5(displayOrder)>#<lowerTitle>#<labId>` | | `GSI2` removed when archived/draft so `listByArea` reads only active labs. |
| `LabSlug` | `LAB_SLUG#<slug>` | `LAB_SLUG` | | | | | | Uniqueness marker + strongly-consistent `slug -> labId` lookup. |
| `ScenarioArtifactApproval` | `LAB#<labId>` | `APPROVAL#<env>#<approvalId>` | `APPROVAL_ACTIVE#<labId>#<env>` *(sparse: active only)* | `APPROVAL#<approvalId>` | | | | `GSI1` removed when superseded. Decisions read the base partition, not `GSI1`. |
| `ActiveApprovalPointer` | `LAB#<labId>` | `APPROVAL_ACTIVE#<env>` | | | | | | Holds the active `approvalId`; replaced only if it still names an approval the writer read as active. |
| `Session` | `SESSION#<sessionId>` | `SESSION` | `OWNER_SESSIONS#<ownerKey>` | `SESSION#<sessionId>` | `SESSION_WORK#ACTIVE` or `SESSION_WORK#CLEANUP` *(sparse)* | `SESSION#<sessionId>` (active) or `<pad13(updatedAt)>#<sessionId>` (cleanup) | `SESSIONS#ALL` / `SESSION#<sessionId>` | `GSI2` removed once `cleanedAt` is set on a terminal session (drops out of dispatcher & sweep queues). The active key has no status: changing an index key is a delete plus an insert, so a reader could miss a live session in between, and the dispatcher would delete its pod as an orphan. |
| `ActiveOwnerLock` | `ACTIVE_OWNER#<ownerKey>` | `LOCK` | | | | | | Enforces <=1 active session per owner via `TransactWriteItems` (`attribute_not_exists(PK)`). Deleted atomically on active → terminal transition. |
| `ActiveSessionQuota` | `QUOTA#ACTIVE_SESSIONS` | `COUNTER` | | | | | | Singleton counter enforcing active sessions `< MAX_ACTIVE_SESSIONS`. Incremented on `request`; decremented atomically on active → terminal transition. |
| `Route` | `ROUTE#<routeId>` | `ROUTE` | | | | | | Primary-key route registry (`ConsistentRead: true` for `resolveRoute`). Updated atomically with `Session`. |
| `SessionStep` | `SESSION#<sessionId>` | `STEP#<pad4(stepIndex)>` | | | | | | Co-located in `SESSION#<sessionId>` item collection. Carries `ownerSubject`, so the stream publisher can address the owner's channel. |
| `SessionEvent` | `SESSION#<sessionId>` | `#EVENT#<eventId>` | | | | | | Co-located before `SESSION` (`#` < `S`) for single-Query `getWithEvents`. |
| `ProgressRecord` | `SESSION#<sessionId>` | `PROGRESS` | `OWNER_PROGRESS#<ownerKey>` | `PROGRESS#<sessionId>` | | | | Co-located in `SESSION#<sessionId>` item collection for O(1) patch. |
| `LabCompletion` | `COMPLETED_LABS#<ownerKey>` | `LAB#<labId>` | `COMPLETED_LABS#ALL` | `LAB#<labId>#<ownerKey>` | | | | Idempotent completion marker; `progress.completedLabs` is O(completed labs), immune to attempt history length. |
| `ExerciseTime` | `COMPLETED_LABS#<ownerKey>` | `TIME#<labId>#<sessionId>` | `EXERCISE_TIMES#ALL` | `TIME#<labId>#<sessionId>` | | | | `durationMs` from the first START to the first completion of one session. Written with that completion, so a session has at most one; playgrounds and untimed attempts have none. |
| `BootstrapCode` | `BOOTSTRAP#<codeHash>` | `BOOTSTRAP` | | | | | | Strongly-consistent lookup by SHA-256 hash; conditional `attribute_not_exists(consumedAt)`; has `TTL`. |
| `AccessGrant` | `GRANT#<grantId>` | `GRANT` | `SESSION_GRANTS#<sessionId>` *(sparse: active only)* | `GRANT#<grantId>` | | | | Strongly-consistent `checkGrant`; `GSI1` removed when revoked/expired so `revokeActiveGrants` touches only active grants; has `TTL`. |
| `Lease` | `LEASE#<name>` | `LEASE` | | | | | | Atomic leadership lease with monotonic `generation` and conditional acquire/renew. |
| `RunnerHeartbeat` | `RUNNER#<runner>` | `HEARTBEAT#<runnerId>` | | | | | | `runners.latest` queries `PK = RUNNER#kubernetes`. |

---

## 4. Access Pattern Chart

Zero unplanned Scans. Every hot read-after-write or invariant path hits the base table with strong consistency or conditional/transactional expressions.

| Entity | Access Pattern | Index | Parameters | Operation & Key Condition / Notes |
|---|---|---|---|---|
| **Users** | `users.syncCurrent` (upsert) | Main table | `tokenIdentifier`, claims | `UpdateItem` on `PK=USER#<id>, SK=USER` setting `GSI1*`, optional `GSI2*`, `createdAt=if_not_exists(...)`, `lastSeenAt`. Claims missing from a sign-in (e.g. an unverified email) leave the stored values alone. |
| | `users.current` / `users.viewer` | Main table | `tokenIdentifier` | `GetItem(PK=USER#<id>, SK=USER, ConsistentRead=true)`. |
| | `users.grantOperator` by subject | `GSI1` | `subject` | `Query(GSI1PK=USER_SUB#<subject>)` → `GetItem` on the base key, which must still carry the subject → `UpdateItem`. |
| | `users.grantOperator` by email | `GSI2` | `email` | `Query(GSI2PK=USER_EMAIL#<lowerEmail>)`; refuse if `count > 1`; `GetItem` on the base key, which must still carry the email → `UpdateItem`. |
| **Catalog** | `areas.list` | `GSI1` | none | `Query(GSI1PK=CATALOG#AREAS, ScanIndexForward=true)` — pre-sorted by `displayOrder`, `slug`. |
| | `areas.getBySlug` | Main table | `slug` | `GetItem(PK=AREA#<slug>, SK=AREA)`. |
| | `labs.list` (active) | `GSI1` | none | `Query(GSI1PK=CATALOG#LABS, begins_with(GSI1SK, "ACTIVE#"), ScanIndexForward=false)`. |
| | `labs.listByArea` (active) | `GSI2` | `area` | `Query(GSI2PK=LAB_AREA#<area>, ScanIndexForward=true)` — pre-sorted by `displayOrder`, `title`. |
| | `labs.get` | Main table | `labId` | `GetItem(PK=LAB#<labId>, SK=LAB)`. |
| | `labs.getBySlug` | Main table | `slug` | `GetItem(PK=LAB_SLUG#<slug>, SK=LAB_SLUG)` → `GetItem(PK=LAB#<labId>, SK=LAB)`. |
| | `labs.seedCatalog` | Main table + `GSI1` | seed data | Upsert areas; resolve existing slugs via `LabSlug`; `TransactWriteItems` for new `Lab`+`LabSlug`; `Query(GSI1PK=CATALOG#LABS)` to archive removed slugs (removing `GSI2*`). |
| **Approvals** | `scenarioArtifacts.approve` | Main table | `slug`, approval payload | Resolve lab by slug; `Query(PK=LAB#<labId>, begins_with(SK, "APPROVAL#<env>#"), ConsistentRead=true)` filtered to active; `TransactWriteItems`: supersede old (`status = active`, remove `GSI1*`), put new approval, move `ActiveApprovalPointer`. Up to 3 attempts when a concurrent approval wins. |
| | Active approval for `sessions.request` | Main table | `labId`, `env` | The same consistent base-partition query. |
| **Sessions** | `sessions.request` | Main table | `labId`, `ownerKey`, `ttlSeconds` | `TransactWriteItems`: Put `Session` (`attribute_not_exists(PK)`), Put `ActiveOwnerLock` (`attribute_not_exists(PK)`), Update `ActiveSessionQuota` (`attribute_not_exists(PK) OR count < :max`), Put `ProgressRecord`, Put `SessionEvent`. |
| | `sessions.list` (owner) | `GSI1` | `ownerKey` | `Query(GSI1PK=OWNER_SESSIONS#<ownerKey>, ScanIndexForward=false, Limit=100)`, filter `!removedFromListAt`, slice 50, project `PublicSession`. |
| | `sessions.listAll` (operator / local) | `GSI3` | none | `Query(GSI3PK=SESSIONS#ALL, ScanIndexForward=false, Limit=200)`, filter `!removedFromListAt`, project `PublicSession`. |
| | `sessions.getWithEvents` | Main table | `sessionId` | `Query(PK=SESSION#<id>, SK <= "SESSION", ScanIndexForward=false, Limit=51)` returns `Session`, `ProgressRecord` (filtered out), and newest 50 `#EVENT#` items in 1 request. |
| | `sessions.listForDispatcher` | `GSI2` + Main | none | 2 sparse Queries: `GSI2PK=SESSION_WORK#ACTIVE` (all active, bounded by quota) + `GSI2PK=SESSION_WORK#CLEANUP` (`Limit=100`, oldest `updatedAt` first) only name candidates; each is re-read with `GetItem(ConsistentRead=true)` and classified (start, expire, clean up, active) from that row. Loads `Lab`s for startable sessions. |
| | `sessions.markStarting` / `markRunning` / `updateRunnerMetadata` / `issueAgentToken` | Main table | `sessionId`, args | Strongly-consistent `GetItem(SESSION#<id>)`; verify lifecycle/lease rules; conditional `TransactWriteItems` updating `Session` (+ `Route` + `ProgressRecord` + `SessionEvent`). `issueAgentToken` adds a `ConditionCheck` that the caller still holds the dispatcher `Lease`. |
| | `sessions.stop` | Main table + `GSI1` | `sessionId` | Conditional transition to `stopping` (keeps active lock/quota until cleaned/swept; up to 3 attempts when the dispatcher moves the session meanwhile) + revoke active `AccessGrant`s via `GSI1PK=SESSION_GRANTS#<id>` + update `Route`. |
| | `sessions.markErrored` / `markExpired` | Main table + `GSI1` | `sessionId` | Conditional active → terminal `TransactWriteItems`: update `Session` (`stoppedAt`, `GSI2PK=SESSION_WORK#CLEANUP`), delete `ActiveOwnerLock`, decrement `ActiveSessionQuota`, update `ProgressRecord` & `Route`, put `SessionEvent`; revoke active grants. |
| | `sessions.markCleaned` | Main table | `sessionId` | Conditional `TransactWriteItems`: set `cleanedAt`, `REMOVE GSI2PK, GSI2SK`, clear agent token; if transitioning `stopping -> stopped`, also delete `ActiveOwnerLock`, decrement `ActiveSessionQuota`, update `ProgressRecord`. |
| | `sessions.sweep` | `GSI2` + Main | grace/timeout | `Query(GSI2PK=SESSION_WORK#ACTIVE)` + `Query(PK=RUNNER#kubernetes)`; for each overdue/stuck/stale-stopping candidate, verify on base table and run conditional transition transaction. A session that fails is logged and counted; the others are still swept. |
| **Steps** | `steps.listForSession` | Main table | `sessionId` | `Query(PK=SESSION#<id>, SK >= "SESSION", ScanIndexForward=true)` returns `Session` + all `STEP#` rows in ascending order in 1 request! |
| | `steps.setCurrentStep` | Main table | `sessionId`, `step` | Load `Session` + `STEP#` items + `Lab`; validate `planStepNavigation`; `TransactWriteItems` updating `Session.currentStep` (condition: status and `currentStep` unchanged), `ProgressRecord`, and idempotent `LabCompletion` if complete. Up to 3 attempts, each planning again from fresh reads. The exercise timer is written on both `Session` and `ProgressRecord` with `if_not_exists`: `exerciseStartedAt` on the first START, `completedAt` on the first completion. The first completion of a timed attempt also puts its `ExerciseTime`. |
| | `steps.recordStepResult` | Main table | `sessionId`, `sessionToken`, `stepIndex`, `passed`, `output`, optional `idempotencyKey` | Load `Session` + `STEP#` items; verify agent token & active status; sticky-pass rule; `TransactWriteItems` updating `SessionStep` (condition: `attempts` unchanged), `SessionEvent`, `ProgressRecord`, and `LabCompletion` if complete, with a `ConditionCheck` on the session's status and agent token hash. Up to 3 attempts, each deciding again from fresh reads. |
| **Progress** | `progress.completedLabs` | Main table / `GSI1` | `ownerKey` or local | Signed-in: `Query(PK=COMPLETED_LABS#<ownerKey>)`. Local anonymous: `Query(GSI1PK=COMPLETED_LABS#ALL)` deduped by `labId`. |
| | `progress.exerciseTimes` | Main table / `GSI1` | `ownerKey` or local | Signed-in: `Query(PK=COMPLETED_LABS#<ownerKey>, SK begins_with TIME#, ConsistentRead=true)`, so the finish page includes the completion that led to it. Reads one small item per timed completion and summarizes them into fastest, average and count per lab. Local anonymous: `Query(GSI1PK=EXERCISE_TIMES#ALL)`, over all local learners. |
| **Workspace Access** | `workspaceAccess.issueBootstrap` | Main table | `sessionId` | Verify owner & usable session; `TransactWriteItems` putting 1–2 `BootstrapCode` items (with `TTL`) + `SessionEvent`. |
| | `workspaceAccess.consumeBootstrap` | Main table | `code`, `routeId`, `scope` | `GetItem(PK=BOOTSTRAP#<sha256>, ConsistentRead=true)` + `GetItem(SESSION#<id>)`; on rejection write `SessionEvent` and return `{ok:false}`; on success `TransactWriteItems` setting `consumedAt` (`attribute_not_exists(consumedAt)`), putting `AccessGrant` (with `TTL` & `GSI1`), putting `SessionEvent`. |
| | `workspaceAccess.checkGrant` | Main table | `grantId`, `verifier`, `routeId`, `scope` | `GetItem(PK=GRANT#<grantId>, ConsistentRead=true)` + `GetItem(SESSION#<id>, ConsistentRead=true)`; check verifier hash, status, read-time `expiresAt`, route, scope, session usability. |
| | `workspaceAccess.resolveRoute` | Main table | `routeId` | `GetItem(PK=ROUTE#<routeId>, ConsistentRead=true)`. |
| | `workspaceAccess.revokeGrant` | Main table | `grantId` | Conditional `UpdateItem(PK=GRANT#<grantId>, status="active")` setting `status="revoked"`, `REMOVE GSI1PK, GSI1SK`. |
| **Runners** | `runners.heartbeat` | Main table | `runner`, `runnerId` | `UpdateItem(PK=RUNNER#<runner>, SK=HEARTBEAT#<runnerId>)`. |
| | `runners.latest` | Main table | `runner` | `Query(PK=RUNNER#<runner>)`, return highest `lastSeenAt`. |
| | `runners.acquireLease` | Main table | `name`, `holder`, `ttlMs` | Conditional `UpdateItem(PK=LEASE#<name>, SK=LEASE)` with `attribute_not_exists(PK) OR holder = :h OR expiresAt <= :now`, bumping `generation`. |
| **Real-time CDC** | Stream fan-out | DynamoDB Stream | Stream record | `streamPublisher` Lambda filters `Type` in `{Session, SessionStep, RunnerHeartbeat, Lab, Area}` (the event source mapping filters on the same list) and publishes lightweight invalidation payloads to AWS AppSync Events: `/default/owner/<sub>/sessions`, `/default/owner/<sub>/steps`, `/default/operators/sessions`, `/default/public/runners`, `/default/public/catalog`. |

---

## 5. Consistency & Failure-Mode Mitigations

1. **Eventual GSI consistency:** `GSI1`, `GSI2`, and `GSI3` are used for discovery/listing only. Every state-mutating write and authorization check (`markStarting`, `markExpired`, `markCleaned`, `resolveRoute`, `checkGrant`, `consumeBootstrap`, `sessions.request`) executes against the base table with strong reads and conditional expressions.
2. **Quota & owner-lock drift prevention:** `ActiveOwnerLock` deletion and `ActiveSessionQuota` decrement are bundled in the **same `TransactWriteItems`** as the `Session` status transition, gated on `status = :expectedActiveStatus`. A concurrent or retried transition cannot double-decrement the counter.
3. **Read-time TTL guard:** `BootstrapCode` and `AccessGrant` carry `TTL` (epoch seconds + 1 hour cleanup buffer) for storage hygiene, while `bootstrapRejection` and `grantRejection` enforce exact millisecond `expiresAt` on every read.
4. **Transaction conflicts:** the quota counter is touched by every session start and end, so transactions do collide. Writes cancelled only by conflicts or throttling are retried up to 4 times with backoff under one `ClientRequestToken` (`writeRetry.ts`); a failed condition is an answer and is never retried there.
5. **Browser-safe projections:** `sessions.list` and `sessions.listAll` return `PublicSession` (omitting `podIp`, `agentTokenHash`, and `agentTokenExpiresAt`), and `sessions.getWithEvents` returns events without their raw `metadata`, complying with [ADR 0003](decisions/0003-hosted-session-routing.md).
