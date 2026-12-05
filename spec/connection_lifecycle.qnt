module connection_lifecycle {
  pure val PING_INTERVAL_MS = 25000
  pure val PONG_TIMEOUT_MS = 45000
  pure val MAX_WS_FAILURES = 3
  pure val POLL_WS_RETRY_TICKS = 6
  pure val DEFAULT_RETRY_MS = 1000

  type ConnStatus = Connecting | Online | Polling | Closed

  type SockState = SockNone | SockConnecting | SockOpen

  type OptInt = NoneInt | SomeInt(int)

  type WsMsg = MsgPong | MsgHello(int) | MsgState | MsgClosed | MsgTime

  type PollRes = PollState | PollNotFound | PollError

  type ConnAction =
    | ActInit
    | ActOpen
    | ActWsOpen(int)
    | ActWsMessage({ sid: int, msg: WsMsg })
    | ActWsClose(int)
    | ActPingTick
    | ActReconnectFire
    | ActPollTick
    | ActPollResponse({ reqId: int, outcome: PollRes })
    | ActWake
    | ActShutdown
    | ActAdvanceTime(int)

  var status: ConnStatus
  var stopped: bool
  var activeSocketId: OptInt
  var socketState: SockState
  var openSockets: Set[int]
  var staleSockets: Set[int]
  var nextSocketId: int
  var attempt: int
  var failures: int
  var retryMs: int
  var lastPongAt: int
  var pollTicks: int
  var activePollReqId: OptInt
  var inFlightPolls: Set[int]
  var nextPollReqId: int
  var reconnectTimer: bool
  var pingTimer: bool
  var pollTimer: bool
  var now: int
  var stateEmittedWhileStopped: bool
  var lastAction: ConnAction

  pure def isPongOverdue(lastAt: int, currentNow: int): bool =
    currentNow - lastAt > PONG_TIMEOUT_MS

  action noop(act: ConnAction): bool = all {
    status' = status,
    stopped' = stopped,
    activeSocketId' = activeSocketId,
    socketState' = socketState,
    openSockets' = openSockets,
    staleSockets' = staleSockets,
    nextSocketId' = nextSocketId,
    attempt' = attempt,
    failures' = failures,
    retryMs' = retryMs,
    lastPongAt' = lastPongAt,
    pollTicks' = pollTicks,
    activePollReqId' = activePollReqId,
    inFlightPolls' = inFlightPolls,
    nextPollReqId' = nextPollReqId,
    reconnectTimer' = reconnectTimer,
    pingTimer' = pingTimer,
    pollTimer' = pollTimer,
    now' = now,
    stateEmittedWhileStopped' = stateEmittedWhileStopped,
    lastAction' = act,
  }

  action openFresh(newAttempt: int, newFailures: int, act: ConnAction): bool = {
    val sid = nextSocketId
    val closedStale = match activeSocketId {
      | SomeInt(oldSid) => staleSockets.union(Set(oldSid))
      | NoneInt => staleSockets
    }
    all {
      status' = Connecting,
      stopped' = false,
      activeSocketId' = SomeInt(sid),
      socketState' = SockConnecting,
      openSockets' = Set(sid),
      staleSockets' = closedStale,
      nextSocketId' = sid + 1,
      attempt' = newAttempt,
      failures' = newFailures,
      retryMs' = retryMs,
      lastPongAt' = lastPongAt,
      pollTicks' = 0,
      activePollReqId' = NoneInt,
      inFlightPolls' = inFlightPolls,
      nextPollReqId' = nextPollReqId,
      reconnectTimer' = false,
      pingTimer' = false,
      pollTimer' = false,
      now' = now,
      stateEmittedWhileStopped' = stateEmittedWhileStopped,
      lastAction' = act,
    }
  }

  action terminateState(act: ConnAction): bool = {
    val closedStale = match activeSocketId {
      | SomeInt(oldSid) => staleSockets.union(Set(oldSid))
      | NoneInt => staleSockets
    }
    all {
      status' = Closed,
      stopped' = true,
      activeSocketId' = NoneInt,
      socketState' = SockNone,
      openSockets' = Set(),
      staleSockets' = closedStale,
      nextSocketId' = nextSocketId,
      attempt' = attempt,
      failures' = failures,
      retryMs' = retryMs,
      lastPongAt' = lastPongAt,
      pollTicks' = 0,
      activePollReqId' = NoneInt,
      inFlightPolls' = inFlightPolls,
      nextPollReqId' = nextPollReqId,
      reconnectTimer' = false,
      pingTimer' = false,
      pollTimer' = false,
      now' = now,
      stateEmittedWhileStopped' = stateEmittedWhileStopped,
      lastAction' = act,
    }
  }

  action init = all {
    status' = Connecting,
    stopped' = false,
    activeSocketId' = NoneInt,
    socketState' = SockNone,
    openSockets' = Set(),
    staleSockets' = Set(),
    nextSocketId' = 1,
    attempt' = 0,
    failures' = 0,
    retryMs' = DEFAULT_RETRY_MS,
    lastPongAt' = 0,
    pollTicks' = 0,
    activePollReqId' = NoneInt,
    inFlightPolls' = Set(),
    nextPollReqId' = 1,
    reconnectTimer' = false,
    pingTimer' = false,
    pollTimer' = false,
    now' = 0,
    stateEmittedWhileStopped' = false,
    lastAction' = ActInit,
  }

  action openInitial =
    if (stopped) {
      noop(ActOpen)
    } else {
      openFresh(attempt, failures, ActOpen)
    }

  action wsOpenBy(sid: int): bool =
    if (stopped or activeSocketId != SomeInt(sid) or socketState != SockConnecting) {
      noop(ActWsOpen(sid))
    } else all {
      status' = Online,
      stopped' = false,
      activeSocketId' = SomeInt(sid),
      socketState' = SockOpen,
      openSockets' = openSockets,
      staleSockets' = staleSockets,
      nextSocketId' = nextSocketId,
      attempt' = 0,
      failures' = 0,
      retryMs' = retryMs,
      lastPongAt' = now,
      pollTicks' = 0,
      activePollReqId' = NoneInt,
      inFlightPolls' = inFlightPolls,
      nextPollReqId' = nextPollReqId,
      reconnectTimer' = false,
      pingTimer' = true,
      pollTimer' = false,
      now' = now,
      stateEmittedWhileStopped' = stateEmittedWhileStopped,
      lastAction' = ActWsOpen(sid),
    }

  action wsOpen = {
    val candidates = openSockets.union(staleSockets)
    all {
      candidates.size() > 0,
      nondet sid = oneOf(candidates)
      wsOpenBy(sid),
    }
  }

  action wsMessageBy(sid: int, msg: WsMsg): bool = {
    val act = ActWsMessage({ sid: sid, msg: msg })
    if (stopped or activeSocketId != SomeInt(sid) or socketState != SockOpen) {
      noop(act)
    } else match msg {
      | MsgPong => all {
          status' = status,
          stopped' = stopped,
          activeSocketId' = activeSocketId,
          socketState' = socketState,
          openSockets' = openSockets,
          staleSockets' = staleSockets,
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = failures,
          retryMs' = retryMs,
          lastPongAt' = now,
          pollTicks' = pollTicks,
          activePollReqId' = activePollReqId,
          inFlightPolls' = inFlightPolls,
          nextPollReqId' = nextPollReqId,
          reconnectTimer' = reconnectTimer,
          pingTimer' = pingTimer,
          pollTimer' = pollTimer,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = act,
        }
      | MsgHello(nextRetry) => all {
          status' = status,
          stopped' = stopped,
          activeSocketId' = activeSocketId,
          socketState' = socketState,
          openSockets' = openSockets,
          staleSockets' = staleSockets,
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = failures,
          retryMs' = nextRetry,
          lastPongAt' = lastPongAt,
          pollTicks' = pollTicks,
          activePollReqId' = activePollReqId,
          inFlightPolls' = inFlightPolls,
          nextPollReqId' = nextPollReqId,
          reconnectTimer' = reconnectTimer,
          pingTimer' = pingTimer,
          pollTimer' = pollTimer,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = act,
        }
      | MsgState => noop(act)
      | MsgTime => noop(act)
      | MsgClosed => terminateState(act)
    }
  }

  action wsMessage = {
    val candidates = openSockets.union(staleSockets)
    all {
      candidates.size() > 0,
      nondet sid = oneOf(candidates)
      nondet msg = oneOf(Set(MsgPong, MsgHello(2000), MsgState, MsgClosed, MsgTime))
      wsMessageBy(sid, msg),
    }
  }

  action wsCloseBy(sid: int): bool = {
    val act = ActWsClose(sid)
    if (stopped or activeSocketId != SomeInt(sid)) {
      noop(act)
    } else if (status == Polling) all {
      status' = Polling,
      stopped' = false,
      activeSocketId' = NoneInt,
      socketState' = SockNone,
      openSockets' = openSockets.exclude(Set(sid)),
      staleSockets' = staleSockets.union(Set(sid)),
      nextSocketId' = nextSocketId,
      attempt' = attempt,
      failures' = failures,
      retryMs' = retryMs,
      lastPongAt' = lastPongAt,
      pollTicks' = pollTicks,
      activePollReqId' = activePollReqId,
      inFlightPolls' = inFlightPolls,
      nextPollReqId' = nextPollReqId,
      reconnectTimer' = false,
      pingTimer' = false,
      pollTimer' = pollTimer,
      now' = now,
      stateEmittedWhileStopped' = stateEmittedWhileStopped,
      lastAction' = act,
    } else {
      val nextFailures = failures + 1
      if (nextFailures >= MAX_WS_FAILURES) {
        val reqId = nextPollReqId
        all {
          status' = Polling,
          stopped' = false,
          activeSocketId' = NoneInt,
          socketState' = SockNone,
          openSockets' = openSockets.exclude(Set(sid)),
          staleSockets' = staleSockets.union(Set(sid)),
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = nextFailures,
          retryMs' = retryMs,
          lastPongAt' = lastPongAt,
          pollTicks' = 0,
          activePollReqId' = SomeInt(reqId),
          inFlightPolls' = inFlightPolls.union(Set(reqId)),
          nextPollReqId' = reqId + 1,
          reconnectTimer' = false,
          pingTimer' = false,
          pollTimer' = true,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = act,
        }
      } else all {
        status' = Connecting,
        stopped' = false,
        activeSocketId' = NoneInt,
        socketState' = SockNone,
        openSockets' = openSockets.exclude(Set(sid)),
        staleSockets' = staleSockets.union(Set(sid)),
        nextSocketId' = nextSocketId,
        attempt' = attempt + 1,
        failures' = nextFailures,
        retryMs' = retryMs,
        lastPongAt' = lastPongAt,
        pollTicks' = pollTicks,
        activePollReqId' = activePollReqId,
        inFlightPolls' = inFlightPolls,
        nextPollReqId' = nextPollReqId,
        reconnectTimer' = true,
        pingTimer' = false,
        pollTimer' = false,
        now' = now,
        stateEmittedWhileStopped' = stateEmittedWhileStopped,
        lastAction' = act,
      }
    }
  }

  action wsClose = {
    val candidates = openSockets.union(staleSockets)
    all {
      candidates.size() > 0,
      nondet sid = oneOf(candidates)
      wsCloseBy(sid),
    }
  }

  action pingTick =
    if (stopped or not(pingTimer) or status != Online or socketState != SockOpen) {
      noop(ActPingTick)
    } else {
      noop(ActPingTick)
    }

  action reconnectFire =
    if (stopped or not(reconnectTimer) or status != Connecting) {
      noop(ActReconnectFire)
    } else {
      openFresh(attempt, failures, ActReconnectFire)
    }

  action pollTick =
    if (stopped or not(pollTimer) or status != Polling) {
      noop(ActPollTick)
    } else {
      val nextTicks = pollTicks + 1
      if (nextTicks % POLL_WS_RETRY_TICKS == 0 and activeSocketId == NoneInt) {
        val sid = nextSocketId
        all {
          status' = Polling,
          stopped' = false,
          activeSocketId' = SomeInt(sid),
          socketState' = SockConnecting,
          openSockets' = openSockets.union(Set(sid)),
          staleSockets' = staleSockets,
          nextSocketId' = sid + 1,
          attempt' = attempt,
          failures' = failures,
          retryMs' = retryMs,
          lastPongAt' = lastPongAt,
          pollTicks' = nextTicks,
          activePollReqId' = activePollReqId,
          inFlightPolls' = inFlightPolls,
          nextPollReqId' = nextPollReqId,
          reconnectTimer' = false,
          pingTimer' = false,
          pollTimer' = true,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = ActPollTick,
        }
      } else {
        val reqId = nextPollReqId
        all {
          status' = Polling,
          stopped' = false,
          activeSocketId' = activeSocketId,
          socketState' = socketState,
          openSockets' = openSockets,
          staleSockets' = staleSockets,
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = failures,
          retryMs' = retryMs,
          lastPongAt' = lastPongAt,
          pollTicks' = nextTicks,
          activePollReqId' = SomeInt(reqId),
          inFlightPolls' = inFlightPolls.union(Set(reqId)),
          nextPollReqId' = reqId + 1,
          reconnectTimer' = false,
          pingTimer' = false,
          pollTimer' = true,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = ActPollTick,
        }
      }
    }

  action pollResponseBy(reqId: int, outcome: PollRes): bool = {
    val act = ActPollResponse({ reqId: reqId, outcome: outcome })
    if (stopped or status != Polling or activePollReqId != SomeInt(reqId)) {
      noop(act)
    } else match outcome {
      | PollNotFound => terminateState(act)
      | PollState => all {
          status' = status,
          stopped' = stopped,
          activeSocketId' = activeSocketId,
          socketState' = socketState,
          openSockets' = openSockets,
          staleSockets' = staleSockets,
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = failures,
          retryMs' = retryMs,
          lastPongAt' = lastPongAt,
          pollTicks' = pollTicks,
          activePollReqId' = NoneInt,
          inFlightPolls' = inFlightPolls.exclude(Set(reqId)),
          nextPollReqId' = nextPollReqId,
          reconnectTimer' = reconnectTimer,
          pingTimer' = pingTimer,
          pollTimer' = pollTimer,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = act,
        }
      | PollError => all {
          status' = status,
          stopped' = stopped,
          activeSocketId' = activeSocketId,
          socketState' = socketState,
          openSockets' = openSockets,
          staleSockets' = staleSockets,
          nextSocketId' = nextSocketId,
          attempt' = attempt,
          failures' = failures,
          retryMs' = retryMs,
          lastPongAt' = lastPongAt,
          pollTicks' = pollTicks,
          activePollReqId' = NoneInt,
          inFlightPolls' = inFlightPolls.exclude(Set(reqId)),
          nextPollReqId' = nextPollReqId,
          reconnectTimer' = reconnectTimer,
          pingTimer' = pingTimer,
          pollTimer' = pollTimer,
          now' = now,
          stateEmittedWhileStopped' = stateEmittedWhileStopped,
          lastAction' = act,
        }
    }
  }

  action pollResponse = all {
    inFlightPolls.size() > 0,
    nondet reqId = oneOf(inFlightPolls)
    nondet outcome = oneOf(Set(PollState, PollNotFound, PollError))
    pollResponseBy(reqId, outcome),
  }

  action wake =
    if (stopped or (status == Online and socketState == SockOpen)) {
      noop(ActWake)
    } else {
      openFresh(0, 0, ActWake)
    }

  action shutdown =
    if (stopped) {
      noop(ActShutdown)
    } else {
      terminateState(ActShutdown)
    }

  action advanceTimeBy(dt: int): bool = all {
    dt > 0,
    status' = status,
    stopped' = stopped,
    activeSocketId' = activeSocketId,
    socketState' = socketState,
    openSockets' = openSockets,
    staleSockets' = staleSockets,
    nextSocketId' = nextSocketId,
    attempt' = attempt,
    failures' = failures,
    retryMs' = retryMs,
    lastPongAt' = lastPongAt,
    pollTicks' = pollTicks,
    activePollReqId' = activePollReqId,
    inFlightPolls' = inFlightPolls,
    nextPollReqId' = nextPollReqId,
    reconnectTimer' = reconnectTimer,
    pingTimer' = pingTimer,
    pollTimer' = pollTimer,
    now' = now + dt,
    stateEmittedWhileStopped' = stateEmittedWhileStopped,
    lastAction' = ActAdvanceTime(dt),
  }

  action advanceTime = {
    nondet dt = oneOf(Set(1000, 5000, PING_INTERVAL_MS, PONG_TIMEOUT_MS + 1))
    advanceTimeBy(dt)
  }

  action step = any {
    openInitial,
    wsOpen,
    wsMessage,
    wsClose,
    pingTick,
    reconnectFire,
    pollTick,
    pollResponse,
    wake,
    shutdown,
    advanceTime,
  }

  val singleActiveSocket = openSockets.size() <= 1

  val stoppedIrreversible =
    stopped implies and {
      status == Closed,
      activeSocketId == NoneInt,
      openSockets.size() == 0,
      not(reconnectTimer),
      not(pingTimer),
      not(pollTimer),
      not(stateEmittedWhileStopped),
    }

  val timerExclusivity = and {
    status == Online implies (pingTimer and not(pollTimer) and not(reconnectTimer)),
    status == Polling implies (pollTimer and not(pingTimer) and not(reconnectTimer)),
    status == Connecting implies (not(pingTimer) and not(pollTimer) and not(activeSocketId != NoneInt and reconnectTimer)),
  }

  val fallbackOnMaxFailures =
    not(stopped) implies (failures < MAX_WS_FAILURES or status == Polling)

  val inv = and {
    singleActiveSocket,
    stoppedIrreversible,
    timerExclusivity,
    fallbackOnMaxFailures,
  }

  run wakeWhileConnectingReplacesSocketTest =
    init
      .then(openInitial)
      .expect(activeSocketId == SomeInt(1))
      .then(wake)
      .expect(activeSocketId == SomeInt(2) and openSockets == Set(2))
      .then(wsCloseBy(1))
      .expect(activeSocketId == SomeInt(2) and inv)

  run pollingProbeFailureKeepsPollTimerExclusiveTest =
    init
      .then(openInitial)
      .then(wsCloseBy(1))
      .then(reconnectFire)
      .then(wsCloseBy(2))
      .then(reconnectFire)
      .then(wsCloseBy(3))
      .expect(status == Polling)
      .then(pollTick)
      .then(pollTick)
      .then(pollTick)
      .then(pollTick)
      .then(pollTick)
      .then(pollTick)
      .expect(activeSocketId == SomeInt(4) and status == Polling)
      .then(wsCloseBy(4))
      .expect(status == Polling and pollTimer and not(reconnectTimer) and not(pingTimer) and inv)

  run inFlightPollIgnoredAfterShutdownAndRecoveryTest =
    init
      .then(openInitial)
      .then(wsCloseBy(1))
      .then(reconnectFire)
      .then(wsCloseBy(2))
      .then(reconnectFire)
      .then(wsCloseBy(3))
      .expect(activePollReqId == SomeInt(1))
      .then(wake)
      .then(wsOpenBy(4))
      .then(pollResponseBy(1, PollNotFound))
      .expect(status == Online)
      .then(shutdown)
      .then(pollResponseBy(1, PollState))
      .expect(stopped and status == Closed and inv)

  run threeFailuresFallbackToPollingTest =
    init
      .then(openInitial)
      .then(wsCloseBy(1))
      .then(reconnectFire)
      .then(wsCloseBy(2))
      .then(reconnectFire)
      .then(wsCloseBy(3))
      .expect(status == Polling and pollTimer and inv)
}
