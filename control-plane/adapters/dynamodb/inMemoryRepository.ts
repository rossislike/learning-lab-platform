import { isActiveSessionStatus, type SessionLifecycleStatus } from "../../domain/sessionLifecycle.ts";
import type {
  AccessGrantRecord,
  AreaRecord,
  BootstrapCodeRecord,
  ExerciseTimeRecord,
  LabRecord,
  LeaseRecord,
  ProgressRecord,
  RouteRecord,
  RunnerHeartbeatRecord,
  ScenarioArtifactApprovalRecord,
  SessionEventRecord,
  SessionRecord,
  SessionStepRecord,
  UserRecord,
} from "../../domain/types.ts";
import type {
  ConsumeBootstrapResult,
  ControlPlaneRepository,
  SessionAdmissionResult,
} from "../../ports/repository.ts";

function clone<T>(value: T): T {
  return structuredClone(value);
}

/**
 * In-memory transactional implementation of `ControlPlaneRepository` that
 * enforces the exact same DynamoDB invariants (owner lock, active-session quota
 * counter, conditional transitions, single-use bootstrap codes, lease expiry).
 * Used for fast offline unit tests and zero-dependency local development.
 */
export class InMemoryControlPlaneRepository implements ControlPlaneRepository {
  readonly users = new Map<string, UserRecord>();
  readonly areas = new Map<string, AreaRecord>();
  readonly labs = new Map<string, LabRecord>();
  readonly labSlugs = new Map<string, string>();
  readonly approvals = new Map<string, ScenarioArtifactApprovalRecord>();
  readonly activeApprovalIds = new Map<string, string>(); // `${labId}#${environment}` -> approvalId
  readonly sessions = new Map<string, SessionRecord>();
  readonly activeOwnerLocks = new Map<string, string>(); // ownerKey -> sessionId
  activeSessionCount = 0;
  readonly routes = new Map<string, RouteRecord>();
  readonly steps = new Map<string, Map<number, SessionStepRecord>>();
  readonly events = new Map<string, SessionEventRecord[]>();
  readonly progress = new Map<string, ProgressRecord>();
  readonly completions = new Map<string, Set<string>>(); // ownerKey -> Set<labId>
  readonly exerciseTimes = new Map<string, ExerciseTimeRecord>(); // sessionId -> record
  readonly bootstrapCodes = new Map<string, BootstrapCodeRecord>(); // codeHash -> record
  readonly grants = new Map<string, AccessGrantRecord>();
  readonly leases = new Map<string, LeaseRecord>();
  readonly heartbeats = new Map<string, RunnerHeartbeatRecord>(); // `${runner}#${runnerId}`

  // --- Users ----------------------------------------------------------------

  async upsertUser(input: {
    tokenIdentifier: string;
    subject: string;
    displayName: string;
    email?: string;
    imageUrl?: string;
    timestamp: number;
    newUserId: string;
  }): Promise<UserRecord> {
    const existing = this.users.get(input.tokenIdentifier);
    const next: UserRecord = {
      _id: existing?._id ?? input.newUserId,
      subject: input.subject,
      tokenIdentifier: input.tokenIdentifier,
      displayName: input.displayName,
      ...((input.email || existing?.email) ? { email: input.email || existing?.email } : {}),
      ...((input.imageUrl || existing?.imageUrl) ? { imageUrl: input.imageUrl || existing?.imageUrl } : {}),
      ...(existing?.role ? { role: existing.role } : {}),
      createdAt: existing?.createdAt ?? input.timestamp,
      updatedAt: input.timestamp,
      lastSeenAt: input.timestamp,
    };
    this.users.set(input.tokenIdentifier, clone(next));
    return clone(next);
  }

  async getUserByTokenIdentifier(tokenIdentifier: string): Promise<UserRecord | null> {
    const user = this.users.get(tokenIdentifier);
    return user ? clone(user) : null;
  }

  async listUsersBySubject(subject: string): Promise<UserRecord[]> {
    return [...this.users.values()].filter((u) => u.subject === subject).map(clone);
  }

  async listUsersByEmail(email: string): Promise<UserRecord[]> {
    const target = email.toLowerCase();
    return [...this.users.values()].filter((u) => u.email?.toLowerCase() === target).map(clone);
  }

  async setUserRole(
    tokenIdentifier: string,
    role: "operator" | undefined,
    timestamp: number,
  ): Promise<UserRecord | null> {
    const existing = this.users.get(tokenIdentifier);
    if (!existing) return null;
    const updated: UserRecord = { ...existing, updatedAt: timestamp };
    if (role) updated.role = role;
    else delete updated.role;
    this.users.set(tokenIdentifier, clone(updated));
    return clone(updated);
  }

  // --- Catalog --------------------------------------------------------------

  async listAreas(): Promise<AreaRecord[]> {
    return [...this.areas.values()]
      .sort((a, b) => a.displayOrder - b.displayOrder || a.slug.localeCompare(b.slug))
      .map(clone);
  }

  async getAreaBySlug(slug: string): Promise<AreaRecord | null> {
    const area = this.areas.get(slug);
    return area ? clone(area) : null;
  }

  async upsertArea(
    area: Omit<AreaRecord, "_id" | "createdAt"> & { _id?: string; createdAt?: number },
  ): Promise<AreaRecord> {
    const existing = this.areas.get(area.slug);
    const next: AreaRecord = {
      _id: existing?._id ?? area._id ?? area.slug,
      slug: area.slug,
      title: area.title,
      summary: area.summary,
      displayOrder: area.displayOrder,
      createdAt: existing?.createdAt ?? area.createdAt ?? area.updatedAt,
      updatedAt: area.updatedAt,
    };
    this.areas.set(area.slug, clone(next));
    return clone(next);
  }

  async listActiveLabs(): Promise<LabRecord[]> {
    return [...this.labs.values()]
      .filter((lab) => lab.status === "active")
      .sort((a, b) => b._id.localeCompare(a._id))
      .map(clone);
  }

  async listAllLabs(): Promise<LabRecord[]> {
    return [...this.labs.values()].map(clone);
  }

  async listActiveLabsByArea(area: string): Promise<LabRecord[]> {
    return [...this.labs.values()]
      .filter((lab) => lab.status === "active" && lab.area === area)
      .sort((a, b) => (a.displayOrder ?? 999) - (b.displayOrder ?? 999) || a.title.localeCompare(b.title))
      .map(clone);
  }

  async getLabById(labId: string): Promise<LabRecord | null> {
    const lab = this.labs.get(labId);
    return lab ? clone(lab) : null;
  }

  async getLabBySlug(slug: string): Promise<LabRecord | null> {
    const id = this.labSlugs.get(slug);
    return id ? this.getLabById(id) : null;
  }

  async upsertLabBySlug(
    input: Omit<LabRecord, "_id" | "createdAt"> & { newLabId: string; timestamp: number },
  ): Promise<LabRecord> {
    const { newLabId, timestamp, ...fields } = input;
    const existingId = this.labSlugs.get(input.slug);
    const existing = existingId ? this.labs.get(existingId) : undefined;
    const record: LabRecord = {
      ...fields,
      _id: existing?._id ?? newLabId,
      createdAt: existing?.createdAt ?? timestamp,
      updatedAt: timestamp,
    };
    this.labSlugs.set(record.slug, record._id);
    this.labs.set(record._id, clone(record));
    return clone(record);
  }

  async archiveLab(labId: string, timestamp: number): Promise<void> {
    const existing = this.labs.get(labId);
    if (!existing) return;
    this.labs.set(labId, clone({ ...existing, status: "archived", updatedAt: timestamp }));
  }

  // --- Approvals ------------------------------------------------------------

  async listActiveApprovals(labId: string, environment: "dev"): Promise<ScenarioArtifactApprovalRecord[]> {
    return [...this.approvals.values()]
      .filter((a) => a.labId === labId && a.environment === environment && a.status === "active")
      .map(clone);
  }

  async replaceActiveApprovals(input: {
    supersedeIds: string[];
    labId: string;
    environment: "dev";
    newApproval: ScenarioArtifactApprovalRecord;
    timestamp: number;
  }): Promise<boolean> {
    const pointerKey = `${input.labId}#${input.environment}`;
    const activeId = this.activeApprovalIds.get(pointerKey);
    if (activeId !== undefined && !input.supersedeIds.includes(activeId)) return false;
    if (input.supersedeIds.some((id) => this.approvals.get(id)?.status !== "active")) return false;
    for (const id of input.supersedeIds) {
      const existing = this.approvals.get(id)!;
      this.approvals.set(id, clone({ ...existing, status: "superseded", supersededAt: input.timestamp }));
    }
    this.approvals.set(input.newApproval._id, clone(input.newApproval));
    this.activeApprovalIds.set(pointerKey, input.newApproval._id);
    return true;
  }

  // --- Sessions -------------------------------------------------------------

  async getSession(sessionId: string): Promise<SessionRecord | null> {
    const session = this.sessions.get(sessionId);
    return session ? clone(session) : null;
  }

  async listSessionsByOwner(ownerKey: string, limit: number): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .filter((s) => s.sessionOwnerKey === ownerKey)
      .sort((a, b) => b._id.localeCompare(a._id))
      .slice(0, limit)
      .map(clone);
  }

  async listAllSessions(limit: number): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .sort((a, b) => b._id.localeCompare(a._id))
      .slice(0, limit)
      .map(clone);
  }

  async listActiveSessions(): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .filter((s) => isActiveSessionStatus(s.status))
      .sort((a, b) => a._id.localeCompare(b._id))
      .map(clone);
  }

  async listUncleanedTerminalSessions(limit: number): Promise<SessionRecord[]> {
    return [...this.sessions.values()]
      .filter((s) => !isActiveSessionStatus(s.status) && s.cleanedAt === undefined)
      .sort((a, b) => a.updatedAt - b.updatedAt || a._id.localeCompare(b._id))
      .slice(0, limit)
      .map(clone);
  }

  async getSessionWithEvents(
    sessionId: string,
    eventLimit: number,
  ): Promise<{ session: SessionRecord | null; events: SessionEventRecord[] }> {
    const session = this.sessions.get(sessionId);
    const list = this.events.get(sessionId) ?? [];
    const sorted = [...list].sort((a, b) => b._id.localeCompare(a._id)).slice(0, eventLimit);
    return { session: session ? clone(session) : null, events: sorted.map(clone) };
  }

  async requestSessionAtomic(input: {
    session: SessionRecord;
    progress: ProgressRecord;
    event: SessionEventRecord;
    maxActiveSessions: number;
  }): Promise<SessionAdmissionResult> {
    const ownerKey = input.session.sessionOwnerKey!;
    if (this.activeOwnerLocks.has(ownerKey)) {
      return { ok: false, reason: "owner-active" };
    }
    if (this.activeSessionCount >= input.maxActiveSessions) {
      return { ok: false, reason: "quota-reached" };
    }
    this.activeOwnerLocks.set(ownerKey, input.session._id);
    this.activeSessionCount += 1;
    this.sessions.set(input.session._id, clone(input.session));
    this.progress.set(input.session._id, clone(input.progress));
    this.events.set(input.session._id, [clone(input.event)]);
    return { ok: true, sessionId: input.session._id };
  }

  async transitionSession(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    patch: Partial<SessionRecord>;
    clearFields?: Array<"agentTokenHash" | "agentTokenExpiresAt">;
    releaseActiveSlot?: { ownerKey: string };
    requiredLease?: { name: string; holder: string };
    removeFromWorkQueue?: boolean;
    routeUpdate?: RouteRecord;
    progressPatch?: Partial<ProgressRecord>;
    event?: SessionEventRecord;
  }): Promise<boolean> {
    const existing = this.sessions.get(input.sessionId);
    if (!existing || existing.status !== input.expectedStatus) return false;
    if (input.requiredLease && this.leases.get(input.requiredLease.name)?.holder !== input.requiredLease.holder) {
      return false;
    }

    const updated: SessionRecord = { ...existing, ...input.patch };
    for (const field of input.clearFields ?? []) {
      delete updated[field];
    }

    if (input.releaseActiveSlot) {
      if (this.activeOwnerLocks.get(input.releaseActiveSlot.ownerKey) === input.sessionId) {
        this.activeOwnerLocks.delete(input.releaseActiveSlot.ownerKey);
      }
      if (this.activeSessionCount > 0) this.activeSessionCount -= 1;
    }

    this.sessions.set(input.sessionId, clone(updated));
    if (input.routeUpdate) {
      this.routes.set(input.routeUpdate.routeId, clone(input.routeUpdate));
    }
    if (input.progressPatch) {
      const prev = this.progress.get(input.sessionId);
      if (prev) this.progress.set(input.sessionId, clone({ ...prev, ...input.progressPatch }));
    }
    if (input.event) {
      const list = this.events.get(input.sessionId) ?? [];
      list.push(clone(input.event));
      this.events.set(input.sessionId, list);
    }
    return true;
  }

  async updateSessionMetadata(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    patch: Partial<SessionRecord>;
    routeUpdate?: RouteRecord;
  }): Promise<boolean> {
    return await this.transitionSession(input);
  }

  async appendSessionEvent(event: SessionEventRecord): Promise<void> {
    const list = this.events.get(event.sessionId) ?? [];
    list.push(clone(event));
    this.events.set(event.sessionId, list);
  }

  // --- Steps & Progress -----------------------------------------------------

  async getSessionAndSteps(
    sessionId: string,
  ): Promise<{ session: SessionRecord | null; steps: SessionStepRecord[] }> {
    const session = this.sessions.get(sessionId);
    const map = this.steps.get(sessionId);
    const steps = map ? [...map.values()].sort((a, b) => a.stepIndex - b.stepIndex).map(clone) : [];
    return { session: session ? clone(session) : null, steps };
  }

  async saveStepNavigation(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    expectedStep: number | undefined;
    currentStep: number;
    timestamp: number;
    startsExercise: boolean;
    progressPatch: {
      completedSteps: number;
      totalSteps: number;
      complete: boolean;
      updatedAt: number;
    };
    completion?: { ownerKey: string; labId: string; completedAt: number };
    exerciseTime?: ExerciseTimeRecord;
  }): Promise<boolean> {
    const existing = this.sessions.get(input.sessionId);
    if (existing?.status !== input.expectedStatus || existing.currentStep !== input.expectedStep) return false;
    this.sessions.set(
      input.sessionId,
      clone({
        ...existing,
        currentStep: input.currentStep,
        ...(input.startsExercise ? { exerciseStartedAt: existing.exerciseStartedAt ?? input.timestamp } : {}),
        ...(input.progressPatch.complete ? { completedAt: existing.completedAt ?? input.timestamp } : {}),
        updatedAt: input.timestamp,
      }),
    );
    const prev = this.progress.get(input.sessionId);
    if (prev) {
      this.progress.set(
        input.sessionId,
        clone({
          ...prev,
          completedSteps: input.progressPatch.completedSteps,
          totalSteps: input.progressPatch.totalSteps,
          ...(input.startsExercise
            ? { exerciseStartedAt: prev.exerciseStartedAt ?? input.progressPatch.updatedAt }
            : {}),
          ...(input.progressPatch.complete && !prev.completedAt
            ? { completedAt: input.progressPatch.updatedAt }
            : {}),
          updatedAt: input.progressPatch.updatedAt,
        }),
      );
    }
    if (input.completion) {
      let set = this.completions.get(input.completion.ownerKey);
      if (!set) {
        set = new Set();
        this.completions.set(input.completion.ownerKey, set);
      }
      set.add(input.completion.labId);
    }
    if (input.exerciseTime) this.exerciseTimes.set(input.sessionId, clone(input.exerciseTime));
    return true;
  }

  async saveStepResult(input: {
    sessionId: string;
    expectedStatus: SessionLifecycleStatus;
    expectedTokenHash: string;
    expectedAttempts: number | undefined;
    step: SessionStepRecord;
    event: SessionEventRecord;
    progressPatch: {
      completedSteps: number;
      totalSteps: number;
      complete: boolean;
      updatedAt: number;
    };
    completion?: { ownerKey: string; labId: string; completedAt: number };
  }): Promise<boolean> {
    const session = this.sessions.get(input.sessionId);
    if (session?.status !== input.expectedStatus || session.agentTokenHash !== input.expectedTokenHash) return false;
    let map = this.steps.get(input.sessionId);
    if (map?.get(input.step.stepIndex)?.attempts !== input.expectedAttempts) return false;
    if (!map) {
      map = new Map();
      this.steps.set(input.sessionId, map);
    }
    map.set(input.step.stepIndex, clone(input.step));
    await this.appendSessionEvent(input.event);
    const prev = this.progress.get(input.sessionId);
    if (prev) {
      this.progress.set(
        input.sessionId,
        clone({
          ...prev,
          completedSteps: input.progressPatch.completedSteps,
          totalSteps: input.progressPatch.totalSteps,
          ...(input.progressPatch.complete && !prev.completedAt
            ? { completedAt: input.progressPatch.updatedAt }
            : {}),
          updatedAt: input.progressPatch.updatedAt,
        }),
      );
    }
    if (input.completion) {
      let set = this.completions.get(input.completion.ownerKey);
      if (!set) {
        set = new Set();
        this.completions.set(input.completion.ownerKey, set);
      }
      set.add(input.completion.labId);
    }
    return true;
  }

  async listCompletedLabIds(ownerKey: string | null): Promise<string[]> {
    if (ownerKey !== null) {
      return [...(this.completions.get(ownerKey) ?? [])];
    }
    const all = new Set<string>();
    for (const set of this.completions.values()) {
      for (const labId of set) all.add(labId);
    }
    return [...all];
  }

  async listExerciseTimes(ownerKey: string | null): Promise<ExerciseTimeRecord[]> {
    return [...this.exerciseTimes.values()]
      .filter((time) => ownerKey === null || time.ownerKey === ownerKey)
      .map(clone);
  }

  async getProgressBySession(sessionId: string): Promise<ProgressRecord | null> {
    const record = this.progress.get(sessionId);
    return record ? clone(record) : null;
  }

  // --- Workspace Access -----------------------------------------------------

  async createBootstrapCodes(input: {
    codes: BootstrapCodeRecord[];
    event: SessionEventRecord;
  }): Promise<void> {
    for (const code of input.codes) {
      this.bootstrapCodes.set(code.codeHash, clone(code));
    }
    await this.appendSessionEvent(input.event);
  }

  async getBootstrapCodeByHash(codeHash: string): Promise<BootstrapCodeRecord | null> {
    const code = this.bootstrapCodes.get(codeHash);
    return code ? clone(code) : null;
  }

  async consumeBootstrapAtomic(input: {
    codeHash: string;
    consumedAt: number;
    grant: AccessGrantRecord;
    event: SessionEventRecord;
  }): Promise<ConsumeBootstrapResult> {
    const existing = this.bootstrapCodes.get(input.codeHash);
    if (!existing || existing.consumedAt !== undefined) {
      return { ok: false, reason: "already-consumed" };
    }
    this.bootstrapCodes.set(input.codeHash, clone({ ...existing, consumedAt: input.consumedAt }));
    this.grants.set(input.grant._id, clone(input.grant));
    await this.appendSessionEvent(input.event);
    return { ok: true };
  }

  async getAccessGrant(grantId: string): Promise<AccessGrantRecord | null> {
    const grant = this.grants.get(grantId);
    return grant ? clone(grant) : null;
  }

  async revokeAccessGrant(grantId: string, reason: string, timestamp: number): Promise<boolean> {
    const existing = this.grants.get(grantId);
    if (!existing || existing.status !== "active") return false;
    this.grants.set(
      grantId,
      clone({ ...existing, status: "revoked", revokedAt: timestamp, revokedReason: reason }),
    );
    return true;
  }

  async revokeAllActiveGrantsForSession(
    sessionId: string,
    reason: string,
    timestamp: number,
  ): Promise<number> {
    let revoked = 0;
    for (const grant of this.grants.values()) {
      if (grant.sessionId === sessionId && grant.status === "active") {
        if (await this.revokeAccessGrant(grant._id, reason, timestamp)) revoked += 1;
      }
    }
    return revoked;
  }

  async getRoute(routeId: string): Promise<RouteRecord | null> {
    const route = this.routes.get(routeId);
    return route ? clone(route) : null;
  }

  // --- Runners & Leases -----------------------------------------------------

  async upsertRunnerHeartbeat(heartbeat: RunnerHeartbeatRecord): Promise<RunnerHeartbeatRecord> {
    const key = `${heartbeat.runner}#${heartbeat.runnerId}`;
    const existing = this.heartbeats.get(key);
    const next: RunnerHeartbeatRecord = {
      ...heartbeat,
      createdAt: existing?.createdAt ?? heartbeat.createdAt,
    };
    this.heartbeats.set(key, clone(next));
    return clone(next);
  }

  async listRunnerHeartbeats(runner: "kubernetes"): Promise<RunnerHeartbeatRecord[]> {
    return [...this.heartbeats.values()].filter((hb) => hb.runner === runner).map(clone);
  }

  async getLease(name: string): Promise<LeaseRecord | null> {
    const lease = this.leases.get(name);
    return lease ? clone(lease) : null;
  }

  async acquireLease(input: {
    name: string;
    holder: string;
    now: number;
    expiresAt: number;
  }): Promise<boolean> {
    const existing = this.leases.get(input.name);
    if (existing && existing.holder !== input.holder && existing.expiresAt > input.now) {
      return false;
    }
    this.leases.set(input.name, {
      name: input.name,
      holder: input.holder,
      generation: (existing?.generation ?? 0) + 1,
      expiresAt: input.expiresAt,
      updatedAt: input.now,
    });
    return true;
  }
}
