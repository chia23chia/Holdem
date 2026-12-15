// pokersolver is CommonJS; Node ESM doesn't surface its `Hand` as a named export.
// Import the whole module then destructure.
import pokersolver from 'pokersolver';
const { Hand: PokerHand } = pokersolver;
import type {
  Card,
  HandEndResult,
  HandHistoryEntry,
  HandLogData,
  HandPlayerChipSnapshot,
  HandPlayerPublic,
  HandStatePrivate,
  HandStatePublic,
  PlayerAction,
} from '@holdem/shared';
import { newShuffledDeck } from './deck.js';

// ============================================================
// Types
// ============================================================

export interface Player {
  seat: number;
  userId: string;
  name: string;
  chips: number;              // Remaining stack (mutates)
  startingChips: number;      // Snapshot at hand start (immutable) — for HandLog
  bet: number;                // Committed this betting round
  totalBet: number;           // Committed this whole hand
  status: 'active' | 'folded' | 'all-in';
  holeCards: [Card, Card];
}

export interface HandState {
  handNumber: number;         // Server-assigned sequential number within room
  phase: 'preflop' | 'flop' | 'turn' | 'river' | 'showdown' | 'ended';
  deck: Card[];
  community: Card[];
  players: Player[];          // Sorted by seat ASC — index used everywhere
  dealerIdx: number;
  smallBlind: number;
  bigBlind: number;
  minRaise: number;           // Simplified per user's choice = bigBlind
  currentBet: number;         // Highest bet this round
  pot: number;
  currentPlayerIdx: number | null;
  // Idxs of active players who still owe a decision this round. Empty = round closes.
  // Reset on new street. On raise, all other active players are re-added.
  toAct: Set<number>;
  actionTimeoutSeconds: number;
  deadline: number | null; // Epoch ms; null when no current turn (ended / all-in)
  // Epoch ms when the current player's turn started (base window counts
  // from here). Used to compute how much time bank they actually spent
  // when their turn ends. Null when no active turn.
  turnStartedAt: number | null;
  // True once the CURRENT player has activated their time bank on this
  // turn (max one activation per turn). Reset to false in refreshDeadline
  // whenever the turn advances.
  currentTurnExtended: boolean;
  endResult: HandEndResult | null;
  startedAt: number;       // Epoch ms — hand start time for HandLog
  history: HandHistoryEntry[]; // Accumulated log for persistence
  // Set once an all-in runout begins (>1 non-folded, <=1 still able to act).
  // In-memory only, never persisted — a runout always reaches real showdown,
  // so HandEndResult.revealedHoles covers the historical record anyway. This
  // is purely a live/transient signal for early hole-card reveal + the
  // "trailing player" river highlight.
  allInRevealPayload?: Array<{ userId: string; name: string; holeCards: [Card, Card] }>;
}

// Per-player time bank (see §11.30). Persists across hands within a room —
// once used up, that's it for the session. Cleared on room close alongside
// hand state. In-memory only.
export const TIME_BANK_INITIAL_MS = 60_000;
// Cap on how much bank a single activation can spend. Bank total may be
// more; player just can't dump all of it into one decision.
export const TIME_BANK_MAX_EXTEND_MS = 30_000;
const timeBankByRoom = new Map<string, Map<string, number>>();

export function getTimeBank(roomId: string, userId: string): number {
  return timeBankByRoom.get(roomId)?.get(userId) ?? TIME_BANK_INITIAL_MS;
}

function setTimeBank(roomId: string, userId: string, ms: number): void {
  let room = timeBankByRoom.get(roomId);
  if (!room) {
    room = new Map();
    timeBankByRoom.set(roomId, room);
  }
  room.set(userId, Math.max(0, ms));
}

// Recompute deadline based on current turn — base timeout only, NO time
// bank auto-added. Bank is only spent via explicit extendCurrentTurn +
// actual elapsed time (see consumeExtensionForCurrentTurn below).
// Called after every mutation that might change currentPlayerIdx; also
// resets turnStartedAt + currentTurnExtended so the new player gets a
// fresh chance to use their bank this turn.
function refreshDeadline(hand: HandState): void {
  if (hand.currentPlayerIdx === null || hand.phase === 'ended') {
    hand.deadline = null;
    hand.turnStartedAt = null;
    hand.currentTurnExtended = false;
    return;
  }
  const now = Date.now();
  hand.turnStartedAt = now;
  hand.deadline = now + hand.actionTimeoutSeconds * 1000;
  hand.currentTurnExtended = false;
}

// Manual time-bank activation. Extends the current turn's deadline by
// min(TIME_BANK_MAX_EXTEND_MS, remainingBank) and sets currentTurnExtended
// so the button won't reappear this turn. Does NOT deduct from the bank
// immediately — the actual amount spent depends on how long the player
// takes to act; the deduction happens in consumeExtensionForCurrentTurn
// when the turn ends. Callers should reschedule the auto-action timer
// after this returns ok:true (deadline moved out).
export type ExtendTimeBankOutcome =
  | { ok: true; addedMs: number; newDeadline: number; remainingBankMs: number }
  | { ok: false; error: string };

export function extendCurrentTurn(
  roomId: string,
  userId: string,
): ExtendTimeBankOutcome {
  const hand = hands.get(roomId);
  if (!hand) return { ok: false, error: '沒有進行中的牌局' };
  if (hand.phase === 'ended') return { ok: false, error: '牌局已結束' };
  if (hand.currentPlayerIdx === null || hand.deadline === null) {
    return { ok: false, error: '目前無人可行動' };
  }
  const cur = hand.players[hand.currentPlayerIdx];
  if (cur.userId !== userId) return { ok: false, error: '還沒輪到你' };
  if (hand.currentTurnExtended) {
    return { ok: false, error: '本回合已使用時間銀行' };
  }
  const bank = getTimeBank(roomId, userId);
  if (bank <= 0) return { ok: false, error: '時間銀行已用完' };
  const addedMs = Math.min(TIME_BANK_MAX_EXTEND_MS, bank);
  hand.deadline = hand.deadline + addedMs;
  hand.currentTurnExtended = true;
  // Bank NOT touched here — see consumeExtensionForCurrentTurn.
  return {
    ok: true,
    addedMs,
    newDeadline: hand.deadline,
    remainingBankMs: bank,
  };
}

// Called just before advancing to the next player. If the current player
// activated their time bank on this turn, deduct the actual overrun past
// the base window from their bank. Elapsed can never exceed base +
// extendedMs because the auto-action timer fires at the extended
// deadline — natural upper bound = min(TIME_BANK_MAX_EXTEND_MS, bank).
function consumeExtensionForCurrentTurn(hand: HandState, roomId: string): void {
  if (!hand.currentTurnExtended) return;
  if (hand.currentPlayerIdx === null || hand.turnStartedAt === null) return;
  const elapsedMs = Date.now() - hand.turnStartedAt;
  const overBaseMs = elapsedMs - hand.actionTimeoutSeconds * 1000;
  if (overBaseMs <= 0) return;
  const player = hand.players[hand.currentPlayerIdx];
  const spent = Math.min(TIME_BANK_MAX_EXTEND_MS, overBaseMs);
  const currentBank = getTimeBank(roomId, player.userId);
  setTimeBank(roomId, player.userId, currentBank - spent);
}

// ============================================================
// Module state
// ============================================================

const hands = new Map<string, HandState>();
// Preserved across hands so dealer button rotates. Wiped by clearRoomState.
const lastDealerByRoom = new Map<string, number>();

// ============================================================
// Public accessors
// ============================================================

export function getHand(roomId: string): HandState | undefined {
  return hands.get(roomId);
}

// True while a hand is present AND not yet ended (owner can't game:start).
// game:end clears entirely; naturally ended hands stay in memory as 'ended'
// until owner starts next one OR game:end is called.
export function hasActiveHand(roomId: string): boolean {
  const h = hands.get(roomId);
  return !!h && h.phase !== 'ended';
}

// Isolated in its own function so TS re-checks the full `phase` union instead
// of the narrowed-to-exclude-'ended' type callers get after their own earlier
// `phase !== 'ended'` guard — advanceAfterAction can still set it to 'ended'.
function isEnded(hand: HandState): boolean {
  return hand.phase === 'ended';
}

export function clearRoomState(roomId: string): void {
  hands.delete(roomId);
  lastDealerByRoom.delete(roomId);
  timeBankByRoom.delete(roomId);
}

// ============================================================
// Dealer rotation
// ============================================================

function pickNextDealerSeat(
  prev: number | undefined,
  seatsSortedAsc: number[],
): number {
  if (seatsSortedAsc.length === 0) throw new Error('no seats');
  if (prev === undefined) return seatsSortedAsc[0];
  for (const s of seatsSortedAsc) if (s > prev) return s;
  return seatsSortedAsc[0];
}

// ============================================================
// Start a hand
// ============================================================

export interface StartHandInput {
  seat: number;
  userId: string;
  name: string;
  chipsAtTable: number;
}

export function startHand(
  roomId: string,
  seatedPlayers: StartHandInput[],
  smallBlind: number,
  bigBlind: number,
  actionTimeoutSeconds: number,
  handNumber: number,
): HandState {
  if (seatedPlayers.length < 2) {
    throw new Error('startHand: need at least 2 seated players');
  }

  const sorted = [...seatedPlayers].sort((a, b) => a.seat - b.seat);
  const seatsSorted = sorted.map((p) => p.seat);
  const dealerSeat = pickNextDealerSeat(lastDealerByRoom.get(roomId), seatsSorted);
  lastDealerByRoom.set(roomId, dealerSeat);
  const dealerIdx = sorted.findIndex((p) => p.seat === dealerSeat);

  // Round-robin deal starting from player after dealer (standard).
  const deck = newShuffledDeck();
  const hole: Card[][] = sorted.map(() => []);
  for (let round = 0; round < 2; round++) {
    for (let i = 0; i < sorted.length; i++) {
      const idx = (dealerIdx + 1 + i) % sorted.length;
      const c = deck.pop();
      if (!c) throw new Error('startHand: deck underflow');
      hole[idx].push(c);
    }
  }

  const players: Player[] = sorted.map((p, i) => ({
    seat: p.seat,
    userId: p.userId,
    name: p.name,
    chips: p.chipsAtTable,
    startingChips: p.chipsAtTable,
    bet: 0,
    totalBet: 0,
    status: 'active',
    holeCards: [hole[i][0], hole[i][1]],
  }));

  const hand: HandState = {
    handNumber,
    phase: 'preflop',
    deck,
    community: [],
    players,
    dealerIdx,
    smallBlind,
    bigBlind,
    minRaise: bigBlind,
    currentBet: 0,
    pot: 0,
    currentPlayerIdx: null,
    toAct: new Set(),
    actionTimeoutSeconds,
    deadline: null,
    turnStartedAt: null,
    currentTurnExtended: false,
    endResult: null,
    startedAt: Date.now(),
    history: [],
  };

  // Post blinds. Heads-up: dealer is SB. 3+: SB = player left of dealer.
  const isHeadsUp = players.length === 2;
  const sbIdx = isHeadsUp ? dealerIdx : nextOccupiedIdx(hand, dealerIdx);
  const bbIdx = nextOccupiedIdx(hand, sbIdx);
  postBlind(hand, sbIdx, smallBlind);
  postBlind(hand, bbIdx, bigBlind);
  // Others owe the full big blind even if the BB player was too short to post
  // it. With at most one player left to act there's nobody to bet against, so
  // they only owe what the all-in blinds actually put in.
  const activeCount = players.filter((p) => p.status === 'active').length;
  hand.currentBet =
    activeCount > 1 ? bigBlind : Math.max(...players.map((p) => p.bet));

  // All active players owe an action this round.
  for (let i = 0; i < players.length; i++) {
    if (players[i].status === 'active') hand.toAct.add(i);
  }

  // First-to-act preflop:
  //   Heads-up: dealer (SB) acts first
  //   3+: player left of BB (UTG)
  hand.currentPlayerIdx = isHeadsUp
    ? dealerIdx
    : nextActiveIdx(hand, bbIdx);

  // If the blinds put players all-in and nobody left owes a call, skip
  // straight to run-out. Someone facing an all-in blind still gets to decide.
  const someoneOwesCall = players.some(
    (p) => p.status === 'active' && p.bet < hand.currentBet,
  );
  if (!someoneOwesCall) maybeAdvanceIfNoAction(hand);

  refreshDeadline(hand);
  hands.set(roomId, hand);
  return hand;
}

// ============================================================
// Player action
// ============================================================

export type AppliedActionLog = {
  seat: number;
  userId: string;
  name: string;
  phase: 'preflop' | 'flop' | 'turn' | 'river';
  actionType: 'fold' | 'check' | 'call' | 'raise' | 'all-in';
  amount?: number; // Chips added to pot by this action
};

export type ApplyActionOutcome =
  | { ok: true; ended: boolean; log: AppliedActionLog }
  | { ok: false; error: string };

// Applies an action from the player whose turn it currently is.
// Returns whether the hand transitioned to phase='ended'.
export function applyAction(
  roomId: string,
  userId: string,
  action: PlayerAction,
): ApplyActionOutcome {
  const hand = hands.get(roomId);
  if (!hand) return { ok: false, error: '沒有進行中的牌局' };
  if (hand.phase === 'ended') return { ok: false, error: '牌局已結束' };
  if (hand.currentPlayerIdx === null) {
    return { ok: false, error: '目前無人可行動' };
  }
  const cur = hand.players[hand.currentPlayerIdx];
  if (cur.userId !== userId) {
    return { ok: false, error: '還沒輪到你' };
  }
  if (cur.status !== 'active') {
    return { ok: false, error: '你已無法行動' };
  }

  // Snapshot BEFORE any state change — used to build the action log entry.
  const logSeat = cur.seat;
  const logName = cur.name;
  const logPhase = hand.phase as AppliedActionLog['phase'];
  const betBefore = cur.bet;

  switch (action.type) {
    case 'fold':
      cur.status = 'folded';
      break;
    case 'check':
      if (cur.bet < hand.currentBet) {
        return { ok: false, error: '無法過牌,還有下注要跟' };
      }
      break;
    case 'call': {
      const toCall = Math.min(hand.currentBet - cur.bet, cur.chips);
      if (toCall <= 0) return { ok: false, error: '無需跟注' };
      commitBet(cur, hand, toCall);
      break;
    }
    case 'raise': {
      // T3: require integer amount at the boundary. Zod schema already
      // enforces this at the Socket entry; this is defense-in-depth for
      // any future caller that reaches applyAction without going through
      // the socket schema (e.g. an internal auto-action path).
      if (!Number.isInteger(action.amount)) {
        return { ok: false, error: '加注金額必須為整數' };
      }
      const totalTarget = action.amount;
      if (!Number.isFinite(totalTarget)) {
        return { ok: false, error: '加注金額無效' };
      }
      const additional = totalTarget - cur.bet;
      if (additional <= 0) return { ok: false, error: '加注金額太小' };
      if (additional > cur.chips) return { ok: false, error: '籌碼不足' };
      // Min raise = currentBet + minRaise increment.
      // Exception: all-in for less is legal but doesn't reopen action.
      const isAllIn = additional === cur.chips;
      const minTotalRaise = hand.currentBet + hand.minRaise;
      if (!isAllIn && totalTarget < minTotalRaise) {
        return { ok: false, error: `最少加到 ${minTotalRaise}` };
      }
      commitBet(cur, hand, additional);
      if (totalTarget > hand.currentBet) {
        const isFullRaise = additional >= hand.minRaise;
        hand.currentBet = totalTarget;
        if (isFullRaise) reopenActionExcept(hand, hand.currentPlayerIdx!);
      }
      break;
    }
    case 'all-in': {
      const additional = cur.chips;
      if (additional <= 0) return { ok: false, error: '無籌碼可下' };
      commitBet(cur, hand, additional);
      if (cur.bet > hand.currentBet) {
        const isFullRaise = cur.bet - hand.currentBet >= hand.minRaise;
        hand.currentBet = cur.bet;
        if (isFullRaise) reopenActionExcept(hand, hand.currentPlayerIdx!);
      }
      break;
    }
  }

  // Build log entry BEFORE advancing (which might change hand.phase).
  const amountAdded = cur.bet - betBefore; // chips actually put in this action
  // If a call/raise put the player at 0 chips, log as 'all-in' instead of
  // the raw action type — that way client audio + history reflect "went
  // all-in" regardless of which button the player used to get there.
  // (Fold never commits chips; explicit 'all-in' stays 'all-in'.)
  // Re-read status via array — TS narrows `cur.status` to exclude 'all-in'
  // after the switch above (doesn't see commitBet mutating it).
  const finalStatus = hand.players[hand.currentPlayerIdx].status;
  const effectiveActionType: AppliedActionLog['actionType'] =
    finalStatus === 'all-in' ? 'all-in' : action.type;
  const log: AppliedActionLog = {
    seat: logSeat,
    userId,
    name: logName,
    phase: logPhase,
    actionType: effectiveActionType,
    amount: amountAdded > 0 ? amountAdded : undefined,
  };
  // Persist into the hand's own history (for HandLog snapshot at end).
  hand.history.push({
    kind: 'action',
    entry: {
      roomId,
      seat: logSeat,
      name: logName,
      phase: logPhase,
      actionType: effectiveActionType,
      amount: amountAdded > 0 ? amountAdded : undefined,
      ts: Date.now(),
    },
  });

  // Current player is done for this round (unless a raise reopened them,
  // which the branch above handles by NOT re-adding themselves).
  hand.toAct.delete(hand.currentPlayerIdx);

  // If they activated time bank on this turn, deduct actual overrun past
  // the base window from their bank BEFORE refreshDeadline resets state.
  consumeExtensionForCurrentTurn(hand, roomId);

  advanceAfterAction(hand);
  refreshDeadline(hand);
  return { ok: true, ended: isEnded(hand), log };
}

// After a full raise, every OTHER active player must decide again.
function reopenActionExcept(hand: HandState, raiserIdx: number): void {
  for (let i = 0; i < hand.players.length; i++) {
    if (i === raiserIdx) continue;
    if (hand.players[i].status === 'active') hand.toAct.add(i);
  }
}

function commitBet(player: Player, hand: HandState, amount: number): void {
  const paid = Math.min(amount, player.chips);
  player.chips -= paid;
  player.bet += paid;
  player.totalBet += paid;
  hand.pot += paid;
  if (player.chips === 0) player.status = 'all-in';
}

function postBlind(hand: HandState, idx: number, amount: number): void {
  commitBet(hand.players[idx], hand, amount);
}

// ============================================================
// Round / phase advancement
// ============================================================

function advanceAfterAction(hand: HandState): void {
  // 1. Fold-out check: only 1 non-folded → wins immediately.
  const remaining = hand.players.filter((p) => p.status !== 'folded');
  if (remaining.length === 1) {
    endWithFoldout(hand, remaining[0]);
    return;
  }

  // 2. Round closed when nobody is still owing an action.
  if (hand.toAct.size === 0) {
    advancePhase(hand);
    return;
  }

  // 3. Move to next player who still owes action.
  const nextIdx = nextIdxInToAct(hand, hand.currentPlayerIdx!);
  hand.currentPlayerIdx = nextIdx;
}

// Next idx (clockwise, wrapping) that's in toAct. Returns null if empty.
function nextIdxInToAct(hand: HandState, fromIdx: number): number | null {
  const n = hand.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (hand.toAct.has(idx)) return idx;
  }
  return null;
}

// R4: Shared street-advance primitive used by advancePhase (normal action
// completion) and maybeAdvanceIfNoAction (all-in runout). Transitions phase
// by one step according to the street table, deals the matching community
// cards, pushes the street history + all-in reveal, and runs showdown if
// we've landed there. Returns the new phase so the caller can early-exit on
// 'showdown' / 'ended'.
//
// Deliberately does NOT touch toAct / minRaise / currentPlayerIdx — those
// decisions belong to the caller (normal advance clears them for a new
// betting round; runout doesn't).
function dealNextStreet(hand: HandState): HandState['phase'] {
  const nextPhase = ({
    preflop: 'flop',
    flop: 'turn',
    turn: 'river',
    river: 'showdown',
    showdown: 'ended',
    ended: 'ended',
  } as const)[hand.phase];
  hand.phase = nextPhase;

  if (nextPhase === 'flop') dealCommunity(hand, 3);
  else if (nextPhase === 'turn') dealCommunity(hand, 1);
  else if (nextPhase === 'river') dealCommunity(hand, 1);

  if (
    nextPhase === 'flop' ||
    nextPhase === 'turn' ||
    nextPhase === 'river'
  ) {
    maybeRevealAllIn(hand);
    hand.history.push({
      kind: 'street',
      phase: nextPhase,
      cards: hand.community.slice(),
      trailingUserId: computeTrailingUserId(hand),
    });
  }

  if (nextPhase === 'showdown') {
    endWithShowdown(hand);
  }

  return nextPhase;
}

function advancePhase(hand: HandState): void {
  // Reset per-round bets, keep currentBet=0 for next round.
  for (const p of hand.players) p.bet = 0;
  hand.currentBet = 0;
  hand.minRaise = hand.bigBlind;
  hand.toAct.clear();

  const newPhase = dealNextStreet(hand);
  if (newPhase === 'showdown' || newPhase === 'ended') return;

  // Every active player owes an action this new round.
  for (let i = 0; i < hand.players.length; i++) {
    if (hand.players[i].status === 'active') hand.toAct.add(i);
  }
  // First to act post-flop: first active seat left of dealer.
  hand.currentPlayerIdx = nextActiveIdx(hand, hand.dealerIdx);

  // If everyone remaining is all-in → run out board + showdown.
  maybeAdvanceIfNoAction(hand);
}

// Fast-forward through remaining streets when no player can act (everyone all-in
// or only 1 non-folded — but that's caught earlier).
function maybeAdvanceIfNoAction(hand: HandState): void {
  while (
    hand.phase !== 'ended' &&
    hand.phase !== 'showdown' &&
    hand.players.filter((p) => p.status === 'active').length <= 1
  ) {
    // If 1 active player still, they auto-check to end of hand (no raise
    // possible when everyone else is all-in, since betting can't reopen).
    // Just advance phase without further actions.
    for (const p of hand.players) p.bet = 0;
    hand.currentBet = 0;

    const newPhase = dealNextStreet(hand);
    if (newPhase === 'showdown') return;
    // Loop again — still "no action possible" state (active still <=1)
    // keeps advancing all the way through showdown.
  }
  // Otherwise leave currentPlayerIdx as set by caller.
}

function dealCommunity(hand: HandState, count: number): void {
  for (let i = 0; i < count; i++) {
    const c = hand.deck.pop();
    if (!c) throw new Error('dealCommunity: deck underflow');
    hand.community.push(c);
  }
}

// Idempotent: once set, an all-in runout's hole cards stay revealed for the
// rest of the hand. Triggers on the same condition maybeAdvanceIfNoAction
// uses to fast-forward (>1 non-folded, <=1 of them still able to act).
function maybeRevealAllIn(hand: HandState): void {
  if (hand.allInRevealPayload) return;
  const nonFolded = hand.players.filter((p) => p.status !== 'folded');
  const stillActive = nonFolded.filter((p) => p.status === 'active');
  if (nonFolded.length > 1 && stillActive.length <= 1) {
    hand.allInRevealPayload = nonFolded.map((p) => ({
      userId: p.userId,
      name: p.name,
      holeCards: p.holeCards,
    }));
  }
}

// Who's currently behind, for the river-flip highlight. Only meaningful (and
// only computed) once an all-in reveal has happened — a normal in-progress
// hand must never leak "who's ahead" via this path.
function computeTrailingUserId(hand: HandState): string | undefined {
  if (!hand.allInRevealPayload) return undefined;
  const boardStrs = hand.community.map(cardToStr);
  if (boardStrs.length === 0) return undefined;
  const contenders = hand.players.filter((p) => p.status !== 'folded');
  const solved = contenders.map((p) => {
    const cards = [...p.holeCards.map(cardToStr), ...boardStrs];
    return { player: p, hand: PokerHand.solve(cards) };
  });
  // Seat-ordered iteration so an exact tie keeps the lower-seat player as
  // "trailing" (deterministic, matches the side-pot tie simplification).
  let worst = solved[0];
  for (const s of solved.slice(1)) {
    if (s.hand.loseTo(worst.hand)) worst = s;
  }
  return worst.player.userId;
}

// ============================================================
// Hand endings
// ============================================================

function endWithFoldout(hand: HandState, winner: Player): void {
  winner.chips += hand.pot;
  hand.endResult = {
    reason: 'fold-out',
    winners: [
      { userId: winner.userId, name: winner.name, amount: hand.pot },
    ],
    revealedHoles: [],
    players: buildChipSnapshot(hand),
  };
  hand.pot = 0;
  hand.currentPlayerIdx = null;
  hand.phase = 'ended';
}

// One slice of the pot at a given contribution level. `amount` is what
// everyone at/above `level` chipped in for this slice; `eligible` is who's
// still in the hand (not folded) and therefore allowed to win it.
interface PotLayer {
  amount: number;
  eligible: Player[];
}

// Splits the hand's total contributions into side-pot layers so nobody can
// win more than they (and everyone who matched them) actually put in.
// Folded players' chips still count toward layer sizes — they just can't be
// eligible winners — and a layer with only one eligible player is exactly
// how an uncalled/conceded bet gets returned to whoever put it in.
export function buildSidePots(players: Player[]): PotLayer[] {
  const contributors = players.filter((p) => p.totalBet > 0);
  const levels = [...new Set(contributors.map((p) => p.totalBet))].sort(
    (a, b) => a - b,
  );
  const layers: PotLayer[] = [];
  let prevLevel = 0;
  for (const level of levels) {
    const atOrAbove = contributors.filter((p) => p.totalBet >= level);
    const amount = (level - prevLevel) * atOrAbove.length;
    if (amount > 0) {
      layers.push({
        amount,
        eligible: atOrAbove.filter((p) => p.status !== 'folded'),
      });
    }
    prevLevel = level;
  }
  return layers;
}

function endWithShowdown(hand: HandState): void {
  const contenders = hand.players.filter((p) => p.status !== 'folded');
  const boardStrs = hand.community.map(cardToStr);

  const solved = contenders.map((p) => {
    const cards = [...p.holeCards.map(cardToStr), ...boardStrs];
    return { player: p, hand: PokerHand.solve(cards) };
  });
  const solvedFor = (p: Player) => solved.find((s) => s.player === p)!;

  // Award each side-pot layer independently — a short-stacked all-in can
  // only win what they (and their callers) put in; any excess above that
  // stays in a higher layer that only the deeper stacks are eligible for.
  const wonByUserId = new Map<string, number>();
  for (const layer of buildSidePots(hand.players)) {
    const eligibleSolved = layer.eligible.map(solvedFor);
    if (eligibleSolved.length === 0) continue; // defensive; shouldn't happen
    const layerWinningHands = PokerHand.winners(
      eligibleSolved.map((s) => s.hand),
    );
    const layerWinners = eligibleSolved.filter((s) =>
      layerWinningHands.includes(s.hand),
    );
    const share = Math.floor(layer.amount / layerWinners.length);
    const remainder = layer.amount - share * layerWinners.length;
    layerWinners.forEach((s, i) => {
      const amount = share + (i === 0 ? remainder : 0);
      s.player.chips += amount;
      wonByUserId.set(
        s.player.userId,
        (wonByUserId.get(s.player.userId) ?? 0) + amount,
      );
    });
  }

  // One aggregated entry per winner (they may have won across several
  // layers), ordered by seat for stable, predictable display.
  const winnerResults: HandEndResult['winners'] = contenders
    .filter((p) => wonByUserId.has(p.userId))
    .map((p) => ({
      userId: p.userId,
      name: p.name,
      amount: wonByUserId.get(p.userId)!,
      // Short name (e.g. "Two Pair") — client translates to Chinese.
      handRank: solvedFor(p).hand.name,
    }));

  hand.endResult = {
    reason: 'showdown',
    winners: winnerResults,
    revealedHoles: contenders.map((p) => ({
      userId: p.userId,
      holeCards: p.holeCards,
      handRank: solvedFor(p).hand.name,
    })),
    players: buildChipSnapshot(hand),
  };
  hand.pot = 0;
  hand.currentPlayerIdx = null;
  hand.phase = 'ended';
}

// ============================================================
// Player iteration
// ============================================================

// Next occupied index (any status) after `fromIdx`, wrapping.
function nextOccupiedIdx(hand: HandState, fromIdx: number): number {
  return (fromIdx + 1) % hand.players.length;
}

// Next player still able to act (status === 'active') after `fromIdx`,
// wrapping. Returns `fromIdx` itself if nobody else qualifies.
function nextActiveIdx(hand: HandState, fromIdx: number): number {
  const n = hand.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    if (hand.players[idx].status === 'active') return idx;
  }
  return fromIdx;
}

// ============================================================
// Serialization
// ============================================================

function toPublicPlayer(p: Player, timeBankMs: number): HandPlayerPublic {
  return {
    seat: p.seat,
    userId: p.userId,
    name: p.name,
    chips: p.chips,
    bet: p.bet,
    totalBet: p.totalBet,
    status: p.status,
    timeBankMs,
  };
}

export function toPublicState(hand: HandState, roomId: string): HandStatePublic {
  return {
    handNumber: hand.handNumber,
    phase: hand.phase,
    community: hand.community,
    pot: hand.pot,
    currentBet: hand.currentBet,
    minRaise: hand.minRaise,
    dealerSeat: hand.players[hand.dealerIdx].seat,
    currentPlayerSeat:
      hand.currentPlayerIdx !== null
        ? hand.players[hand.currentPlayerIdx].seat
        : null,
    actionTimeoutSeconds: hand.actionTimeoutSeconds,
    deadline: hand.deadline,
    currentTurnExtended: hand.currentTurnExtended,
    players: hand.players.map((p) => toPublicPlayer(p, getTimeBank(roomId, p.userId))),
  };
}

// What the table looks like while an already-decided all-in runout is still
// being flipped on screen: bets are in, nobody is to act, and neither the
// winner's payout nor the final board is visible yet.
export function toRunoutState(hand: HandState, roomId: string): HandStatePublic {
  return {
    ...toPublicState(hand, roomId),
    phase: 'showdown',
    community: [],
    pot: hand.players.reduce((sum, p) => sum + p.totalBet, 0),
    currentPlayerSeat: null,
    deadline: null,
    currentTurnExtended: false,
    players: hand.players.map((p) => ({
      ...toPublicPlayer(p, getTimeBank(roomId, p.userId)),
      chips: p.startingChips - p.totalBet,
      bet: 0,
    })),
  };
}

export function getPrivateFor(
  hand: HandState,
  userId: string,
): HandStatePrivate | null {
  const p = hand.players.find((pl) => pl.userId === userId);
  if (!p) return null;
  return {
    holeCards: p.holeCards,
    handRank: evalHandRank(p.holeCards, hand.community),
  };
}

// Compute pokersolver `name` for hole + community. Preflop (0 community
// cards) returns '' — the player already sees their two hole cards, so a
// "Pair"/"High Card" label adds no information (S4 in audit). The client
// conditionally renders when handRank is non-empty.
function evalHandRank(hole: [Card, Card], community: Card[]): string {
  if (community.length === 0) return '';
  const cards = [...hole.map(cardToStr), ...community.map(cardToStr)];
  return PokerHand.solve(cards).name;
}

// Access the end-of-hand result (winners + reveals) if the hand ended.
export function getEndResult(hand: HandState): HandEndResult | null {
  return hand.endResult;
}

// Everyone's stack at this exact moment — called once final chip mutations
// (showdown/foldout payouts) are already applied, so `finalChips` is settled.
function buildChipSnapshot(hand: HandState): HandPlayerChipSnapshot[] {
  return hand.players.map((p) => ({
    seat: p.seat,
    userId: p.userId,
    name: p.name,
    startingChips: p.startingChips,
    finalChips: p.chips,
  }));
}

// Serialise an ended hand into the JSON blob persisted in HandLog.data.
// Must be called after phase === 'ended' — throws otherwise.
export function buildHandLogData(hand: HandState): HandLogData {
  if (hand.phase !== 'ended' || !hand.endResult) {
    throw new Error('buildHandLogData: hand not ended');
  }
  return {
    startedAt: hand.startedAt,
    endedAt: Date.now(),
    dealerSeat: hand.players[hand.dealerIdx].seat,
    smallBlind: hand.smallBlind,
    bigBlind: hand.bigBlind,
    actionTimeoutSeconds: hand.actionTimeoutSeconds,
    players: hand.endResult.players,
    history: hand.history,
    endResult: hand.endResult,
  };
}

// Voluntary reveal after a hand ends. Any player who was in the hand
// (folded, all-in, or still active) can choose to show their cards, unless
// they've already been revealed (either by showdown or a prior reveal).
// Idempotent — returns false if not eligible / already revealed.
export function applyReveal(roomId: string, requesterId: string): boolean {
  const hand = hands.get(roomId);
  if (!hand || hand.phase !== 'ended' || !hand.endResult) return false;
  const player = hand.players.find((p) => p.userId === requesterId);
  if (!player) return false;
  if (hand.endResult.revealedHoles.some((r) => r.userId === requesterId)) {
    return false;
  }
  hand.endResult.revealedHoles.push({
    userId: requesterId,
    holeCards: player.holeCards,
    handRank: evalHandRank(player.holeCards, hand.community),
  });
  return true;
}

// Read final chips-per-player so caller can persist to Membership.chipsAtTable.
export function chipsSnapshot(
  hand: HandState,
): Array<{ userId: string; chips: number }> {
  return hand.players.map((p) => ({ userId: p.userId, chips: p.chips }));
}

// ============================================================
// Helpers
// ============================================================

function cardToStr(c: Card): string {
  // pokersolver expects rank + lowercase suit, e.g. "As", "Td", "9h", "2c"
  return `${c.rank}${c.suit.toLowerCase()}`;
}
