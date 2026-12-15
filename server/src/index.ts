import { createServer } from 'node:http';
import { Server } from 'socket.io';
import type {
  ClientToServerEvents,
  ServerToClientEvents,
  SettlementSummary,
  StickerEmoji,
  StickerEvent,
} from '@holdem/shared';
import { effectiveBlinds, STICKER_EMOJIS, STREET_REVEAL_MS } from '@holdem/shared';
import { authMiddleware, getUser } from './auth.js';
import {
  buildOwnerCloseSettlement,
  closeRoom,
  countHandLogs,
  deleteHandLogsForRoom,
  findExpiredRooms,
  getRoomDetail,
  getRoomType,
  listRoomSummaries,
  ownerCloseRoom,
  persistHandLog,
  persistHandResult,
  rebuyChips,
  seatUser,
  setRoomStatus,
  snapshotSeatedPlayers,
  startSessionIfNeeded,
  systemCloseRoomWithSettlement,
  unseatUser,
  updateHandLogEndResult,
} from './rooms.js';
import { syncSettlementToSheet } from './sheetsSync.js';
import {
  eliminateStandingPlayer,
  processTournamentHandEnd,
  startTournamentClockIfNeeded,
} from './tournament.js';
import {
  applyAction,
  extendCurrentTurn,
  applyReveal,
  buildHandLogData,
  chipsSnapshot,
  clearRoomState,
  getEndResult,
  getHand,
  getPrivateFor,
  hasActiveHand,
  startHand,
  toPublicState,
  toRunoutState,
  type AppliedActionLog,
  type HandState,
} from './hands.js';
import type { PlayerAction } from '@holdem/shared';
import {
  ChatSendSchema,
  GameActionSchema,
  RoomJoinSchema,
  RoomRebuySchema,
  StickerSendSchema,
} from './schemas.js';
import { log } from './logger.js';

const PORT = Number(process.env.SERVER_PORT ?? 3001);
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? 'http://localhost:3000';
const SESSION_EXPIRY_SCAN_MS = 30_000;

const httpServer = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok', ts: Date.now() }));
    return;
  }
  res.writeHead(404);
  res.end();
});

const io = new Server<ClientToServerEvents, ServerToClientEvents>(httpServer, {
  cors: { origin: CORS_ORIGIN, credentials: true },
});

io.use(authMiddleware);

const LOBBY_ROOM = 'lobby';
const roomChannel = (roomId: string) => `room:${roomId}`;

async function broadcastLobbyList() {
  const rooms = await listRoomSummaries();
  io.to(LOBBY_ROOM).emit('lobby:rooms', rooms);
}

async function broadcastPresence(roomId: string) {
  const sockets = await io.in(roomChannel(roomId)).fetchSockets();
  const ids = sockets.flatMap((rs) => {
    const u = rs.data.user as { userId: string } | undefined;
    return u ? [u.userId] : [];
  });
  io.to(roomChannel(roomId)).emit('room:presence', {
    onlineUserIds: [...new Set(ids)],
  });
}

async function broadcastRoomDetail(roomId: string) {
  const detail = await getRoomDetail(roomId);
  if (detail) {
    io.to(roomChannel(roomId)).emit('room:detail', detail);
    io.to(LOBBY_ROOM).emit('lobby:room-updated', detail);
  } else {
    io.to(LOBBY_ROOM).emit('lobby:room-removed', { roomId });
  }
}

// R1: Shared room-teardown. Centralizes the identical in-memory wipe +
// HandLog delete + room:closed/lobby:room-removed emits used by three paths
// (finalizeRoomState-empty, room:close owner, tournament-finish inside
// handleHandEnded, scanExpiredSessions). deleteHandLogsForRoom + settlement
// sync are tolerant of failure — a hiccup there must still let the emits
// fire so clients don't get stuck on a stale screen.
async function teardownRoom(
  roomId: string,
  settlement: SettlementSummary | undefined,
): Promise<void> {
  clearRoomState(roomId);
  disposeRoomState(roomId);
  try {
    await deleteHandLogsForRoom(roomId);
  } catch (err) {
    log.error({ err, roomId }, 'deleteHandLogsForRoom error');
  }
  if (settlement) syncSettlementSafely(settlement);
  io.to(roomChannel(roomId)).emit('room:closed', {
    roomId,
    settlement: settlement ?? undefined,
  });
  io.to(LOBBY_ROOM).emit('lobby:room-removed', { roomId });
}

// Called after any unseat that might have emptied the room.
// If empty → close + kick all subscribers (including spectators).
// Otherwise → broadcast new detail and lobby list.
async function finalizeRoomState(roomId: string, empty: boolean) {
  if (empty) {
    await closeRoom(roomId);
    await teardownRoom(roomId, undefined);
  } else {
    await broadcastRoomDetail(roomId);
    await broadcastLobbyList();
  }
}

// ============================================================
// Auto-action timer (Milestone 2.4)
// ============================================================

// R2: All transient per-room server state consolidated here. Previously
// scattered across six Maps that had to be torn down together in four places
// — one of those (scanExpiredSessions) was already missing three deletes
// before Batch 1 patched it. One record + one disposeRoomState() call means
// adding a seventh per-room field doesn't require remembering four cleanup
// sites.
//
// `timeBankByRoom` lives in hands.ts (closures over hand-engine state) and
// is cleared by clearRoomState() — not folded here to keep that module
// self-contained.
interface RoomRuntimeState {
  // Scheduled auto-fold/auto-check for the current turn, if any.
  autoActionTimer: NodeJS.Timeout | null;
  // Latest persisted HandLog row id; used to patch endResult when a
  // voluntary reveal fires after the hand was already persisted.
  lastHandLogId: string | null;
  // Mid-hand rebuy requests. userId → requested amount. Applied after the
  // hand ends, re-validated by rebuyChips() at apply time.
  pendingRebuys: Map<string, number>;
  // Consecutive auto-resolved actions per user. Reset to 0 on a real click;
  // thresholded ejects AFK players. Persists across hands on purpose.
  idleStreak: Map<string, number>;
  // Idle-threshold ejections queued while the player was still 'active'
  // in the current hand — flushed at hand-end so the standup doesn't yank
  // a live player mid-hand.
  pendingForcedStandup: Set<string>;
  // Countdown to the next hand; nextHandAt is its epoch-ms due time. Both
  // null when nothing is scheduled.
  nextHandTimer: ReturnType<typeof setTimeout> | null;
  nextHandAt: number | null;
  // True while handleHandEnded is persisting — chips in the DB are stale, so
  // no new hand may be dealt from them.
  settling: boolean;
}

const runtime = new Map<string, RoomRuntimeState>();

function getRuntime(roomId: string): RoomRuntimeState {
  let r = runtime.get(roomId);
  if (!r) {
    r = {
      autoActionTimer: null,
      lastHandLogId: null,
      pendingRebuys: new Map(),
      idleStreak: new Map(),
      pendingForcedStandup: new Set(),
      nextHandTimer: null,
      nextHandAt: null,
      settling: false,
    };
    runtime.set(roomId, r);
  }
  return r;
}

// Clears every transient field for the room and drops the record itself.
// Must be called from every room-teardown path alongside clearRoomState().
function disposeRoomState(roomId: string): void {
  const r = runtime.get(roomId);
  if (!r) return;
  if (r.autoActionTimer) clearTimeout(r.autoActionTimer);
  if (r.nextHandTimer) clearTimeout(r.nextHandTimer);
  runtime.delete(roomId);
}

// Sticker cooldown: per-user timestamp of last accepted sticker. Prevents a
// single user from spamming reactions and drowning out the felt. Silently
// drop instead of erroring — a dropped click is cheaper to explain than a
// popup for a fun feature.
const STICKER_COOLDOWN_MS = 3_000;
const stickerLastSentByUser = new Map<string, number>();

// Per-user, per-event rate limit (A-C3). Prevents chat/action spam from a
// scripted client. Friends-only scale so a plain Map is fine. Buckets expire
// naturally via resetAt comparison; no eviction loop needed.
interface RateBucket {
  count: number;
  resetAt: number;
}
const rateBuckets = new Map<string, RateBucket>();
function allowEvent(
  userId: string,
  event: string,
  limit: number,
  windowMs: number,
): boolean {
  const key = `${userId}:${event}`;
  const now = Date.now();
  const bucket = rateBuckets.get(key);
  if (!bucket || now >= bucket.resetAt) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (bucket.count >= limit) return false;
  bucket.count += 1;
  return true;
}

// Rebuy queue: mid-hand rebuy requests wait here. Applied to Membership
// after the hand ends, before the next one starts. Value = the requested
// amount (re-validated against the zero-chips + chip-leader-cap rule in
// `rebuyChips` at apply time, so a stale/no-longer-valid request is rejected
// rather than silently over-granting). A later request from the same player
// overwrites an earlier one — only their latest choice matters.
function queuePendingRebuy(roomId: string, userId: string, amount: number): void {
  getRuntime(roomId).pendingRebuys.set(userId, amount);
}

async function drainPendingRebuys(roomId: string): Promise<void> {
  const byUser = runtime.get(roomId)?.pendingRebuys;
  if (!byUser || byUser.size === 0) return;
  const entries = [...byUser.entries()];
  byUser.clear();
  for (const [userId, amount] of entries) {
    try {
      await rebuyChips(userId, roomId, amount);
    } catch (err) {
      log.error({ err, roomId, userId }, 'drain rebuy error');
    }
  }
}

// Idle-action streak: counts consecutive actions that were auto-resolved by
// the timeout (not a real click) for a given player. Reset to 0 the moment
// they act manually — this only tracks "haven't touched the client in a
// row," not a lifetime tally. Persists across hands on purpose (an AFK
// player is AFK regardless of hand boundaries); cleared alongside the room's
// other per-room state whenever the room itself goes away.
const AUTO_ACTION_STANDUP_THRESHOLD = 2;

function bumpIdleStreak(roomId: string, userId: string): number {
  const idle = getRuntime(roomId).idleStreak;
  const next = (idle.get(userId) ?? 0) + 1;
  idle.set(userId, next);
  return next;
}

// Also cancels any already-queued forced standup — a real action proves
// they're back, so a stale "was idle" ejection queued from an earlier
// streak in this same hand shouldn't still fire once it ends.
function resetIdleStreak(roomId: string, userId: string): void {
  const r = runtime.get(roomId);
  if (!r) return;
  r.idleStreak.delete(userId);
  r.pendingForcedStandup.delete(userId);
}

// Forced standups queued from an idle streak hitting the threshold while the
// player is still 'active' (auto-checked, not auto-folded) — standing them
// up immediately would pull a still-live player out of the hand, so this
// waits for the hand to end instead (drained alongside pending rebuys).
function queuePendingForcedStandup(roomId: string, userId: string): void {
  getRuntime(roomId).pendingForcedStandup.add(userId);
}

async function drainPendingForcedStandups(roomId: string): Promise<void> {
  const byUser = runtime.get(roomId)?.pendingForcedStandup;
  if (!byUser || byUser.size === 0) return;
  const userIds = [...byUser];
  byUser.clear();
  for (const userId of userIds) {
    try {
      await forceStandUp(roomId, userId);
    } catch (err) {
      log.error({ err, roomId, userId }, 'drain forced standup error');
    }
  }
}

// Shared by the manual room:standup handler and the automatic idle-streak
// trigger — same rules either way: cash keeps chips (seat -> null, can
// rejoin later), tournament has no rebuy so it's elimination at the current
// position.
async function forceStandUp(roomId: string, userId: string): Promise<void> {
  const roomType = await getRoomType(roomId);
  if (roomType === 'tournament') {
    const outcome = await eliminateStandingPlayer(userId, roomId);
    if (!outcome.removed) return;
    if (outcome.finished) {
      clearRoomState(roomId);
      disposeRoomState(roomId);
      await deleteHandLogsForRoom(roomId);
      syncSettlementSafely(outcome.settlement);
      io.to(roomChannel(roomId)).emit('room:closed', {
        roomId,
        settlement: outcome.settlement,
      });
      io.to(LOBBY_ROOM).emit('lobby:room-removed', { roomId });
      return;
    }
    await broadcastRoomDetail(roomId);
    await broadcastLobbyList();
    return;
  }
  const { empty } = await unseatUser(userId, roomId);
  await finalizeRoomState(roomId, empty);
}


// Fire-and-forget: a Google Sheets hiccup (or it simply not being
// configured) must never fail or delay a room close.
function syncSettlementSafely(summary: SettlementSummary): void {
  void syncSettlementToSheet(summary).catch((err) => {
    log.error({ err, roomId: summary.roomId }, 'syncSettlementToSheet error');
  });
}

function cancelAutoAction(roomId: string): void {
  const r = runtime.get(roomId);
  if (r?.autoActionTimer) {
    clearTimeout(r.autoActionTimer);
    r.autoActionTimer = null;
  }
}

// Schedule an auto-action timer based on the hand's current deadline.
// Called after every state-mutating event that could change whose turn it is.
function rescheduleAutoAction(roomId: string): void {
  cancelAutoAction(roomId);
  const hand = getHand(roomId);
  if (!hand || hand.phase === 'ended' || hand.deadline === null) return;
  const delay = Math.max(0, hand.deadline - Date.now());
  const handle = setTimeout(() => {
    const r = runtime.get(roomId);
    if (r) r.autoActionTimer = null;
    void runAutoAction(roomId);
  }, delay);
  getRuntime(roomId).autoActionTimer = handle;
}

// ---- Auto next hand ----
// The server owns this loop so the table keeps going when the room owner is
// offline or their tab is asleep.
const NEXT_HAND_DELAY_MS = 4_000;

function cancelNextHand(roomId: string): void {
  const r = runtime.get(roomId);
  if (!r) return;
  if (r.nextHandTimer) clearTimeout(r.nextHandTimer);
  r.nextHandTimer = null;
  r.nextHandAt = null;
}

function scheduleNextHand(roomId: string, delayMs: number): void {
  cancelNextHand(roomId);
  const r = getRuntime(roomId);
  r.nextHandAt = Date.now() + delayMs;
  r.nextHandTimer = setTimeout(() => {
    cancelNextHand(roomId);
    void autoStartNextHand(roomId, true).catch((err) => {
      log.error({ err, roomId }, 'autoStartNextHand error');
    });
  }, delayMs);
}

function nextHandInMs(roomId: string): number | undefined {
  const at = runtime.get(roomId)?.nextHandAt;
  return at ? Math.max(0, at - Date.now()) : undefined;
}

// Deals the next hand if the room is sitting on a finished one. Pauses while
// no player able to play is connected, so an abandoned table doesn't keep
// blinding itself down; room:subscribe / room:join resume it. `announce`
// tells the room why nothing is happening (e.g. someone needs to rebuy).
async function autoStartNextHand(roomId: string, announce: boolean): Promise<void> {
  const r = runtime.get(roomId);
  if (getHand(roomId)?.phase !== 'ended') return;
  if (r?.settling || r?.nextHandTimer) return;

  const detail = await getRoomDetail(roomId);
  if (!detail || detail.status === 'closed') return;
  const playable = new Set(
    detail.seats.filter((s) => s.chipsAtTable > 0).map((s) => s.userId),
  );
  const sockets = await io.in(roomChannel(roomId)).fetchSockets();
  const anyoneHere = sockets.some((rs) => {
    const u = rs.data.user as { userId: string } | undefined;
    return !!u && playable.has(u.userId);
  });
  if (!anyoneHere) return;

  const outcome = await startHandForRoom(roomId);
  if (!outcome.ok && outcome.kind !== 'already-in-progress' && announce) {
    io.to(roomChannel(roomId)).emit('room:error', { message: outcome.error });
  }
}

// Called when a player's action deadline expires. Auto-check if legal, else fold.
async function runAutoAction(roomId: string): Promise<void> {
  const hand = getHand(roomId);
  if (!hand || hand.phase === 'ended' || hand.currentPlayerIdx === null) return;
  const cur = hand.players[hand.currentPlayerIdx];
  if (cur.status !== 'active') return;
  const canCheck = cur.bet === hand.currentBet;
  const action: PlayerAction = canCheck ? { type: 'check' } : { type: 'fold' };
  const historyLenBefore = hand.history.length;
  const hadAllInReveal = !!hand.allInRevealPayload;
  const curUserId = cur.userId;
  const outcome = applyAction(roomId, curUserId, action);
  if (!outcome.ok) return;
  const phaseBefore = hand.phase; // captured before applyAction re-entered
  await broadcastAfterAction(
    roomId,
    outcome.log,
    phaseBefore,
    outcome.ended,
    historyLenBefore,
    hadAllInReveal,
  );

  // This action was auto-resolved by the timeout, not a real click — count
  // it toward the idle-standup rule. Two in a row (no manual action from
  // this player in between) forces them up: immediately if the timeout
  // folded them (already allowed to leave mid-hand, same as a voluntary
  // standup after folding), otherwise queued for right after the hand ends
  // since they're still active in it (auto-check case).
  const streak = bumpIdleStreak(roomId, curUserId);
  if (streak >= AUTO_ACTION_STANDUP_THRESHOLD) {
    resetIdleStreak(roomId, curUserId);
    if (action.type === 'fold') {
      await forceStandUp(roomId, curUserId);
    } else {
      queuePendingForcedStandup(roomId, curUserId);
    }
  }
}

// Shared post-action broadcast: action-log + street-log + state + optional
// phase re-emit of game:hole + hand-end persistence + timer reschedule.
// Called from both the game:action socket handler and runAutoAction.
async function broadcastAfterAction(
  roomId: string,
  actionLog: AppliedActionLog,
  phaseBefore: string | undefined,
  ended: boolean,
  historyLenBefore: number,
  hadAllInReveal: boolean,
): Promise<void> {
  const hand = getHand(roomId);
  if (!hand) return;

  io.to(roomChannel(roomId)).emit('game:action-log', {
    roomId,
    seat: actionLog.seat,
    name: actionLog.name,
    phase: actionLog.phase,
    actionType: actionLog.actionType,
    amount: actionLog.amount,
    ts: Date.now(),
  });
  // An all-in runout reveals everyone still in the hand's hole cards early —
  // fires at most once per hand (hadAllInReveal, captured before applyAction,
  // guards against re-emitting on every subsequent street/action of the same
  // runout).
  if (!hadAllInReveal && hand.allInRevealPayload) {
    io.to(roomChannel(roomId)).emit('game:allin-reveal', {
      players: hand.allInRevealPayload,
    });
  }
  const newStreets = hand.history
    .slice(historyLenBefore)
    .filter((entry) => entry.kind === 'street');
  if (ended && newStreets.length > 0) {
    io.to(roomChannel(roomId)).emit('game:state', toRunoutState(hand, roomId));
  }
  // A single action can fast-forward through several streets at once (e.g.
  // everyone's all-in before the river) — emit every street that got
  // revealed since this action started, not just whatever the final phase
  // happens to be, so the client never silently drops a board.
  for (const entry of newStreets) {
    io.to(roomChannel(roomId)).emit('game:street-log', {
      phase: entry.phase,
      cards: entry.cards,
      trailingUserId: entry.trailingUserId,
    });
  }
  io.to(roomChannel(roomId)).emit('game:state', toPublicState(hand, roomId));

  // Below this point, every step is wrapped individually: a transient
  // failure (DB hiccup, slow socket under lag, etc.) in any one of them must
  // NOT stop the others from running — and must never skip the final
  // `rescheduleAutoAction` at the bottom. Losing that reschedule kills the
  // room's auto-fold/auto-check safety net permanently: the client's
  // countdown is computed locally from the last `deadline` it received, so
  // it keeps visually ticking while the server has actually given up and
  // nothing will ever deal the next card.
  if (phaseBefore && hand.phase !== phaseBefore) {
    try {
      const roomSockets = await io.in(roomChannel(roomId)).fetchSockets();
      for (const rs of roomSockets) {
        const rsUser = rs.data.user as { userId: string } | undefined;
        if (!rsUser) continue;
        const priv = getPrivateFor(hand, rsUser.userId);
        if (priv) rs.emit('game:hole', priv);
      }
    } catch (err) {
      log.error({ err, roomId }, 'game:hole broadcast error');
    }
  }

  if (ended) await handleHandEnded(roomId, hand, newStreets.length);

  rescheduleAutoAction(roomId);
}

// R1: Everything that happens when applyAction returns ended=true. Each step
// has its own try/catch — a transient failure (DB hiccup, slow socket under
// lag) in any one of them must not stop the others from running. Both the
// cash and tournament end paths broadcast game:ended so a frozen client
// never gets stuck on the last in-progress state.
// `runoutStreets` = streets the clients still have to flip before they show
// the result; the next-hand countdown waits for that.
async function handleHandEnded(
  roomId: string,
  hand: HandState,
  runoutStreets: number,
): Promise<void> {
  const rt = getRuntime(roomId);
  rt.settling = true;
  try {
    await settleEndedHand(roomId, hand, runoutStreets);
  } finally {
    rt.settling = false;
  }
}

async function settleEndedHand(
  roomId: string,
  hand: HandState,
  runoutStreets: number,
): Promise<void> {
  try {
    await persistHandResult(roomId, chipsSnapshot(hand));
  } catch (err) {
    log.error({ err, roomId, handNumber: hand.handNumber }, 'persistHandResult error');
  }

  // Tournament elimination + possible finish. No-op (returns finished:
  // false immediately) for cash rooms, so this can't affect the cash path.
  let tournamentOutcome: { finished: boolean; settlement?: SettlementSummary } = {
    finished: false,
  };
  try {
    tournamentOutcome = await processTournamentHandEnd(roomId);
  } catch (err) {
    log.error({ err, roomId }, 'processTournamentHandEnd error');
  }

  const result = getEndResult(hand);

  if (tournamentOutcome.finished && tournamentOutcome.settlement) {
    // Tournament room was already closed + memberships deleted inside
    // processTournamentHandEnd's transaction — teardown reuses the same
    // room:close / session-expiry path.
    io.to(roomChannel(roomId)).emit('game:ended', {
      roomId,
      result: result ?? undefined,
    });
    await teardownRoom(roomId, tournamentOutcome.settlement);
    return;
  }

  // Persist the completed hand to HandLog for later review / cross-session.
  try {
    const logData = buildHandLogData(hand);
    const { id: handLogId } = await persistHandLog(
      roomId,
      hand.handNumber,
      logData,
    );
    getRuntime(roomId).lastHandLogId = handLogId;
  } catch (err) {
    log.error({ err, roomId, handNumber: hand.handNumber }, 'persistHandLog error');
  }
  // Flip room back to 'waiting' — owner can now close between hands.
  try {
    await setRoomStatus(roomId, 'waiting');
  } catch (err) {
    log.error({ err, roomId }, 'setRoomStatus error');
  }
  // Apply any queued rebuys BEFORE broadcasting so clients see the updated
  // chipsAtTable in the same room:detail push.
  try {
    await drainPendingRebuys(roomId);
  } catch (err) {
    log.error({ err, roomId }, 'drainPendingRebuys error');
  }
  // Same for forced standups queued while the idle player was still
  // active this hand (see AUTO_ACTION_STANDUP_THRESHOLD) — safe now that
  // the hand is over.
  try {
    await drainPendingForcedStandups(roomId);
  } catch (err) {
    log.error({ err, roomId }, 'drainPendingForcedStandups error');
  }
  // Skip if the room was torn down meanwhile (e.g. the last seated player was
  // forced to stand up) — a timer here would outlive it.
  if (getHand(roomId) === hand) {
    // +1: the client also holds the final card for one beat.
    const runoutMs = runoutStreets > 0 ? (runoutStreets + 1) * STREET_REVEAL_MS : 0;
    scheduleNextHand(roomId, runoutMs + NEXT_HAND_DELAY_MS);
  }
  // Always tell clients the hand ended, even if persistence above failed —
  // otherwise their UI stays frozen on the last in-progress state forever.
  io.to(roomChannel(roomId)).emit('game:ended', {
    roomId,
    result: result ?? undefined,
    nextHandInMs: nextHandInMs(roomId),
  });
  try {
    await broadcastRoomDetail(roomId);
  } catch (err) {
    log.error({ err, roomId }, 'broadcastRoomDetail error');
  }
}

// T5: discriminated error branch. Adding a new error reason forces every
// consumer to think about it (switch exhaustiveness), rather than relying on
// an optional `needsRebuy?: true` flag that's easy to forget to set/clear.
type StartHandFailureKind =
  | 'not-found'
  | 'already-in-progress'
  | 'session-expired'
  | 'too-few'
  | 'needs-rebuy';
type StartHandOutcome =
  | { ok: true }
  | { ok: false; kind: StartHandFailureKind; error: string };

// Core hand-start logic: validates funded-player count, deals a new hand,
// and broadcasts it. Shared by the owner-triggered `game:start` handler and
// the auto-resume-after-rebuy path below, so a room doesn't need the owner
// to manually retry once a busted player has rebought in.
async function startHandForRoom(roomId: string): Promise<StartHandOutcome> {
  if (runtime.get(roomId)?.settling) {
    return { ok: false, kind: 'already-in-progress', error: '上一手結算中' };
  }
  const detail = await getRoomDetail(roomId);
  if (!detail) return { ok: false, kind: 'not-found', error: '房間不存在' };
  if (hasActiveHand(roomId)) {
    return { ok: false, kind: 'already-in-progress', error: '已在牌局中' };
  }
  // Block new hands after session expiry — scanExpiredSessions can lag up to
  // 30s so without this a client-side auto-next-hand emit could sneak past.
  // Tournaments don't set sessionEndsAt, so this only applies to cash rooms.
  if (detail.sessionEndsAt) {
    const endsAt = new Date(detail.sessionEndsAt).getTime();
    if (endsAt <= Date.now()) {
      return { ok: false, kind: 'session-expired', error: '房間時間已到,無法開新手' };
    }
  }
  // Players with 0 chips sit out — they aren't dealt in. Cash game: they
  // need a rebuy (otherwise they'd be stuck unable to check or call).
  // Tournament: 0 chips means eliminated, there's no rebuy to suggest.
  const playersWithChips = detail.seats.filter((s) => s.chipsAtTable > 0);
  if (playersWithChips.length < 2) {
    return detail.roomType === 'tournament'
      ? { ok: false, kind: 'too-few', error: '需要至少 2 位玩家才能開始錦標賽' }
      : {
          ok: false,
          kind: 'needs-rebuy',
          error: '需要至少 2 位有籌碼的玩家(0 籌碼玩家請先加值)',
        };
  }

  // S1: no explicit wipe needed — startHand() unconditionally overwrites
  // the hands map entry below, so any prior ended-hand state is replaced.
  // Determine the next hand number now (server authoritative) so the
  // HandStatePublic broadcast and the eventual HandLog write agree.
  const priorCount = await countHandLogs(roomId);
  // Cash rooms: fixed blinds. Tournament rooms: computed from the blind
  // clock (still level 1 / base blinds before the clock has started).
  const { smallBlind, bigBlind } = effectiveBlinds(detail);
  // Re-check after the awaits above: the next-hand timer, the owner's button
  // and a rebuy can all get here at once. No awaits from here to startHand.
  if (hasActiveHand(roomId)) {
    return { ok: false, kind: 'already-in-progress', error: '已在牌局中' };
  }
  cancelNextHand(roomId);
  const hand = startHand(
    roomId,
    playersWithChips.map((s) => ({
      seat: s.seat,
      userId: s.userId,
      name: s.name,
      chipsAtTable: s.chipsAtTable,
    })),
    smallBlind,
    bigBlind,
    detail.actionTimeoutSeconds,
    priorCount + 1,
  );

  // Flip room to 'playing' — blocks ownerCloseRoom until the hand ends.
  await setRoomStatus(roomId, 'playing');
  // First hand ever also sets sessionEndsAt (cash) / starts the blind clock
  // (tournament) — each no-ops on the other room type, no branch needed here.
  await startSessionIfNeeded(roomId);
  await startTournamentClockIfNeeded(roomId);
  // Broadcast for both status flip AND (possibly) session/clock start.
  await broadcastRoomDetail(roomId);

  // Edge case: short-stacked blinds can put the hand all-in before anyone
  // acts, so startHand may return a hand that has already run out to showdown.
  const endedAtDeal = hand.phase === 'ended';
  const startState = toPublicState(hand, roomId);

  // Public state → all subscribers (players + spectators). For a hand that's
  // already over, start from the pre-payout runout view so the street-log
  // events below can play it out.
  io.to(roomChannel(roomId)).emit(
    'game:started',
    endedAtDeal ? toRunoutState(hand, roomId) : startState,
  );

  // game:action's broadcastAfterAction handles the normal mid-hand case; this
  // covers the same reveal + streets firing at hand-start instead.
  if (hand.allInRevealPayload) {
    io.to(roomChannel(roomId)).emit('game:allin-reveal', {
      players: hand.allInRevealPayload,
    });
  }
  let runoutStreets = 0;
  if (endedAtDeal) {
    for (const entry of hand.history) {
      if (entry.kind === 'street') {
        runoutStreets += 1;
        io.to(roomChannel(roomId)).emit('game:street-log', {
          phase: entry.phase,
          cards: entry.cards,
          trailingUserId: entry.trailingUserId,
        });
      }
    }
    io.to(roomChannel(roomId)).emit('game:state', startState);
  }

  // Private hole cards → each seated player's socket(s) only.
  const roomSockets = await io.in(roomChannel(roomId)).fetchSockets();
  for (const rs of roomSockets) {
    const rsUser = rs.data.user as { userId: string } | undefined;
    if (!rsUser) continue;
    const priv = getPrivateFor(hand, rsUser.userId);
    if (priv) rs.emit('game:hole', priv);
  }

  // No action will ever arrive for this hand, so settle it here — otherwise
  // chips never persist and the room stays 'playing' forever.
  if (endedAtDeal) {
    await handleHandEnded(roomId, hand, runoutStreets);
    return { ok: true };
  }

  // Start the auto-action timer for the first player's turn.
  rescheduleAutoAction(roomId);
  return { ok: true };
}

io.on('connection', (socket) => {
  const user = getUser(socket);
  log.info({ socketId: socket.id, userId: user.userId, name: user.name }, 'socket connected');
  socket.emit('connection:ok', { userId: user.userId, name: user.name });

  // Track which room this socket is subscribed to for cleanup on disconnect.
  let subscribedRoomId: string | null = null;

  // ---- Lobby ----
  socket.on('lobby:subscribe', async () => {
    await socket.join(LOBBY_ROOM);
    const rooms = await listRoomSummaries();
    socket.emit('lobby:rooms', rooms);
  });
  socket.on('lobby:unsubscribe', async () => {
    await socket.leave(LOBBY_ROOM);
  });

  // ---- Rooms ----
  socket.on('room:join', async (payload, cb) => {
    const parsed = RoomJoinSchema.safeParse(payload);
    if (!parsed.success) {
      return cb({ ok: false, error: '參數錯誤' });
    }
    const { roomId, seat } = parsed.data;
    if (!allowEvent(user.userId, 'room:join', 5, 10_000)) {
      return cb({ ok: false, error: '操作太頻繁,請稍候' });
    }
    const outcome = await seatUser(user.userId, roomId, seat);
    if (!outcome.ok) {
      cb({ ok: false, error: outcome.error });
      return;
    }
    cb({ ok: true });
    await broadcastLobbyList();
    await broadcastRoomDetail(roomId);
    // Sitting down may be what a stalled table was waiting for.
    await autoStartNextHand(roomId, false);
  });

  socket.on('room:subscribe', async ({ roomId }) => {
    if (subscribedRoomId && subscribedRoomId !== roomId) {
      await socket.leave(roomChannel(subscribedRoomId));
      await broadcastPresence(subscribedRoomId);
    }
    await socket.join(roomChannel(roomId));
    subscribedRoomId = roomId;
    await broadcastPresence(roomId);
    const detail = await getRoomDetail(roomId);
    if (detail) socket.emit('room:detail', detail);
    else socket.emit('room:error', { message: '房間不存在' });

    // Catch up newly-subscribed client to any hand already in memory.
    const hand = getHand(roomId);
    if (hand) {
      socket.emit('game:started', toPublicState(hand, roomId));
      const priv = getPrivateFor(hand, user.userId);
      if (priv) socket.emit('game:hole', priv);
      if (hand.phase === 'ended') {
        const result = getEndResult(hand);
        socket.emit('game:ended', {
          roomId,
          result: result ?? undefined,
          nextHandInMs: nextHandInMs(roomId),
        });
        // Resume a table that paused because every player was offline.
        await autoStartNextHand(roomId, false);
      }
    }
  });

  // Milestone 2.5 model: "leave room" is navigation only — the player keeps
  // their seat + chipsAtTable so they can return to the same room later within
  // the session. They only actually unseat via `room:standup` (between hands)
  // or when the session closes (settlement).
  socket.on('room:leave', async ({ roomId }) => {
    if (subscribedRoomId === roomId) {
      await socket.leave(roomChannel(roomId));
      subscribedRoomId = null;
      await broadcastPresence(roomId);
    }
  });

  // Standup: unseat + refund, keep subscription so user remains a spectator.
  // Does NOT depend on any socket-local seated-room cache — a fresh socket
  // after reconnect might not have that cached, but their Membership
  // persists in DB.
  socket.on('room:standup', async ({ roomId }) => {
    if (hasActiveHand(roomId)) {
      // Exception: a player who's already folded this hand isn't affecting
      // action anymore, so they can safely leave the seat (cash: seat→null +
      // chips preserved per §11.17; tournament: eliminated per the block below).
      const hand = getHand(roomId);
      const player = hand?.players.find((p) => p.userId === user.userId);
      if (!player || player.status !== 'folded') {
        socket.emit('room:error', {
          message: '牌局進行中無法站起,請先蓋牌或等這手結束',
        });
        return;
      }
    }
    resetIdleStreak(roomId, user.userId);
    await forceStandUp(roomId, user.userId);
  });

  socket.on('room:close', async ({ roomId }, cb) => {
    // Snapshot memberships BEFORE close so settlement has chip data.
    const players = await snapshotSeatedPlayers(roomId);
    const outcome = await ownerCloseRoom(user.userId, roomId);
    if (!outcome.ok) {
      cb({ ok: false, error: outcome.error });
      return;
    }
    const settlement = await buildOwnerCloseSettlement(roomId, players);
    cb({ ok: true });
    await teardownRoom(roomId, settlement ?? undefined);
  });

  // Rebuy: only allowed once chipsAtTable hits 0; caller picks the amount,
  // capped at the chip leader's stack rounded to 500 (see rebuyChips for the
  // exact rule). Mid-hand → queued for hand end. Between-hand → applied
  // immediately.
  socket.on('room:rebuy', async (payload, cb) => {
    const parsed = RoomRebuySchema.safeParse(payload);
    if (!parsed.success) {
      return cb({ ok: false, error: '參數錯誤' });
    }
    const { roomId, amount } = parsed.data;
    if (!allowEvent(user.userId, 'room:rebuy', 3, 10_000)) {
      return cb({ ok: false, error: '操作太頻繁,請稍候' });
    }
    const roomType = await getRoomType(roomId);
    if (roomType === 'tournament') {
      return cb({ ok: false, error: '錦標賽模式沒有加碼,籌碼歸零即淘汰' });
    }
    if (hasActiveHand(roomId)) {
      queuePendingRebuy(roomId, user.userId, amount);
      cb({ ok: true });
      return;
    }
    const outcome = await rebuyChips(user.userId, roomId, amount);
    if (!outcome.ok) return cb({ ok: false, error: outcome.error });
    cb({ ok: true });
    await broadcastRoomDetail(roomId);

    // A between-hand rebuy might be exactly what was blocking the next hand
    // from starting (e.g. a busted-out player topping back up). Auto-resume
    // instead of making the owner click "開始牌局" again. Gated on at least
    // one prior hand so this never hijacks the room's very first hand start,
    // which the owner should still trigger explicitly.
    // A running countdown will deal the next hand by itself — starting now
    // would cut short everyone's look at the last result.
    const rt = runtime.get(roomId);
    if (rt?.nextHandTimer || rt?.settling) return;
    const priorHands = await countHandLogs(roomId);
    if (priorHands > 0) await startHandForRoom(roomId);
  });

  // ---- Game (Phase 2) ----
  socket.on('game:start', async ({ roomId }, cb) => {
    const detail = await getRoomDetail(roomId);
    if (!detail) return cb({ ok: false, error: '房間不存在' });
    if (detail.status === 'closed') return cb({ ok: false, error: '房間已關閉' });
    if (detail.ownerId !== user.userId) {
      return cb({ ok: false, error: '只有房主可以開牌局' });
    }
    const outcome = await startHandForRoom(roomId);
    // cb expects { ok, error? } — strip the discriminator before responding.
    cb(outcome.ok ? { ok: true } : { ok: false, error: outcome.error });
    // Let everyone (not just the owner) know why nothing's happening —
    // the busted-out player specifically needs to see this to know to rebuy.
    if (!outcome.ok && outcome.kind === 'needs-rebuy') {
      io.to(roomChannel(roomId)).emit('room:error', { message: outcome.error });
    }
  });

  socket.on('game:end', async ({ roomId }, cb) => {
    const detail = await getRoomDetail(roomId);
    if (!detail) return cb({ ok: false, error: '房間不存在' });
    if (detail.ownerId !== user.userId) {
      return cb({ ok: false, error: '只有房主可以結束牌局' });
    }
    // Block mid-hand abort — committed bets would be deleted with the hand
    // state and never persisted (A-H3). Owner can still close the room after
    // the current hand reaches ended.
    if (hasActiveHand(roomId)) {
      return cb({ ok: false, error: '目前有牌進行中,等本手結束再試' });
    }
    cancelAutoAction(roomId);
    cancelNextHand(roomId);
    // S1: owner-triggered end — clearRoomState wipes hand + dealer rotation
    // + time bank. Losing dealer rotation across a manual owner-end is
    // acceptable (next hand is a fresh session anyway).
    clearRoomState(roomId);
    await setRoomStatus(roomId, 'waiting');
    cb({ ok: true });
    io.to(roomChannel(roomId)).emit('game:ended', { roomId });
    await broadcastRoomDetail(roomId);
  });

  socket.on('game:action', async (payload, cb) => {
    const parsed = GameActionSchema.safeParse(payload);
    if (!parsed.success) {
      return cb({ ok: false, error: '參數錯誤' });
    }
    const { roomId, action } = parsed.data;
    if (!allowEvent(user.userId, 'game:action', 5, 10_000)) {
      return cb({ ok: false, error: '操作太頻繁,請稍候' });
    }
    const handBefore = getHand(roomId);
    const phaseBefore = handBefore?.phase;
    const historyLenBefore = handBefore?.history.length ?? 0;
    const hadAllInReveal = !!handBefore?.allInRevealPayload;
    const outcome = applyAction(roomId, user.userId, action);
    if (!outcome.ok) return cb({ ok: false, error: outcome.error });
    cb({ ok: true });
    // A real click — whatever idle streak they had is no longer valid.
    resetIdleStreak(roomId, user.userId);
    await broadcastAfterAction(
      roomId,
      outcome.log,
      phaseBefore,
      outcome.ended,
      historyLenBefore,
      hadAllInReveal,
    );
  });

  socket.on('game:time-bank', async ({ roomId }, cb) => {
    if (!allowEvent(user.userId, 'game:time-bank', 2, 10_000)) {
      return cb({ ok: false, error: '操作太頻繁,請稍候' });
    }
    const outcome = extendCurrentTurn(roomId, user.userId);
    if (!outcome.ok) return cb({ ok: false, error: outcome.error });
    cb({ ok: true });
    // Pressing the extend button counts as active engagement — clears any
    // idle streak they've built up (parity with `game:action`).
    resetIdleStreak(roomId, user.userId);
    // Deadline moved out, so the existing auto-action timer needs to be
    // rescheduled to the new deadline; then broadcast the updated state
    // so every client sees the timer jump + the button hide.
    rescheduleAutoAction(roomId);
    const hand = getHand(roomId);
    if (hand) {
      io.to(roomChannel(roomId)).emit('game:state', toPublicState(hand, roomId));
    }
  });

  // Voluntary reveal — any player still recorded in this ended hand.
  socket.on('game:show-cards', async ({ roomId }) => {
    const ok = applyReveal(roomId, user.userId);
    if (!ok) return;
    const hand = getHand(roomId);
    if (!hand?.endResult) return;
    // Re-emit so clients refresh their history/settlement view with the
    // newly-revealed cards.
    io.to(roomChannel(roomId)).emit('game:ended', {
      roomId,
      result: hand.endResult,
      nextHandInMs: nextHandInMs(roomId),
    });
    // Patch the persisted HandLog so refreshed clients see the reveal too.
    const handLogId = runtime.get(roomId)?.lastHandLogId;
    if (handLogId) {
      try {
        await updateHandLogEndResult(handLogId, hand.endResult);
      } catch (err) {
        log.error({ err, roomId, handLogId }, 'updateHandLogEndResult error');
      }
    }
  });

  // ---- Stickers ----
  socket.on('sticker:send', (payload) => {
    const parsed = StickerSendSchema.safeParse(payload);
    if (!parsed.success) return;
    const { roomId, emoji } = parsed.data;
    if (!STICKER_EMOJIS.includes(emoji as StickerEmoji)) return;
    const now = Date.now();
    // Cooldown scoped per (user, room) so a user can't flood multiple rooms
    // within the 3s window (M3).
    const key = `${user.userId}|${roomId}`;
    const last = stickerLastSentByUser.get(key) ?? 0;
    if (now - last < STICKER_COOLDOWN_MS) return;
    stickerLastSentByUser.set(key, now);
    const evt: StickerEvent = {
      id: `${user.userId}-${now}`,
      userId: user.userId,
      name: user.name,
      emoji: emoji as StickerEmoji,
      ts: now,
    };
    io.to(roomChannel(roomId)).emit('sticker:show', evt);
  });

  // ---- Chat ----
  socket.on('chat:send', (raw) => {
    const parsed = ChatSendSchema.safeParse(raw);
    if (!parsed.success) return;
    const { roomId, text } = parsed.data;
    if (!allowEvent(user.userId, 'chat:send', 10, 10_000)) return;
    const clean = text.trim().slice(0, 500);
    if (!clean) return;
    const msg = {
      from: user.name,
      userId: user.userId,
      text: clean,
      ts: Date.now(),
    };
    if (roomId) {
      io.to(roomChannel(roomId)).emit('chat:message', msg);
    } else {
      io.to(LOBBY_ROOM).emit('chat:message', msg);
    }
  });

  // ---- Cleanup ----
  socket.on('disconnect', async (reason) => {
    log.info({ socketId: socket.id, userId: user.userId, reason }, 'socket disconnected');
    // Milestone 2.5 model: don't unseat on disconnect. The seat + chipsAtTable
    // are preserved until the session settles. If it's the player's turn mid-
    // hand, `runAutoAction` (deadline timer) will auto-fold/check on their
    // behalf. Socket.IO auto-removes the socket from all its channels.
    if (subscribedRoomId) await broadcastPresence(subscribedRoomId);
  });
});

// Periodic scan: session-expired rooms → auto-close with settlement.
// If a hand is in progress we wait (skip this scan; the next one after
// game:ended will find it still expired and close).
async function scanExpiredSessions() {
  try {
    const expired = await findExpiredRooms();
    for (const { id: roomId } of expired) {
      if (hasActiveHand(roomId)) continue; // wait for hand to end
      const settlement = await systemCloseRoomWithSettlement(
        roomId,
        'session-expired',
      );
      if (!settlement) continue;
      await teardownRoom(roomId, settlement);
      log.info({ roomId }, 'auto-closed expired room');
    }
  } catch (err) {
    log.error({ err }, 'scanExpiredSessions error');
  }
}
setInterval(scanExpiredSessions, SESSION_EXPIRY_SCAN_MS);

httpServer.listen(PORT, () => {
  log.info({ port: PORT, corsOrigin: CORS_ORIGIN }, 'Socket.IO server ready');
  // Kick off initial scan in case server restarted with already-expired rooms.
  scanExpiredSessions();
});
