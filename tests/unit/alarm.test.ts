import { afterEach, expect, it, vi } from "vite-plus/test";

import {
  ALARM_SOURCES,
  evaluateAlarm,
  initAlarmGate,
  SCHEDULE_LEAD_MS,
  scheduleOffsetSeconds,
  WebAudioAlarm,
} from "../../src/frontend/alarm";
import { ALARM_SOUNDS } from "../../src/worker/domain/constants";
import type { PublicState } from "../../src/worker/domain/types";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function state(patch: Partial<PublicState> = {}): PublicState {
  return {
    id: "V1StGXR8_Z5jdHi6B-myT",
    status: "running",
    durationMs: 60_000,
    endsAt: 1_000_000,
    remainingMs: null,
    alarmSound: "alarm",
    createdAt: 0,
    serverTime: 0,
    ...patch,
  };
}

it("does not fire for a timer that was already expired on arrival", () => {
  let gate = initAlarmGate();
  for (let i = 0; i < 3; i++) {
    const decision = evaluateAlarm(gate, state({ status: "expired", endsAt: null }), -1_000);
    expect(decision.fire).toBe(false);
    gate = decision.gate;
  }
});

it("waits for the lead window before scheduling", () => {
  const gate = initAlarmGate();
  expect(evaluateAlarm(gate, state(), SCHEDULE_LEAD_MS + 1).fire).toBe(false);
  expect(evaluateAlarm(gate, state(), SCHEDULE_LEAD_MS).fire).toBe(true);
});

it("fires exactly once for a timer generation", () => {
  const first = evaluateAlarm(initAlarmGate(), state(), 500);
  expect(first.fire).toBe(true);

  const second = evaluateAlarm(first.gate, state(), 400);
  expect(second.fire).toBe(false);

  const third = evaluateAlarm(second.gate, state(), -10);
  expect(third.fire).toBe(false);
});

it("still fires when a throttled tab wakes up late", () => {
  expect(evaluateAlarm(initAlarmGate(), state(), -5_000).fire).toBe(true);
});

it("arms a fresh generation when endsAt changes", () => {
  const armed = evaluateAlarm(initAlarmGate(), state(), 100);
  expect(armed.fire).toBe(true);

  const rescheduled = evaluateAlarm(armed.gate, state({ endsAt: 1_060_000 }), 59_000);
  expect(rescheduled.fire).toBe(false);

  expect(evaluateAlarm(rescheduled.gate, state({ endsAt: 1_060_000 }), 100).fire).toBe(true);
});

it("re-arms after a pause and resume cycle", () => {
  const armed = evaluateAlarm(initAlarmGate(), state(), 100);
  const paused = evaluateAlarm(armed.gate, state({ status: "paused", endsAt: null }), 0);
  expect(paused.gate.generation).toBeNull();

  const resumed = evaluateAlarm(paused.gate, state({ endsAt: 1_120_000 }), 100);
  expect(resumed.fire).toBe(true);
});

it("schedules the sound on the boundary, with no latency compensation", () => {
  expect(scheduleOffsetSeconds(1_500)).toBeCloseTo(1.5, 5);
  expect(scheduleOffsetSeconds(10)).toBeCloseTo(0.01, 5);
  expect(scheduleOffsetSeconds(-400)).toBe(0);
});

it("maps every alarm sound to a bundled file and nothing else", () => {
  expect(Object.keys(ALARM_SOURCES).sort()).toEqual([...ALARM_SOUNDS].sort());
  for (const sound of ALARM_SOUNDS) {
    expect(ALARM_SOURCES[sound]).toMatch(/^\/alarm\/[a-z]+\.wav$/);
  }
});

it("fires once when transitioning from running to expired before the lead window", () => {
  const running = evaluateAlarm(initAlarmGate(), state(), SCHEDULE_LEAD_MS + 5_000);
  expect(running.fire).toBe(false);

  const expired = evaluateAlarm(running.gate, state({ status: "expired", endsAt: null }), 0);
  expect(expired.fire).toBe(true);

  const repeated = evaluateAlarm(expired.gate, state({ status: "expired", endsAt: null }), 0);
  expect(repeated.fire).toBe(false);
});

it("does not re-fire on expired when already scheduled during running", () => {
  const scheduled = evaluateAlarm(initAlarmGate(), state(), 500);
  expect(scheduled.fire).toBe(true);

  const expired = evaluateAlarm(scheduled.gate, state({ status: "expired", endsAt: null }), 0);
  expect(expired.fire).toBe(false);
});

interface FakeAudioHarness {
  started: Array<{ buffer: unknown; when: number }>;
  advanceContextTime(seconds: number): void;
  resolveLoad(sound: string): void;
}

function setupFakeWebAudio(): FakeAudioHarness {
  const started: Array<{ buffer: unknown; when: number }> = [];
  const pendingFetches = new Map<string, Array<(response: Response) => void>>();
  let currentTime = 10;

  class FakeAudioContext {
    state: AudioContextState = "running";
    destination = {};
    get currentTime(): number {
      return currentTime;
    }
    createGain() {
      return { gain: { value: 1 }, connect() {} };
    }
    createBufferSource() {
      const source = {
        buffer: null as unknown,
        connect() {},
        start(when = 0) {
          started.push({ buffer: source.buffer, when });
        },
        stop() {},
      };
      return source;
    }
    async decodeAudioData(data: ArrayBuffer) {
      return { id: new TextDecoder().decode(data) } as unknown as AudioBuffer;
    }
    async resume() {
      this.state = "running";
    }
  }

  vi.stubGlobal("window", { AudioContext: FakeAudioContext });
  vi.stubGlobal("fetch", (url: string) => {
    return new Promise<Response>((resolve) => {
      const list = pendingFetches.get(url) ?? [];
      list.push(resolve);
      pendingFetches.set(url, list);
    });
  });

  return {
    started,
    advanceContextTime(seconds: number) {
      currentTime += seconds;
    },
    resolveLoad(sound: string) {
      const url = ALARM_SOURCES[sound as keyof typeof ALARM_SOURCES];
      const resolvers = pendingFetches.get(url) ?? [];
      pendingFetches.delete(url);
      for (const resolve of resolvers) {
        resolve(new Response(sound, { status: 200 }));
      }
    },
  };
}

it("does not start playback if stop() is called while audio is still loading", async () => {
  const harness = setupFakeWebAudio();
  const player = new WebAudioAlarm(0.8);

  player.play("alarm", 1.2);
  player.stop();
  harness.resolveLoad("alarm");
  await vi.waitFor(() => Promise.resolve());
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(harness.started).toEqual([]);
});

it("cancels an earlier in-flight play() when a newer play() is issued", async () => {
  const harness = setupFakeWebAudio();
  const player = new WebAudioAlarm(0.8);

  player.play("alarm", 1.0);
  player.play("bell", 0.5);
  harness.resolveLoad("bell");
  harness.resolveLoad("alarm");
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(harness.started).toHaveLength(1);
  expect(harness.started[0]?.buffer).toEqual({ id: "bell" });
});

it("preserves remaining offsetSeconds after async load completes", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(1_000);
  const harness = setupFakeWebAudio();
  const player = new WebAudioAlarm(0.8);

  player.play("alarm", 1.5);
  vi.advanceTimersByTime(400);
  harness.advanceContextTime(0.4);
  harness.resolveLoad("alarm");
  await vi.runAllTimersAsync();

  expect(harness.started).toHaveLength(1);
  expect(harness.started[0]?.when).toBeCloseTo(10.4 + 1.1, 5);
});
