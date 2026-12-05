import { expect, it } from "vite-plus/test";

import {
  backoffDelay,
  createConnectionState,
  isPongOverdue,
  MAX_BACKOFF_MS,
  MAX_WS_FAILURES,
  POLL_WS_RETRY_TICKS,
  PONG_TIMEOUT_MS,
  transitionConnection,
} from "../../src/frontend/connection";
import type { PublicState } from "../../src/worker/domain/types";

const SAMPLE_STATE: PublicState = {
  id: "V1StGXR8_Z5jdHi6B-myT",
  status: "running",
  durationMs: 60_000,
  endsAt: 10_060_000,
  remainingMs: null,
  alarmSound: "alarm",
  createdAt: 10_000_000,
  serverTime: 10_000_000,
};

const ZERO_RANDOM = () => 0;

it("grows the reconnect delay exponentially", () => {
  const delays = [0, 1, 2, 3].map((attempt) => backoffDelay(attempt, 1_000, ZERO_RANDOM));
  expect(delays).toEqual([500, 1_000, 2_000, 4_000]);
});

it("never exceeds the maximum backoff", () => {
  expect(backoffDelay(20, 1_000, () => 1)).toBe(MAX_BACKOFF_MS);
});

it("keeps jitter inside the halved window", () => {
  for (let attempt = 0; attempt < 10; attempt++) {
    const low = backoffDelay(attempt, 1_000, ZERO_RANDOM);
    const high = backoffDelay(attempt, 1_000, () => 1);
    expect(high).toBeGreaterThanOrEqual(low);
    expect(high).toBeLessThanOrEqual(Math.min(1_000 * 2 ** attempt, MAX_BACKOFF_MS));
  }
});

it("treats a silent pong as overdue", () => {
  expect(isPongOverdue(1_000, 1_000, 500)).toBe(false);
  expect(isPongOverdue(1_000, 1_500, 500)).toBe(false);
  expect(isPongOverdue(1_000, 1_501, 500)).toBe(true);
});

it("transitions from open to online and runs ping timer exclusively", () => {
  const opened = transitionConnection(createConnectionState(1_000), { type: "open" }, ZERO_RANDOM);
  expect(opened.state.status).toBe("connecting");
  expect(opened.state.activeSocketId).toBe(1);
  expect(opened.effects).toEqual([
    { type: "status", status: "connecting" },
    { type: "openSocket", socketId: 1 },
  ]);

  const online = transitionConnection(opened.state, { type: "wsOpen", socketId: 1, now: 2_000 }, ZERO_RANDOM);
  expect(online.state.status).toBe("online");
  expect(online.state.timers).toEqual({ reconnect: false, ping: true, poll: false });
  expect(online.effects).toEqual([
    { type: "status", status: "online" },
    { type: "startPing" },
  ]);

  const ping = transitionConnection(online.state, { type: "pingTick", now: 2_000 + PONG_TIMEOUT_MS }, ZERO_RANDOM);
  expect(ping.effects).toEqual([{ type: "sendPing", socketId: 1 }]);

  const pong = transitionConnection(
    ping.state,
    { type: "wsMessage", socketId: 1, message: { type: "pong" }, now: 3_000 + PONG_TIMEOUT_MS },
    ZERO_RANDOM,
  );
  expect(pong.state.lastPongAt).toBe(3_000 + PONG_TIMEOUT_MS);

  const overdue = transitionConnection(
    pong.state,
    { type: "pingTick", now: 3_001 + 2 * PONG_TIMEOUT_MS },
    ZERO_RANDOM,
  );
  expect(overdue.effects).toEqual([
    { type: "closeSocket", socketId: 1, code: 4000, reason: "pong timeout" },
  ]);
});

it("falls back to polling after MAX_WS_FAILURES consecutive failures", () => {
  let current = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM).state;

  for (let i = 1; i < MAX_WS_FAILURES; i++) {
    const failed = transitionConnection(
      current,
      { type: "wsClose", socketId: current.activeSocketId! },
      ZERO_RANDOM,
    );
    expect(failed.state.status).toBe("connecting");
    expect(failed.state.timers).toEqual({ reconnect: true, ping: false, poll: false });
    current = transitionConnection(failed.state, { type: "reconnectFire" }, ZERO_RANDOM).state;
  }

  const fallback = transitionConnection(
    current,
    { type: "wsClose", socketId: current.activeSocketId! },
    ZERO_RANDOM,
  );
  expect(fallback.state.status).toBe("polling");
  expect(fallback.state.timers).toEqual({ reconnect: false, ping: false, poll: true });
  expect(fallback.state.activePollReqId).toBe(1);
  expect(fallback.effects).toEqual([
    { type: "status", status: "polling" },
    { type: "startPoll" },
    { type: "fetchPoll", reqId: 1 },
  ]);
});

it("probes ws once every 6 poll ticks without starting reconnectTimer on failure", () => {
  let current = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM).state;
  for (let i = 0; i < MAX_WS_FAILURES; i++) {
    current = transitionConnection(
      current,
      { type: "wsClose", socketId: current.activeSocketId! },
      ZERO_RANDOM,
    ).state;
    if (i < MAX_WS_FAILURES - 1) {
      current = transitionConnection(current, { type: "reconnectFire" }, ZERO_RANDOM).state;
    }
  }

  for (let tick = 1; tick < POLL_WS_RETRY_TICKS; tick++) {
    const step = transitionConnection(current, { type: "pollTick" }, ZERO_RANDOM);
    expect(step.state.status).toBe("polling");
    expect(step.state.activeSocketId).toBeNull();
    expect(step.effects).toEqual([{ type: "fetchPoll", reqId: step.state.activePollReqId! }]);
    current = step.state;
  }

  const probe = transitionConnection(current, { type: "pollTick" }, ZERO_RANDOM);
  expect(probe.state.status).toBe("polling");
  expect(probe.state.timers).toEqual({ reconnect: false, ping: false, poll: true });
  expect(probe.state.activeSocketId).not.toBeNull();
  expect(probe.effects).toEqual([{ type: "openSocket", socketId: probe.state.activeSocketId! }]);

  const probeFailed = transitionConnection(
    probe.state,
    { type: "wsClose", socketId: probe.state.activeSocketId! },
    ZERO_RANDOM,
  );
  expect(probeFailed.state.status).toBe("polling");
  expect(probeFailed.state.activeSocketId).toBeNull();
  expect(probeFailed.state.timers).toEqual({ reconnect: false, ping: false, poll: true });
  expect(probeFailed.effects).toEqual([]);
});

it("closes the connecting socket on wake and ignores stale socket events", () => {
  const opened = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM);
  const firstSid = opened.state.activeSocketId!;

  const woken = transitionConnection(opened.state, { type: "wake" }, ZERO_RANDOM);
  const secondSid = woken.state.activeSocketId!;
  expect(secondSid).not.toBe(firstSid);
  expect(woken.effects).toEqual([
    { type: "closeSocket", socketId: firstSid },
    { type: "status", status: "connecting" },
    { type: "openSocket", socketId: secondSid },
  ]);

  const staleClose = transitionConnection(woken.state, { type: "wsClose", socketId: firstSid }, ZERO_RANDOM);
  expect(staleClose.state).toBe(woken.state);
  expect(staleClose.effects).toEqual([]);

  const online = transitionConnection(woken.state, { type: "wsOpen", socketId: secondSid, now: 1_000 }, ZERO_RANDOM);
  expect(online.state.status).toBe("online");

  const wakeWhileOnline = transitionConnection(online.state, { type: "wake" }, ZERO_RANDOM);
  expect(wakeWhileOnline.state).toBe(online.state);
  expect(wakeWhileOnline.effects).toEqual([]);
});

it("drops in-flight poll responses after ws recovery or shutdown", () => {
  let current = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM).state;
  for (let i = 0; i < MAX_WS_FAILURES; i++) {
    current = transitionConnection(
      current,
      { type: "wsClose", socketId: current.activeSocketId! },
      ZERO_RANDOM,
    ).state;
    if (i < MAX_WS_FAILURES - 1) {
      current = transitionConnection(current, { type: "reconnectFire" }, ZERO_RANDOM).state;
    }
  }
  const staleReqId = current.activePollReqId!;

  const woken = transitionConnection(current, { type: "wake" }, ZERO_RANDOM);
  const online = transitionConnection(
    woken.state,
    { type: "wsOpen", socketId: woken.state.activeSocketId!, now: 5_000 },
    ZERO_RANDOM,
  );
  const stalePollAfterRecovery = transitionConnection(
    online.state,
    { type: "pollResponse", reqId: staleReqId, outcome: { type: "state", state: SAMPLE_STATE } },
    ZERO_RANDOM,
  );
  expect(stalePollAfterRecovery.effects).toEqual([]);

  const shut = transitionConnection(online.state, { type: "shutdown" }, ZERO_RANDOM);
  expect(shut.state.stopped).toBe(true);
  expect(shut.state.status).toBe("closed");
  expect(shut.state.timers).toEqual({ reconnect: false, ping: false, poll: false });
  expect(shut.state.activeSocketId).toBeNull();

  const lateWake = transitionConnection(shut.state, { type: "wake" }, ZERO_RANDOM);
  expect(lateWake.state).toBe(shut.state);
  expect(lateWake.effects).toEqual([]);
});

it("closes cleanly on server closed message and poll 404", () => {
  const opened = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM);
  const online = transitionConnection(
    opened.state,
    { type: "wsOpen", socketId: opened.state.activeSocketId!, now: 1_000 },
    ZERO_RANDOM,
  );
  const updatedHello = transitionConnection(
    online.state,
    { type: "wsMessage", socketId: 1, message: { type: "hello", retryMs: 2_500 }, now: 1_100 },
    ZERO_RANDOM,
  );
  expect(updatedHello.state.retryMs).toBe(2_500);

  const serverClosed = transitionConnection(
    updatedHello.state,
    { type: "wsMessage", socketId: 1, message: { type: "closed" }, now: 1_200 },
    ZERO_RANDOM,
  );
  expect(serverClosed.state.stopped).toBe(true);
  expect(serverClosed.state.status).toBe("closed");
  expect(serverClosed.effects).toEqual([
    { type: "stopPing" },
    { type: "closeSocket", socketId: 1 },
    { type: "status", status: "closed" },
  ]);

  let polling = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM).state;
  for (let i = 0; i < MAX_WS_FAILURES; i++) {
    polling = transitionConnection(
      polling,
      { type: "wsClose", socketId: polling.activeSocketId! },
      ZERO_RANDOM,
    ).state;
    if (i < MAX_WS_FAILURES - 1) {
      polling = transitionConnection(polling, { type: "reconnectFire" }, ZERO_RANDOM).state;
    }
  }
  const notFound = transitionConnection(
    polling,
    { type: "pollResponse", reqId: polling.activePollReqId!, outcome: { type: "notFound" } },
    ZERO_RANDOM,
  );
  expect(notFound.state.stopped).toBe(true);
  expect(notFound.state.status).toBe("closed");
  expect(notFound.effects).toEqual([
    { type: "stopPoll" },
    { type: "status", status: "closed" },
  ]);
});

it("recovers to online when a polling ws probe succeeds and stops polling", () => {
  let current = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM).state;
  for (let i = 0; i < MAX_WS_FAILURES; i++) {
    current = transitionConnection(
      current,
      { type: "wsClose", socketId: current.activeSocketId! },
      ZERO_RANDOM,
    ).state;
    if (i < MAX_WS_FAILURES - 1) {
      current = transitionConnection(current, { type: "reconnectFire" }, ZERO_RANDOM).state;
    }
  }
  const statePoll = transitionConnection(
    current,
    { type: "pollResponse", reqId: current.activePollReqId!, outcome: { type: "state", state: SAMPLE_STATE } },
    ZERO_RANDOM,
  );
  expect(statePoll.effects).toEqual([{ type: "state", state: SAMPLE_STATE }]);
  expect(statePoll.state.activePollReqId).toBeNull();
  current = statePoll.state;

  for (let tick = 0; tick < POLL_WS_RETRY_TICKS; tick++) {
    current = transitionConnection(current, { type: "pollTick" }, ZERO_RANDOM).state;
  }

  const recovered = transitionConnection(
    current,
    { type: "wsOpen", socketId: current.activeSocketId!, now: 9_000 },
    ZERO_RANDOM,
  );
  expect(recovered.state.status).toBe("online");
  expect(recovered.state.timers).toEqual({ reconnect: false, ping: true, poll: false });
  expect(recovered.effects).toEqual([
    { type: "stopPoll" },
    { type: "status", status: "online" },
    { type: "startPing" },
  ]);
});

it("clears reconnect or poll timers on wake and shutdown without emitting closed on shutdown", () => {
  const opened = transitionConnection(createConnectionState(0), { type: "open" }, ZERO_RANDOM);
  const waitingReconnect = transitionConnection(
    opened.state,
    { type: "wsClose", socketId: opened.state.activeSocketId! },
    ZERO_RANDOM,
  );
  const wakeFromReconnect = transitionConnection(waitingReconnect.state, { type: "wake" }, ZERO_RANDOM);
  expect(wakeFromReconnect.effects).toEqual([
    { type: "clearReconnect" },
    { type: "status", status: "connecting" },
    { type: "openSocket", socketId: 2 },
  ]);

  const shutDuringReconnect = transitionConnection(waitingReconnect.state, { type: "shutdown" }, ZERO_RANDOM);
  expect(shutDuringReconnect.effects).toEqual([{ type: "clearReconnect" }]);

  const online = transitionConnection(
    wakeFromReconnect.state,
    { type: "wsOpen", socketId: 2, now: 1_000 },
    ZERO_RANDOM,
  );
  const msgState = transitionConnection(
    online.state,
    { type: "wsMessage", socketId: 2, message: { type: "state", state: SAMPLE_STATE }, now: 1_100 },
    ZERO_RANDOM,
  );
  expect(msgState.effects).toEqual([{ type: "state", state: SAMPLE_STATE }]);

  const msgStale = transitionConnection(
    online.state,
    { type: "wsMessage", socketId: 99, message: { type: "state", state: SAMPLE_STATE }, now: 1_100 },
    ZERO_RANDOM,
  );
  expect(msgStale.effects).toEqual([]);

  const strayReconnect = transitionConnection(online.state, { type: "reconnectFire" }, ZERO_RANDOM);
  expect(strayReconnect.effects).toEqual([]);

  const strayPoll = transitionConnection(online.state, { type: "pollTick" }, ZERO_RANDOM);
  expect(strayPoll.effects).toEqual([]);

  const shutOnline = transitionConnection(online.state, { type: "shutdown" }, ZERO_RANDOM);
  expect(shutOnline.effects).toEqual([
    { type: "stopPing" },
    { type: "closeSocket", socketId: 2 },
  ]);
});

