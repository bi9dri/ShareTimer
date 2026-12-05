import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

import type { AlarmSound } from "../../src/worker/domain/constants";
import {
  applyOp,
  createSession,
  expireIfDue,
  isDeletedByTtl,
  nextAlarmAt,
  toPublicState,
} from "../../src/worker/domain/session";
import type { OpRequest, Session, SessionStatus } from "../../src/worker/domain/types";
import { type ItfBigInt, type ItfVariant, itfInt, itfOptInt, loadItfTraces } from "./itf";

type QuintStatus = ItfVariant<"Idle" | "Running" | "Paused" | "Expired">;
type QuintAlarmSound = ItfVariant<"Alarm" | "Bell" | "Piano" | "Jingle">;
type QuintOpKind =
  | ItfVariant<"OpSet", { durationMs: ItfBigInt; sound: QuintAlarmSound }>
  | ItfVariant<"OpPause">
  | ItfVariant<"OpResume">
  | ItfVariant<"OpExtend", ItfBigInt>
  | ItfVariant<"OpSetAlarmSound", QuintAlarmSound>;

interface QuintSessionRecord {
  status: QuintStatus;
  durationMs: ItfBigInt;
  endsAt: ItfVariant<"NoneInt" | "SomeInt">;
  remainingMs: ItfVariant<"NoneInt" | "SomeInt">;
  alarmSound: QuintAlarmSound;
  lastAdminOpAt: ItfBigInt;
  createdAt: ItfBigInt;
}

type QuintAction =
  | ItfVariant<"ActInit">
  | ItfVariant<"ActInitialize">
  | ItfVariant<"ActAdminOp", { validToken: boolean; op: QuintOpKind; httpStatus: ItfBigInt }>
  | ItfVariant<"ActAlarmFire">
  | ItfVariant<"ActSnapshot", { found: boolean }>
  | ItfVariant<"ActWsConnect", { accepted: boolean }>
  | ItfVariant<"ActColdStartRecover">
  | ItfVariant<"ActAdvanceTime", ItfBigInt>;

interface SessionTraceState extends Record<string, unknown> {
  session: ItfVariant<"NoSession" | "ActiveSession", QuintSessionRecord>;
  scheduledAlarmAt: ItfVariant<"NoneInt" | "SomeInt">;
  now: ItfBigInt;
  lastAction: QuintAction;
}

const TRACE_DIR = resolve(process.cwd(), "spec/.generated");
const SESSION_ID = "V1StGXR8_Z5jdHi6B-myT";
const ADMIN_HASH = "expected-admin-hash";

function mapStatus(status: QuintStatus): SessionStatus {
  switch (status.tag) {
    case "Idle":
      return "idle";
    case "Running":
      return "running";
    case "Paused":
      return "paused";
    case "Expired":
      return "expired";
  }
}

function mapSound(sound: QuintAlarmSound): AlarmSound {
  switch (sound.tag) {
    case "Alarm":
      return "alarm";
    case "Bell":
      return "bell";
    case "Piano":
      return "piano";
    case "Jingle":
      return "jingle";
  }
}

function mapOp(op: QuintOpKind): OpRequest {
  switch (op.tag) {
    case "OpSet":
      return {
        type: "set",
        durationMs: itfInt(op.value.durationMs),
        alarmSound: mapSound(op.value.sound),
      };
    case "OpPause":
      return { type: "pause" };
    case "OpResume":
      return { type: "resume" };
    case "OpExtend":
      return { type: "extend", deltaMs: itfInt(op.value) };
    case "OpSetAlarmSound":
      return { type: "setAlarmSound", alarmSound: mapSound(op.value) };
  }
}

class SessionDoModel {
  session: Session | null = null;
  scheduledAlarmAt: number | null = null;
  now: number;

  constructor(initialNow: number) {
    this.now = initialNow;
  }

  private loadActive(): Session | null {
    if (this.session === null) return null;
    if (isDeletedByTtl(this.session, this.now)) {
      this.session = null;
      this.scheduledAlarmAt = null;
      return null;
    }
    return this.session;
  }

  initialize(): void {
    const created = createSession({ id: SESSION_ID, adminTokenHash: ADMIN_HASH, now: this.now });
    this.session = created;
    this.scheduledAlarmAt = nextAlarmAt(created);
  }

  applyAdminOp(validToken: boolean, op: OpRequest): number {
    const active = this.loadActive();
    if (active === null) return 404;
    if (!validToken) return 401;

    const outcome = applyOp(active, op, this.now);
    if (!outcome.ok) return 409;

    this.session = outcome.session;
    this.scheduledAlarmAt = nextAlarmAt(outcome.session);
    const pub = toPublicState(outcome.session, this.now);
    expect(pub).not.toHaveProperty("adminTokenHash");
    expect(pub).not.toHaveProperty("lastAdminOpAt");
    return 200;
  }

  alarmFire(): void {
    const active = this.loadActive();
    if (active === null) return;
    const current = expireIfDue(active, this.now);
    this.session = current;
    this.scheduledAlarmAt = nextAlarmAt(current);
  }

  snapshot(): boolean {
    const active = this.loadActive();
    if (active === null) return false;
    const pub = toPublicState(expireIfDue(active, this.now), this.now);
    expect(pub).not.toHaveProperty("adminTokenHash");
    expect(pub).not.toHaveProperty("lastAdminOpAt");
    return true;
  }

  wsConnect(): boolean {
    const active = this.loadActive();
    if (active === null) return false;
    const pub = toPublicState(expireIfDue(active, this.now), this.now);
    expect(pub).not.toHaveProperty("adminTokenHash");
    expect(pub).not.toHaveProperty("lastAdminOpAt");
    return true;
  }

  coldStartRecover(): void {
    const active = this.loadActive();
    if (active === null) return;
    this.scheduledAlarmAt = nextAlarmAt(active);
  }

  advanceTime(dt: number): void {
    this.now += dt;
  }
}

function assertMatchesQuintState(model: SessionDoModel, expected: SessionTraceState): void {
  expect(model.now).toBe(itfInt(expected.now));
  expect(model.scheduledAlarmAt).toBe(itfOptInt(expected.scheduledAlarmAt));

  if (expected.session.tag === "NoSession") {
    expect(model.session).toBeNull();
    return;
  }

  expect(model.session).not.toBeNull();
  const s = model.session!;
  const q = expected.session.value;
  expect(s.status).toBe(mapStatus(q.status));
  expect(s.durationMs).toBe(itfInt(q.durationMs));
  expect(s.endsAt).toBe(itfOptInt(q.endsAt));
  expect(s.remainingMs).toBe(itfOptInt(q.remainingMs));
  expect(s.alarmSound).toBe(mapSound(q.alarmSound));
  expect(s.lastAdminOpAt).toBe(itfInt(q.lastAdminOpAt));
  expect(s.createdAt).toBe(itfInt(q.createdAt));
}

it("replays all Quint session_lifecycle ITF traces against session.ts and DO model", () => {
  const traces = loadItfTraces<SessionTraceState>(TRACE_DIR, "session_");
  expect(traces.length).toBeGreaterThanOrEqual(20);

  for (const { trace } of traces) {
    const initial = trace.states[0]!;
    const model = new SessionDoModel(itfInt(initial.now));
    assertMatchesQuintState(model, initial);

    for (let i = 1; i < trace.states.length; i++) {
      const step = trace.states[i]!;
      const action = step.lastAction;

      switch (action.tag) {
        case "ActInit":
          break;
        case "ActInitialize":
          model.initialize();
          break;
        case "ActAdminOp": {
          const status = model.applyAdminOp(action.value.validToken, mapOp(action.value.op));
          expect(status).toBe(itfInt(action.value.httpStatus));
          break;
        }
        case "ActAlarmFire":
          model.alarmFire();
          break;
        case "ActSnapshot":
          expect(model.snapshot()).toBe(action.value.found);
          break;
        case "ActWsConnect":
          expect(model.wsConnect()).toBe(action.value.accepted);
          break;
        case "ActColdStartRecover":
          model.coldStartRecover();
          break;
        case "ActAdvanceTime":
          model.advanceTime(itfInt(action.value));
          break;
      }

      assertMatchesQuintState(model, step);
    }
  }
});
