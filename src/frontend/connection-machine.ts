import type { PublicState } from "../worker/domain/types";

export const PING_INTERVAL_MS = 25_000;

export const PONG_TIMEOUT_MS = 45_000;

export const MAX_BACKOFF_MS = 30_000;

export const DEFAULT_RETRY_MS = 1_000;

export const POLL_INTERVAL_MS = 5_000;

export const POLL_WS_RETRY_TICKS = 6;

export const MAX_WS_FAILURES = 3;

export type ConnectionStatus = "connecting" | "online" | "polling" | "closed";

export type SocketState = "none" | "connecting" | "open";

export interface ConnectionTimers {
  reconnect: boolean;
  ping: boolean;
  poll: boolean;
}

export interface ConnectionMachineState {
  status: ConnectionStatus;
  stopped: boolean;
  activeSocketId: number | null;
  socketState: SocketState;
  nextSocketId: number;
  attempt: number;
  failures: number;
  retryMs: number;
  lastPongAt: number;
  pollTicks: number;
  activePollReqId: number | null;
  nextPollReqId: number;
  timers: ConnectionTimers;
}

export type IncomingServerMessage =
  | { type: "pong" }
  | { type: "hello"; retryMs?: number }
  | { type: "state"; state: PublicState }
  | { type: "closed" }
  | { type: "time" };

export type PollOutcome =
  | { type: "state"; state: PublicState }
  | { type: "notFound" }
  | { type: "error" };

export type ConnectionEvent =
  | { type: "open" }
  | { type: "wsOpen"; socketId: number; now: number }
  | { type: "wsMessage"; socketId: number; message: IncomingServerMessage; now: number }
  | { type: "wsClose"; socketId: number }
  | { type: "pingTick"; now: number }
  | { type: "reconnectFire" }
  | { type: "pollTick" }
  | { type: "pollResponse"; reqId: number; outcome: PollOutcome }
  | { type: "wake" }
  | { type: "shutdown" };

export type ConnectionEffect =
  | { type: "status"; status: ConnectionStatus }
  | { type: "state"; state: PublicState }
  | { type: "openSocket"; socketId: number }
  | { type: "closeSocket"; socketId: number; code?: number; reason?: string }
  | { type: "sendPing"; socketId: number }
  | { type: "scheduleReconnect"; delayMs: number }
  | { type: "clearReconnect" }
  | { type: "startPing" }
  | { type: "stopPing" }
  | { type: "startPoll" }
  | { type: "stopPoll" }
  | { type: "fetchPoll"; reqId: number };

export interface ConnectionTransition {
  state: ConnectionMachineState;
  effects: ConnectionEffect[];
}

export function backoffDelay(
  attempt: number,
  baseMs: number,
  random: () => number = Math.random,
): number {
  const capped = Math.min(baseMs * 2 ** attempt, MAX_BACKOFF_MS);
  return capped / 2 + random() * (capped / 2);
}

export function isPongOverdue(
  lastPongAt: number,
  now: number,
  timeoutMs: number = PONG_TIMEOUT_MS,
): boolean {
  return now - lastPongAt > timeoutMs;
}

export function createConnectionState(now: number): ConnectionMachineState {
  return {
    status: "connecting",
    stopped: false,
    activeSocketId: null,
    socketState: "none",
    nextSocketId: 1,
    attempt: 0,
    failures: 0,
    retryMs: DEFAULT_RETRY_MS,
    lastPongAt: now,
    pollTicks: 0,
    activePollReqId: null,
    nextPollReqId: 1,
    timers: {
      reconnect: false,
      ping: false,
      poll: false,
    },
  };
}

function openFreshSocket(
  state: ConnectionMachineState,
  overrides: Partial<Pick<ConnectionMachineState, "attempt" | "failures">>,
): ConnectionTransition {
  const effects: ConnectionEffect[] = [];
  if (state.timers.reconnect) effects.push({ type: "clearReconnect" });
  if (state.timers.ping) effects.push({ type: "stopPing" });
  if (state.timers.poll) effects.push({ type: "stopPoll" });
  if (state.activeSocketId !== null) {
    effects.push({ type: "closeSocket", socketId: state.activeSocketId });
  }

  const socketId = state.nextSocketId;
  effects.push({ type: "status", status: "connecting" });
  effects.push({ type: "openSocket", socketId });

  return {
    state: {
      ...state,
      ...overrides,
      status: "connecting",
      activeSocketId: socketId,
      socketState: "connecting",
      nextSocketId: socketId + 1,
      pollTicks: 0,
      activePollReqId: null,
      timers: {
        reconnect: false,
        ping: false,
        poll: false,
      },
    },
    effects,
  };
}

function terminate(state: ConnectionMachineState, emitClosedStatus: boolean): ConnectionTransition {
  const effects: ConnectionEffect[] = [];
  if (state.timers.reconnect) effects.push({ type: "clearReconnect" });
  if (state.timers.ping) effects.push({ type: "stopPing" });
  if (state.timers.poll) effects.push({ type: "stopPoll" });
  if (state.activeSocketId !== null) {
    effects.push({ type: "closeSocket", socketId: state.activeSocketId });
  }
  if (emitClosedStatus) {
    effects.push({ type: "status", status: "closed" });
  }

  return {
    state: {
      ...state,
      status: "closed",
      stopped: true,
      activeSocketId: null,
      socketState: "none",
      pollTicks: 0,
      activePollReqId: null,
      timers: {
        reconnect: false,
        ping: false,
        poll: false,
      },
    },
    effects,
  };
}

export function transitionConnection(
  state: ConnectionMachineState,
  event: ConnectionEvent,
  random: () => number = Math.random,
): ConnectionTransition {
  if (state.stopped) {
    return { state, effects: [] };
  }

  switch (event.type) {
    case "open":
      return openFreshSocket(state, {});

    case "reconnectFire": {
      if (!state.timers.reconnect || state.status !== "connecting") {
        return { state, effects: [] };
      }
      return openFreshSocket(
        {
          ...state,
          timers: { ...state.timers, reconnect: false },
        },
        {},
      );
    }

    case "wsOpen": {
      if (event.socketId !== state.activeSocketId || state.socketState !== "connecting") {
        return { state, effects: [] };
      }
      const effects: ConnectionEffect[] = [];
      if (state.timers.poll) effects.push({ type: "stopPoll" });
      effects.push({ type: "status", status: "online" });
      effects.push({ type: "startPing" });

      return {
        state: {
          ...state,
          status: "online",
          socketState: "open",
          attempt: 0,
          failures: 0,
          lastPongAt: event.now,
          pollTicks: 0,
          activePollReqId: null,
          timers: {
            reconnect: false,
            ping: true,
            poll: false,
          },
        },
        effects,
      };
    }

    case "wsMessage": {
      if (event.socketId !== state.activeSocketId || state.socketState !== "open") {
        return { state, effects: [] };
      }
      switch (event.message.type) {
        case "pong":
          return {
            state: { ...state, lastPongAt: event.now },
            effects: [],
          };
        case "hello":
          return {
            state: {
              ...state,
              retryMs: event.message.retryMs ?? state.retryMs,
            },
            effects: [],
          };
        case "state":
          return {
            state,
            effects: [{ type: "state", state: event.message.state }],
          };
        case "closed":
          return terminate(state, true);
        case "time":
          return { state, effects: [] };
      }
    }

    case "wsClose": {
      if (event.socketId !== state.activeSocketId) {
        return { state, effects: [] };
      }
      const effects: ConnectionEffect[] = [];
      if (state.timers.ping) effects.push({ type: "stopPing" });

      if (state.status === "polling") {
        return {
          state: {
            ...state,
            activeSocketId: null,
            socketState: "none",
            timers: {
              reconnect: false,
              ping: false,
              poll: state.timers.poll,
            },
          },
          effects,
        };
      }

      const failures = state.failures + 1;
      if (failures >= MAX_WS_FAILURES) {
        const reqId = state.nextPollReqId;
        effects.push({ type: "status", status: "polling" });
        effects.push({ type: "startPoll" });
        effects.push({ type: "fetchPoll", reqId });
        return {
          state: {
            ...state,
            status: "polling",
            activeSocketId: null,
            socketState: "none",
            failures,
            pollTicks: 0,
            activePollReqId: reqId,
            nextPollReqId: reqId + 1,
            timers: {
              reconnect: false,
              ping: false,
              poll: true,
            },
          },
          effects,
        };
      }

      const delayMs = backoffDelay(state.attempt, state.retryMs, random);
      effects.push({ type: "status", status: "connecting" });
      effects.push({ type: "scheduleReconnect", delayMs });
      return {
        state: {
          ...state,
          status: "connecting",
          activeSocketId: null,
          socketState: "none",
          attempt: state.attempt + 1,
          failures,
          timers: {
            reconnect: true,
            ping: false,
            poll: false,
          },
        },
        effects,
      };
    }

    case "pingTick": {
      if (
        !state.timers.ping ||
        state.status !== "online" ||
        state.activeSocketId === null ||
        state.socketState !== "open"
      ) {
        return { state, effects: [] };
      }
      if (isPongOverdue(state.lastPongAt, event.now)) {
        return {
          state,
          effects: [
            {
              type: "closeSocket",
              socketId: state.activeSocketId,
              code: 4000,
              reason: "pong timeout",
            },
          ],
        };
      }
      return {
        state,
        effects: [{ type: "sendPing", socketId: state.activeSocketId }],
      };
    }

    case "pollTick": {
      if (!state.timers.poll || state.status !== "polling") {
        return { state, effects: [] };
      }
      const pollTicks = state.pollTicks + 1;
      if (pollTicks % POLL_WS_RETRY_TICKS === 0 && state.activeSocketId === null) {
        const socketId = state.nextSocketId;
        return {
          state: {
            ...state,
            pollTicks,
            activeSocketId: socketId,
            socketState: "connecting",
            nextSocketId: socketId + 1,
          },
          effects: [{ type: "openSocket", socketId }],
        };
      }
      const reqId = state.nextPollReqId;
      return {
        state: {
          ...state,
          pollTicks,
          activePollReqId: reqId,
          nextPollReqId: reqId + 1,
        },
        effects: [{ type: "fetchPoll", reqId }],
      };
    }

    case "pollResponse": {
      if (state.status !== "polling" || state.activePollReqId !== event.reqId) {
        return { state, effects: [] };
      }
      if (event.outcome.type === "notFound") {
        return terminate(state, true);
      }
      if (event.outcome.type === "state") {
        return {
          state: { ...state, activePollReqId: null },
          effects: [{ type: "state", state: event.outcome.state }],
        };
      }
      return {
        state: { ...state, activePollReqId: null },
        effects: [],
      };
    }

    case "wake": {
      if (state.status === "online" && state.socketState === "open") {
        return { state, effects: [] };
      }
      return openFreshSocket(state, { attempt: 0, failures: 0 });
    }

    case "shutdown":
      return terminate(state, false);
  }
}
