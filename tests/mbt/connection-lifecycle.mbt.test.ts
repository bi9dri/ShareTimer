import { resolve } from "node:path";
import { expect, it } from "vite-plus/test";

import {
  type ConnectionEffect,
  type ConnectionMachineState,
  type ConnectionStatus,
  createConnectionState,
  type IncomingServerMessage,
  isPongOverdue,
  type PollOutcome,
  type SocketState,
  transitionConnection,
} from "../../src/frontend/connection-machine";
import type { PublicState } from "../../src/worker/domain/types";
import {
  type ItfBigInt,
  type ItfSet,
  type ItfVariant,
  itfInt,
  itfIntSet,
  itfOptInt,
  loadItfTraces,
} from "./itf";

type QuintStatus = ItfVariant<"Connecting" | "Online" | "Polling" | "Closed">;
type QuintSockState = ItfVariant<"SockNone" | "SockConnecting" | "SockOpen">;
type QuintWsMsg =
  | ItfVariant<"MsgPong">
  | ItfVariant<"MsgHello", ItfBigInt>
  | ItfVariant<"MsgState">
  | ItfVariant<"MsgClosed">
  | ItfVariant<"MsgTime">;
type QuintPollRes = ItfVariant<"PollState" | "PollNotFound" | "PollError">;

type QuintConnAction =
  | ItfVariant<"ActInit">
  | ItfVariant<"ActOpen">
  | ItfVariant<"ActWsOpen", ItfBigInt>
  | ItfVariant<"ActWsMessage", { sid: ItfBigInt; msg: QuintWsMsg }>
  | ItfVariant<"ActWsClose", ItfBigInt>
  | ItfVariant<"ActPingTick">
  | ItfVariant<"ActReconnectFire">
  | ItfVariant<"ActPollTick">
  | ItfVariant<"ActPollResponse", { reqId: ItfBigInt; outcome: QuintPollRes }>
  | ItfVariant<"ActWake">
  | ItfVariant<"ActShutdown">
  | ItfVariant<"ActAdvanceTime", ItfBigInt>;

interface ConnectionTraceState extends Record<string, unknown> {
  status: QuintStatus;
  stopped: boolean;
  activeSocketId: ItfVariant<"NoneInt" | "SomeInt">;
  socketState: QuintSockState;
  openSockets: ItfSet<ItfBigInt>;
  nextSocketId: ItfBigInt;
  attempt: ItfBigInt;
  failures: ItfBigInt;
  retryMs: ItfBigInt;
  lastPongAt: ItfBigInt;
  pollTicks: ItfBigInt;
  activePollReqId: ItfVariant<"NoneInt" | "SomeInt">;
  nextPollReqId: ItfBigInt;
  reconnectTimer: boolean;
  pingTimer: boolean;
  pollTimer: boolean;
  now: ItfBigInt;
  lastAction: QuintConnAction;
}

const TRACE_DIR = resolve(process.cwd(), "spec/.generated");
const ZERO_RANDOM = () => 0;

const SAMPLE_STATE: PublicState = {
  id: "V1StGXR8_Z5jdHi6B-myT",
  status: "running",
  durationMs: 60_000,
  endsAt: 100_000,
  remainingMs: null,
  alarmSound: "alarm",
  createdAt: 0,
  serverTime: 10_000,
};

function mapStatus(status: QuintStatus): ConnectionStatus {
  switch (status.tag) {
    case "Connecting":
      return "connecting";
    case "Online":
      return "online";
    case "Polling":
      return "polling";
    case "Closed":
      return "closed";
  }
}

function mapSocketState(socketState: QuintSockState): SocketState {
  switch (socketState.tag) {
    case "SockNone":
      return "none";
    case "SockConnecting":
      return "connecting";
    case "SockOpen":
      return "open";
  }
}

function mapWsMessage(msg: QuintWsMsg): IncomingServerMessage {
  switch (msg.tag) {
    case "MsgPong":
      return { type: "pong" };
    case "MsgHello":
      return { type: "hello", retryMs: itfInt(msg.value) };
    case "MsgState":
      return { type: "state", state: SAMPLE_STATE };
    case "MsgClosed":
      return { type: "closed" };
    case "MsgTime":
      return { type: "time" };
  }
}

function mapPollOutcome(outcome: QuintPollRes): PollOutcome {
  switch (outcome.tag) {
    case "PollState":
      return { type: "state", state: SAMPLE_STATE };
    case "PollNotFound":
      return { type: "notFound" };
    case "PollError":
      return { type: "error" };
  }
}

function assertMatchesQuintState(
  actual: ConnectionMachineState,
  expected: ConnectionTraceState,
  trackedOpenSockets: Set<number>,
): void {
  expect(actual.status).toBe(mapStatus(expected.status));
  expect(actual.stopped).toBe(expected.stopped);
  expect(actual.activeSocketId).toBe(itfOptInt(expected.activeSocketId));
  expect(actual.socketState).toBe(mapSocketState(expected.socketState));
  expect(actual.nextSocketId).toBe(itfInt(expected.nextSocketId));
  expect(actual.attempt).toBe(itfInt(expected.attempt));
  expect(actual.failures).toBe(itfInt(expected.failures));
  expect(actual.retryMs).toBe(itfInt(expected.retryMs));
  expect(actual.lastPongAt).toBe(itfInt(expected.lastPongAt));
  expect(actual.pollTicks).toBe(itfInt(expected.pollTicks));
  expect(actual.activePollReqId).toBe(itfOptInt(expected.activePollReqId));
  expect(actual.nextPollReqId).toBe(itfInt(expected.nextPollReqId));
  expect(actual.timers).toEqual({
    reconnect: expected.reconnectTimer,
    ping: expected.pingTimer,
    poll: expected.pollTimer,
  });

  const expectedOpen = itfIntSet(expected.openSockets);
  expect([...trackedOpenSockets].sort((a, b) => a - b)).toEqual(expectedOpen);
  expect(trackedOpenSockets.size).toBeLessThanOrEqual(1);
}

function applySocketEffects(
  effects: ConnectionEffect[],
  trackedOpenSockets: Set<number>,
  actionTag: QuintConnAction["tag"],
): void {
  for (const effect of effects) {
    if (effect.type === "openSocket") {
      trackedOpenSockets.add(effect.socketId);
    } else if (effect.type === "closeSocket" && actionTag !== "ActPingTick") {
      trackedOpenSockets.delete(effect.socketId);
    }
  }
}

it("replays all Quint connection_lifecycle ITF traces against connection-machine.ts", () => {
  const traces = loadItfTraces<ConnectionTraceState>(TRACE_DIR, "connection_");
  expect(traces.length).toBeGreaterThanOrEqual(20);

  for (const { trace } of traces) {
    const initial = trace.states[0]!;
    let state = createConnectionState(itfInt(initial.now));
    let now = itfInt(initial.now);
    const trackedOpenSockets = new Set<number>();

    assertMatchesQuintState(state, initial, trackedOpenSockets);

    for (let i = 1; i < trace.states.length; i++) {
      const step = trace.states[i]!;
      const action = step.lastAction;
      const wasStopped = state.stopped;
      let effects: ConnectionEffect[] = [];

      switch (action.tag) {
        case "ActInit":
          break;
        case "ActOpen": {
          const next = transitionConnection(state, { type: "open" }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActWsOpen": {
          const next = transitionConnection(
            state,
            { type: "wsOpen", socketId: itfInt(action.value), now },
            ZERO_RANDOM,
          );
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActWsMessage": {
          const next = transitionConnection(
            state,
            {
              type: "wsMessage",
              socketId: itfInt(action.value.sid),
              message: mapWsMessage(action.value.msg),
              now,
            },
            ZERO_RANDOM,
          );
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActWsClose": {
          const sid = itfInt(action.value);
          trackedOpenSockets.delete(sid);
          const next = transitionConnection(state, { type: "wsClose", socketId: sid }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActPingTick": {
          const prevState = state;
          const next = transitionConnection(state, { type: "pingTick", now }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          if (!prevState.stopped && prevState.timers.ping && prevState.status === "online" && prevState.socketState === "open") {
            if (isPongOverdue(prevState.lastPongAt, now)) {
              expect(effects).toEqual([
                { type: "closeSocket", socketId: prevState.activeSocketId!, code: 4000, reason: "pong timeout" },
              ]);
            } else {
              expect(effects).toEqual([{ type: "sendPing", socketId: prevState.activeSocketId! }]);
            }
          }
          break;
        }
        case "ActReconnectFire": {
          const next = transitionConnection(state, { type: "reconnectFire" }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActPollTick": {
          const next = transitionConnection(state, { type: "pollTick" }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActPollResponse": {
          const next = transitionConnection(
            state,
            {
              type: "pollResponse",
              reqId: itfInt(action.value.reqId),
              outcome: mapPollOutcome(action.value.outcome),
            },
            ZERO_RANDOM,
          );
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActWake": {
          const next = transitionConnection(state, { type: "wake" }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActShutdown": {
          const next = transitionConnection(state, { type: "shutdown" }, ZERO_RANDOM);
          state = next.state;
          effects = next.effects;
          break;
        }
        case "ActAdvanceTime":
          now += itfInt(action.value);
          break;
      }

      if (wasStopped) {
        expect(effects).toEqual([]);
      }
      applySocketEffects(effects, trackedOpenSockets, action.tag);
      assertMatchesQuintState(state, step, trackedOpenSockets);
    }
  }
});
