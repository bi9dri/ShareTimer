import type { PublicState } from "../worker/domain/types";
import {
  type ConnectionEffect,
  type ConnectionEvent,
  type ConnectionStatus,
  createConnectionState,
  type IncomingServerMessage,
  PING_INTERVAL_MS,
  POLL_INTERVAL_MS,
  transitionConnection,
} from "./connection-machine";

export {
  backoffDelay,
  type ConnectionEffect,
  type ConnectionEvent,
  type ConnectionMachineState,
  type ConnectionStatus,
  type ConnectionTimers,
  type ConnectionTransition,
  createConnectionState,
  DEFAULT_RETRY_MS,
  type IncomingServerMessage,
  isPongOverdue,
  MAX_BACKOFF_MS,
  MAX_WS_FAILURES,
  PING_INTERVAL_MS,
  POLL_INTERVAL_MS,
  POLL_WS_RETRY_TICKS,
  type PollOutcome,
  PONG_TIMEOUT_MS,
  type SocketState,
  transitionConnection,
} from "./connection-machine";

export interface ConnectionEvents {
  onState(state: PublicState): void;
  onStatus(status: ConnectionStatus): void;
}

function parseServerMessage(raw: unknown): IncomingServerMessage | null {
  if (raw === "pong") return { type: "pong" };
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null) return null;
    const message = parsed as { type?: unknown; data?: unknown };
    if (typeof message.type !== "string") return null;
    switch (message.type) {
      case "hello": {
        const retryMs = (message.data as { retryMs?: unknown } | null)?.retryMs;
        return typeof retryMs === "number" ? { type: "hello", retryMs } : { type: "hello" };
      }
      case "state":
        return { type: "state", state: message.data as PublicState };
      case "closed":
        return { type: "closed" };
      case "time":
        return { type: "time" };
      default:
        return null;
    }
  } catch {
    return null;
  }
}

export function connectSession(sessionId: string, events: ConnectionEvents): () => void {
  const socketUrl = `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/sessions/${sessionId}/ws`;

  let state = createConnectionState(Date.now());
  const sockets = new Map<number, WebSocket>();
  let reconnectTimer: number | null = null;
  let pingTimer: number | null = null;
  let pollTimer: number | null = null;

  function clearReconnect(): void {
    if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }

  function stopPinging(): void {
    if (pingTimer !== null) window.clearInterval(pingTimer);
    pingTimer = null;
  }

  function stopPolling(): void {
    if (pollTimer !== null) window.clearInterval(pollTimer);
    pollTimer = null;
  }

  function dispatch(event: ConnectionEvent): void {
    const next = transitionConnection(state, event);
    state = next.state;
    for (const effect of next.effects) {
      runEffect(effect);
    }
  }

  function openSocket(socketId: number): void {
    let ws: WebSocket;
    try {
      ws = new WebSocket(socketUrl);
    } catch {
      dispatch({ type: "wsClose", socketId });
      return;
    }
    sockets.set(socketId, ws);

    ws.addEventListener("open", () => {
      dispatch({ type: "wsOpen", socketId, now: Date.now() });
    });

    ws.addEventListener("message", (event) => {
      const message = parseServerMessage(event.data);
      if (message === null) return;
      dispatch({ type: "wsMessage", socketId, message, now: Date.now() });
    });

    ws.addEventListener("close", () => {
      sockets.delete(socketId);
      dispatch({ type: "wsClose", socketId });
    });

    ws.addEventListener("error", () => {});
  }

  async function fetchPoll(reqId: number): Promise<void> {
    try {
      const response = await fetch(`/api/sessions/${sessionId}`);
      if (response.status === 404) {
        dispatch({ type: "pollResponse", reqId, outcome: { type: "notFound" } });
        return;
      }
      if (!response.ok) {
        dispatch({ type: "pollResponse", reqId, outcome: { type: "error" } });
        return;
      }
      const body = (await response.json()) as { state: PublicState };
      dispatch({ type: "pollResponse", reqId, outcome: { type: "state", state: body.state } });
    } catch {
      dispatch({ type: "pollResponse", reqId, outcome: { type: "error" } });
    }
  }

  function runEffect(effect: ConnectionEffect): void {
    switch (effect.type) {
      case "status":
        events.onStatus(effect.status);
        break;
      case "state":
        events.onState(effect.state);
        break;
      case "openSocket":
        openSocket(effect.socketId);
        break;
      case "closeSocket": {
        const ws = sockets.get(effect.socketId);
        sockets.delete(effect.socketId);
        if (ws !== undefined) {
          try {
            if (effect.code !== undefined) ws.close(effect.code, effect.reason);
            else ws.close();
          } catch {}
        }
        break;
      }
      case "sendPing": {
        const ws = sockets.get(effect.socketId);
        if (ws !== undefined && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send("ping");
          } catch {}
        }
        break;
      }
      case "scheduleReconnect":
        clearReconnect();
        reconnectTimer = window.setTimeout(() => {
          reconnectTimer = null;
          dispatch({ type: "reconnectFire" });
        }, effect.delayMs);
        break;
      case "clearReconnect":
        clearReconnect();
        break;
      case "startPing":
        stopPinging();
        pingTimer = window.setInterval(() => {
          dispatch({ type: "pingTick", now: Date.now() });
        }, PING_INTERVAL_MS);
        break;
      case "stopPing":
        stopPinging();
        break;
      case "startPoll":
        stopPolling();
        pollTimer = window.setInterval(() => {
          dispatch({ type: "pollTick" });
        }, POLL_INTERVAL_MS);
        break;
      case "stopPoll":
        stopPolling();
        break;
      case "fetchPoll":
        void fetchPoll(effect.reqId);
        break;
    }
  }

  const onOnline = (): void => dispatch({ type: "wake" });
  const onVisibilityChange = (): void => {
    if (document.visibilityState === "visible") dispatch({ type: "wake" });
  };

  window.addEventListener("online", onOnline);
  document.addEventListener("visibilitychange", onVisibilityChange);

  dispatch({ type: "open" });

  return () => {
    window.removeEventListener("online", onOnline);
    document.removeEventListener("visibilitychange", onVisibilityChange);
    dispatch({ type: "shutdown" });
  };
}
