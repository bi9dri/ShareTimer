module session_lifecycle {
  pure val MAX_DURATION_MS = 86400000
  pure val SESSION_TTL_MS = 86400000
  pure val TTL_MARGIN_MS = 60000
  pure val T0 = 1700000000000

  type OptInt = NoneInt | SomeInt(int)

  type SessionStatus = Idle | Running | Paused | Expired

  type AlarmSound = Alarm | Bell | Piano | Jingle

  type SessionRecord = {
    status: SessionStatus,
    durationMs: int,
    endsAt: OptInt,
    remainingMs: OptInt,
    alarmSound: AlarmSound,
    lastAdminOpAt: int,
    createdAt: int,
  }

  type OptSession = NoSession | ActiveSession(SessionRecord)

  type OpKind =
    | OpSet({ durationMs: int, sound: AlarmSound })
    | OpPause
    | OpResume
    | OpExtend(int)
    | OpSetAlarmSound(AlarmSound)

  type TraceAction =
    | ActInit
    | ActInitialize
    | ActAdminOp({ validToken: bool, op: OpKind, httpStatus: int })
    | ActAlarmFire
    | ActSnapshot({ found: bool })
    | ActWsConnect({ accepted: bool })
    | ActColdStartRecover
    | ActAdvanceTime(int)

  var session: OptSession
  var scheduledAlarmAt: OptInt
  var now: int
  var lastAction: TraceAction

  pure def minInt(a: int, b: int): int = if (a <= b) a else b

  pure def sessionExpiresAt(s: SessionRecord): int =
    s.lastAdminOpAt + SESSION_TTL_MS + TTL_MARGIN_MS

  pure def isDeletedByTtl(s: SessionRecord, t: int): bool =
    t >= sessionExpiresAt(s)

  pure def expireIfDue(s: SessionRecord, t: int): SessionRecord =
    match s.endsAt {
      | SomeInt(endTs) =>
        if (s.status == Running and t >= endTs) {
          { ...s, status: Expired, endsAt: NoneInt, remainingMs: NoneInt }
        } else {
          s
        }
      | NoneInt => s
    }

  pure def nextAlarmAt(s: SessionRecord): int = {
    val ttlAt = sessionExpiresAt(s)
    match s.endsAt {
      | SomeInt(endTs) =>
        if (s.status == Running) minInt(endTs, ttlAt) else ttlAt
      | NoneInt => ttlAt
    }
  }

  pure def createSessionRecord(t: int): SessionRecord = {
    status: Idle,
    durationMs: 0,
    endsAt: NoneInt,
    remainingMs: NoneInt,
    alarmSound: Alarm,
    lastAdminOpAt: t,
    createdAt: t,
  }

  pure def applyOpPure(s: SessionRecord, op: OpKind, t: int): { ok: bool, next: SessionRecord } = {
    val current = expireIfDue(s, t)
    match op {
      | OpSet(args) => {
          ok: true,
          next: {
            ...current,
            status: Running,
            durationMs: args.durationMs,
            endsAt: SomeInt(t + args.durationMs),
            remainingMs: NoneInt,
            alarmSound: args.sound,
            lastAdminOpAt: t,
          },
        }
      | OpPause =>
        match current.endsAt {
          | SomeInt(endTs) =>
            if (current.status == Running) {
              {
                ok: true,
                next: {
                  ...current,
                  status: Paused,
                  endsAt: NoneInt,
                  remainingMs: SomeInt(endTs - t),
                  lastAdminOpAt: t,
                },
              }
            } else {
              { ok: false, next: current }
            }
          | NoneInt => { ok: false, next: current }
        }
      | OpResume =>
        match current.remainingMs {
          | SomeInt(rem) =>
            if (current.status == Paused and rem > 0) {
              {
                ok: true,
                next: {
                  ...current,
                  status: Running,
                  endsAt: SomeInt(t + rem),
                  remainingMs: NoneInt,
                  lastAdminOpAt: t,
                },
              }
            } else {
              { ok: false, next: current }
            }
          | NoneInt => { ok: false, next: current }
        }
      | OpExtend(deltaMs) =>
        match current.endsAt {
          | SomeInt(endTs) =>
            if (current.status == Running) {
              val nextEndsAt = minInt(endTs + deltaMs, t + MAX_DURATION_MS)
              {
                ok: true,
                next: {
                  ...current,
                  endsAt: SomeInt(nextEndsAt),
                  lastAdminOpAt: t,
                },
              }
            } else {
              { ok: false, next: current }
            }
          | NoneInt => { ok: false, next: current }
        }
      | OpSetAlarmSound(sound) => {
          ok: true,
          next: {
            ...current,
            alarmSound: sound,
            lastAdminOpAt: t,
          },
        }
    }
  }

  action init = all {
    session' = NoSession,
    scheduledAlarmAt' = NoneInt,
    now' = T0,
    lastAction' = ActInit,
  }

  action initialize = all {
    session == NoSession,
    val created = createSessionRecord(now)
    all {
      session' = ActiveSession(created),
      scheduledAlarmAt' = SomeInt(nextAlarmAt(created)),
      now' = now,
      lastAction' = ActInitialize,
    },
  }

  action applyAdminOpWith(validToken: bool, op: OpKind): bool =
    match session {
      | NoSession => all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActAdminOp({ validToken: validToken, op: op, httpStatus: 404 }),
        }
      | ActiveSession(s) =>
        if (isDeletedByTtl(s, now)) all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActAdminOp({ validToken: validToken, op: op, httpStatus: 404 }),
        } else if (not(validToken)) all {
          session' = session,
          scheduledAlarmAt' = scheduledAlarmAt,
          now' = now,
          lastAction' = ActAdminOp({ validToken: false, op: op, httpStatus: 401 }),
        } else {
          val outcome = applyOpPure(s, op, now)
          if (outcome.ok) all {
            session' = ActiveSession(outcome.next),
            scheduledAlarmAt' = SomeInt(nextAlarmAt(outcome.next)),
            now' = now,
            lastAction' = ActAdminOp({ validToken: true, op: op, httpStatus: 200 }),
          } else all {
            session' = session,
            scheduledAlarmAt' = scheduledAlarmAt,
            now' = now,
            lastAction' = ActAdminOp({ validToken: true, op: op, httpStatus: 409 }),
          }
        }
    }

  action applyAdminOp = {
    nondet validToken = oneOf(Set(true, false))
    nondet durationMs = oneOf(Set(1000, 60000, MAX_DURATION_MS))
    nondet deltaMs = oneOf(Set(5000, 60000, MAX_DURATION_MS))
    nondet sound = oneOf(Set(Alarm, Bell, Piano, Jingle))
    nondet op = oneOf(Set(
      OpSet({ durationMs: durationMs, sound: sound }),
      OpPause,
      OpResume,
      OpExtend(deltaMs),
      OpSetAlarmSound(sound)
    ))
    applyAdminOpWith(validToken, op)
  }

  action unchanged = all {
    session' = session,
    scheduledAlarmAt' = scheduledAlarmAt,
    now' = now,
    lastAction' = lastAction,
  }

  action alarmFire =
    match scheduledAlarmAt {
      | NoneInt => all { false, unchanged }
      | SomeInt(alarmTs) => all {
          now >= alarmTs,
          match session {
            | NoSession => all {
                session' = NoSession,
                scheduledAlarmAt' = NoneInt,
                now' = now,
                lastAction' = ActAlarmFire,
              }
            | ActiveSession(s) =>
              if (isDeletedByTtl(s, now)) all {
                session' = NoSession,
                scheduledAlarmAt' = NoneInt,
                now' = now,
                lastAction' = ActAlarmFire,
              } else {
                val current = expireIfDue(s, now)
                all {
                  session' = ActiveSession(current),
                  scheduledAlarmAt' = SomeInt(nextAlarmAt(current)),
                  now' = now,
                  lastAction' = ActAlarmFire,
                }
              }
          },
        }
    }

  action snapshot =
    match session {
      | NoSession => all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActSnapshot({ found: false }),
        }
      | ActiveSession(s) =>
        if (isDeletedByTtl(s, now)) all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActSnapshot({ found: false }),
        } else all {
          session' = session,
          scheduledAlarmAt' = scheduledAlarmAt,
          now' = now,
          lastAction' = ActSnapshot({ found: true }),
        }
    }

  action wsConnect =
    match session {
      | NoSession => all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActWsConnect({ accepted: false }),
        }
      | ActiveSession(s) =>
        if (isDeletedByTtl(s, now)) all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActWsConnect({ accepted: false }),
        } else all {
          session' = session,
          scheduledAlarmAt' = scheduledAlarmAt,
          now' = now,
          lastAction' = ActWsConnect({ accepted: true }),
        }
    }

  action coldStartRecover =
    match session {
      | NoSession => all { false, unchanged }
      | ActiveSession(s) =>
        if (isDeletedByTtl(s, now)) all {
          session' = NoSession,
          scheduledAlarmAt' = NoneInt,
          now' = now,
          lastAction' = ActColdStartRecover,
        } else all {
          session' = session,
          scheduledAlarmAt' = SomeInt(nextAlarmAt(s)),
          now' = now,
          lastAction' = ActColdStartRecover,
        }
    }

  action advanceTimeBy(dt: int): bool = all {
    dt > 0,
    session' = session,
    scheduledAlarmAt' = scheduledAlarmAt,
    now' = now + dt,
    lastAction' = ActAdvanceTime(dt),
  }

  action advanceTime = {
    nondet dt = oneOf(Set(1, 500, 1000, 30000, 60000, MAX_DURATION_MS, SESSION_TTL_MS + TTL_MARGIN_MS))
    advanceTimeBy(dt)
  }

  action step = any {
    initialize,
    applyAdminOp,
    alarmFire,
    snapshot,
    wsConnect,
    coldStartRecover,
    advanceTime,
  }

  val statusFieldsConsistent =
    match session {
      | NoSession => true
      | ActiveSession(s) =>
        match s.status {
          | Idle => s.endsAt == NoneInt and s.remainingMs == NoneInt and s.durationMs == 0
          | Running =>
            match s.endsAt {
              | SomeInt(_) => s.remainingMs == NoneInt and s.durationMs > 0
              | NoneInt => false
            }
          | Paused =>
            match s.remainingMs {
              | SomeInt(rem) =>
                s.endsAt == NoneInt and rem > 0 and rem <= MAX_DURATION_MS and s.durationMs > 0
              | NoneInt => false
            }
          | Expired => s.endsAt == NoneInt and s.remainingMs == NoneInt and s.durationMs > 0
        }
    }

  val durationWithinMax =
    match session {
      | NoSession => true
      | ActiveSession(s) => s.durationMs >= 0 and s.durationMs <= MAX_DURATION_MS
    }

  val runningTtlOrder =
    match session {
      | NoSession => true
      | ActiveSession(s) =>
        match s.endsAt {
          | SomeInt(endTs) =>
            if (s.status == Running) {
              endTs <= s.lastAdminOpAt + MAX_DURATION_MS and endTs < sessionExpiresAt(s)
            } else {
              true
            }
          | NoneInt => true
        }
    }

  val alarmLiveness =
    match session {
      | NoSession => true
      | ActiveSession(s) =>
        match scheduledAlarmAt {
          | SomeInt(alarmTs) => alarmTs <= nextAlarmAt(s)
          | NoneInt => false
        }
    }

  val inv = and {
    statusFieldsConsistent,
    durationWithinMax,
    runningTtlOrder,
    alarmLiveness,
  }

  run overduePauseAndExtendRejectedTest =
    init
      .then(initialize)
      .then(applyAdminOpWith(true, OpSet({ durationMs: 1000, sound: Alarm })))
      .then(advanceTimeBy(1000))
      .then(applyAdminOpWith(true, OpPause))
      .expect(lastAction == ActAdminOp({ validToken: true, op: OpPause, httpStatus: 409 }))
      .then(applyAdminOpWith(true, OpExtend(5000)))
      .expect(lastAction == ActAdminOp({ validToken: true, op: OpExtend(5000), httpStatus: 409 }) and inv)

  run ttlExpiredNotRevivedByAdminOpTest =
    init
      .then(initialize)
      .then(applyAdminOpWith(true, OpSet({ durationMs: 1000, sound: Bell })))
      .then(advanceTimeBy(SESSION_TTL_MS + TTL_MARGIN_MS))
      .then(applyAdminOpWith(true, OpSet({ durationMs: 5000, sound: Piano })))
      .expect(
        lastAction == ActAdminOp({ validToken: true, op: OpSet({ durationMs: 5000, sound: Piano }), httpStatus: 404 })
          and session == NoSession
          and inv
      )

  run extendClampedToMaxDurationTest =
    init
      .then(initialize)
      .then(applyAdminOpWith(true, OpSet({ durationMs: 60000, sound: Alarm })))
      .then(advanceTimeBy(1000))
      .then(applyAdminOpWith(true, OpExtend(MAX_DURATION_MS)))
      .expect(inv)

  run coldStartRecoverRestoresAlarmTest =
    init
      .then(initialize)
      .then(applyAdminOpWith(true, OpSet({ durationMs: 60000, sound: Jingle })))
      .then(coldStartRecover)
      .expect(inv)
}
