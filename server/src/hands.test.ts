// Unit tests for the pure-function heart of the hand engine (O4 in
// docs/AUDIT_2026-10-20.md).
//
// Scope: side-pot math and blind escalation — the two places where a silent
// regression would quietly make a player feel cheated. endWithShowdown
// integration coverage is deferred (needs real card fixtures + pokersolver).
import { afterEach, describe, expect, it } from 'vitest';
import { blindsForLevel, computeSidePots } from '@holdem/shared';
import {
  applyAction,
  buildSidePots,
  clearRoomState,
  startHand,
  type Player,
} from './hands.js';
import type { Card } from '@holdem/shared';

// Minimal player builder — only the fields buildSidePots actually reads.
// All other fields are placeholders; chips/hole cards are irrelevant here.
const DUMMY_CARD: Card = { rank: '2', suit: 'S' };
function p(
  userId: string,
  totalBet: number,
  status: Player['status'] = 'active',
  seat = 0,
): Player {
  return {
    seat,
    userId,
    name: userId,
    chips: 0,
    startingChips: 0,
    bet: 0,
    totalBet,
    status,
    holeCards: [DUMMY_CARD, DUMMY_CARD],
  };
}

describe('buildSidePots', () => {
  it('returns no layers when no one contributed', () => {
    const layers = buildSidePots([p('a', 0), p('b', 0)]);
    expect(layers).toEqual([]);
  });

  it('single layer when all contributors matched to showdown', () => {
    const layers = buildSidePots([p('a', 100), p('b', 100)]);
    expect(layers).toHaveLength(1);
    expect(layers[0].amount).toBe(200);
    expect(layers[0].eligible.map((e) => e.userId)).toEqual(['a', 'b']);
  });

  it('folded contributor pays into the pot but is not eligible to win', () => {
    const layers = buildSidePots([
      p('a', 50, 'active'),
      p('b', 50, 'folded'),
      p('c', 50, 'active'),
    ]);
    expect(layers).toHaveLength(1);
    expect(layers[0].amount).toBe(150);
    expect(layers[0].eligible.map((e) => e.userId)).toEqual(['a', 'c']);
  });

  it('splits into two layers for a short-stack all-in with deeper callers', () => {
    const layers = buildSidePots([
      p('short', 50, 'all-in'),
      p('deep1', 150),
      p('deep2', 150),
    ]);
    expect(layers).toHaveLength(2);
    // Layer 1 (first 50 from each of 3 players): short can still win this.
    expect(layers[0].amount).toBe(150);
    expect(layers[0].eligible.map((e) => e.userId).sort()).toEqual(
      ['deep1', 'deep2', 'short'],
    );
    // Layer 2 (100 extra from the two deep stacks): short is NOT eligible.
    expect(layers[1].amount).toBe(200);
    expect(layers[1].eligible.map((e) => e.userId).sort()).toEqual([
      'deep1',
      'deep2',
    ]);
  });

  it('nested all-ins create three stacked layers', () => {
    const layers = buildSidePots([
      p('p1', 50, 'all-in'),
      p('p2', 100, 'all-in'),
      p('p3', 200),
    ]);
    expect(layers.map((l) => l.amount)).toEqual([150, 100, 100]);
    expect(layers[0].eligible.map((e) => e.userId).sort()).toEqual([
      'p1',
      'p2',
      'p3',
    ]);
    expect(layers[1].eligible.map((e) => e.userId).sort()).toEqual(['p2', 'p3']);
    expect(layers[2].eligible.map((e) => e.userId)).toEqual(['p3']);
    // Pot zero-sum: layers sum to total contributions.
    const totalPot = layers.reduce((s, l) => s + l.amount, 0);
    expect(totalPot).toBe(50 + 100 + 200);
  });

  it('fold-to-blinds hand: SB and UTG fold preflop, only BB eligible', () => {
    const layers = buildSidePots([
      p('sb', 5, 'folded'),
      p('bb', 10, 'active'),
      p('utg', 0, 'folded'),
    ]);
    expect(layers.map((l) => l.amount)).toEqual([10, 5]);
    expect(layers.every((l) => l.eligible.every((e) => e.userId === 'bb'))).toBe(
      true,
    );
    // Total pot still 15 — folded contributors still paid in.
    expect(layers.reduce((s, l) => s + l.amount, 0)).toBe(15);
  });
});

describe('blindsForLevel', () => {
  it('level <= 1 echoes the base blinds verbatim', () => {
    expect(blindsForLevel(5, 10, 1)).toEqual({ smallBlind: 5, bigBlind: 10 });
    expect(blindsForLevel(5, 10, 0)).toEqual({ smallBlind: 5, bigBlind: 10 });
    expect(blindsForLevel(25, 50, 1)).toEqual({ smallBlind: 25, bigBlind: 50 });
  });

  it('level 2 applies the 1.5x BB formula rounded to 5 (floored by +5)', () => {
    // base BB=10 → next = max(10+5, round5(15)=15) = 15
    expect(blindsForLevel(5, 10, 2)).toEqual({ smallBlind: 10, bigBlind: 15 });
  });

  it('later levels escalate monotonically with at least +5 per level', () => {
    let prevBB = 10;
    for (let lvl = 2; lvl <= 15; lvl += 1) {
      const { bigBlind, smallBlind } = blindsForLevel(5, 10, lvl);
      expect(bigBlind).toBeGreaterThanOrEqual(prevBB + 5);
      expect(bigBlind % 5).toBe(0);
      expect(smallBlind % 5).toBe(0);
      expect(smallBlind).toBeGreaterThanOrEqual(5);
      expect(smallBlind).toBeLessThan(bigBlind);
      prevBB = bigBlind;
    }
  });

  it('small blind never drops below 5 even for small base blinds', () => {
    // Even if base inputs would mathematically give SB < 5, output clamps.
    const { smallBlind } = blindsForLevel(5, 10, 10);
    expect(smallBlind).toBeGreaterThanOrEqual(5);
  });
});

// computeSidePots is the client-facing version used by SidePotsPanel.
// Unlike buildSidePots it runs mid-round, so it must not mistake bets that
// simply haven't been matched yet for side pots.
describe('computeSidePots (shared)', () => {
  it('returns no layers when no one contributed', () => {
    expect(
      computeSidePots([
        { userId: 'a', name: 'Alice', totalBet: 0, status: 'active' },
      ]),
    ).toEqual([]);
  });

  it('includes eligible player names + ids on the single-pot showdown case', () => {
    const layers = computeSidePots([
      { userId: 'a', name: 'Alice', totalBet: 100, status: 'active' },
      { userId: 'b', name: 'Bob', totalBet: 100, status: 'active' },
    ]);
    expect(layers).toHaveLength(1);
    expect(layers[0].amount).toBe(200);
    expect(layers[0].eligibleUserIds.sort()).toEqual(['a', 'b']);
    expect(layers[0].eligibleNames.sort()).toEqual(['Alice', 'Bob']);
  });

  it('excludes folded players from eligibleNames even if they contributed', () => {
    const layers = computeSidePots([
      { userId: 'a', name: 'Alice', totalBet: 50, status: 'active' },
      { userId: 'b', name: 'Bob', totalBet: 50, status: 'folded' },
    ]);
    expect(layers).toHaveLength(1);
    expect(layers[0].amount).toBe(100);
    expect(layers[0].eligibleNames).toEqual(['Alice']);
    expect(layers[0].eligibleUserIds).toEqual(['a']);
  });

  it('short-stack all-in creates a second layer the short stack cannot win', () => {
    const layers = computeSidePots([
      { userId: 'short', name: 'Short', totalBet: 50, status: 'all-in' },
      { userId: 'deep', name: 'Deep', totalBet: 150, status: 'active' },
      { userId: 'other', name: 'Other', totalBet: 150, status: 'active' },
    ]);
    expect(layers).toHaveLength(2);
    expect(layers[0].amount).toBe(150);
    expect(layers[0].eligibleNames.sort()).toEqual(['Deep', 'Other', 'Short']);
    expect(layers[1].amount).toBe(200);
    expect(layers[1].eligibleNames.sort()).toEqual(['Deep', 'Other']);
    expect(layers[1].eligibleNames).not.toContain('Short');
  });

  it('unmatched blinds and folded bets are one pot, not side pots', () => {
    const layers = computeSidePots([
      { userId: 'sb', name: 'SB', totalBet: 5, status: 'folded' },
      { userId: 'bb', name: 'BB', totalBet: 10, status: 'active' },
      { userId: 'utg', name: 'UTG', totalBet: 30, status: 'active' },
      { userId: 'btn', name: 'BTN', totalBet: 0, status: 'active' },
    ]);
    expect(layers).toHaveLength(1);
    expect(layers[0].amount).toBe(45);
  });

  it('a player yet to call can still win the side pot', () => {
    const layers = computeSidePots([
      { userId: 'short', name: 'Short', totalBet: 50, status: 'all-in' },
      { userId: 'deep', name: 'Deep', totalBet: 150, status: 'active' },
      { userId: 'next', name: 'Next', totalBet: 10, status: 'active' },
    ]);
    expect(layers.map((l) => l.amount)).toEqual([110, 100]);
    expect(layers[1].eligibleNames).toEqual(['Deep', 'Next']);
  });
});

// Short blinds used to end the hand before the remaining player could decide,
// taking a call/fold choice away from them (and freezing the room).
describe('startHand with all-in blinds (blinds 5/10, seat 1 deals)', () => {
  const ROOM = 'test-room';
  afterEach(() => clearRoomState(ROOM));
  const deal = (...stacks: number[]) =>
    startHand(
      ROOM,
      stacks.map((chipsAtTable, i) => ({
        seat: i + 1,
        userId: `u${i + 1}`,
        name: `P${i + 1}`,
        chipsAtTable,
      })),
      5,
      10,
      30,
      1,
    );
  const totalChips = (players: Player[]) =>
    players.reduce((sum, pl) => sum + pl.chips, 0);

  it('heads-up: SB still chooses when the BB is all-in for more', () => {
    const hand = deal(1000, 10);
    expect(hand.phase).toBe('preflop');
    expect(hand.currentPlayerIdx).toBe(0);
    expect(hand.deadline).not.toBeNull();

    expect(applyAction(ROOM, 'u1', { type: 'call' })).toMatchObject({
      ok: true,
      ended: true,
    });
    expect(hand.endResult?.reason).toBe('showdown');
    expect(hand.players.map((pl) => pl.totalBet)).toEqual([10, 10]);
    expect(totalChips(hand.players)).toBe(1010);
  });

  it('heads-up: SB can fold to an all-in BB', () => {
    const hand = deal(1000, 10);
    applyAction(ROOM, 'u1', { type: 'fold' });
    expect(hand.endResult?.reason).toBe('fold-out');
    expect(hand.players.map((pl) => pl.chips)).toEqual([995, 15]);
  });

  it('three-handed: the dealer still acts when both blinds are all-in', () => {
    const hand = deal(1000, 5, 10);
    expect(hand.phase).toBe('preflop');
    expect(hand.currentPlayerIdx).toBe(0);

    applyAction(ROOM, 'u1', { type: 'fold' });
    expect(hand.endResult?.reason).toBe('showdown');
    expect(hand.players[0].chips).toBe(1000);
    expect(totalChips(hand.players)).toBe(1015);
  });

  it('runs out immediately when the live player already covers the all-in', () => {
    const shortSb = deal(5, 1000);
    expect(shortSb.phase).toBe('ended');
    expect(totalChips(shortSb.players)).toBe(1005);
    clearRoomState(ROOM);

    const shortBb = deal(1000, 3);
    expect(shortBb.phase).toBe('ended');
    expect(totalChips(shortBb.players)).toBe(1003);
  });

  it('others owe the full big blind when the BB posts short', () => {
    const hand = deal(1000, 1000, 3);
    expect(hand.currentBet).toBe(10);
    applyAction(ROOM, 'u1', { type: 'call' });
    expect(hand.players[0].totalBet).toBe(10);
  });
});
