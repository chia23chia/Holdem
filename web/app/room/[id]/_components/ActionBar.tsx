'use client';
import { useEffect, useRef, useState } from 'react';
import type { PlayerAction } from '@holdem/shared';
import { useEscape } from '@/lib/useEscape';

// Small keyboard-shortcut badge; desktop-only so phones aren't littered
// with hints they can't press. `dark` variant for use on amber buttons.
function KbdHint({ k, dark = false }: { k: string; dark?: boolean }) {
  return (
    <span
      className={`ml-2 hidden rounded border px-1 text-[10px] sm:inline-block ${
        dark
          ? 'border-slate-700 text-slate-700'
          : 'border-slate-500 text-slate-400'
      }`}
    >
      {k}
    </span>
  );
}

// Inline raise picker. Choosing an amount and sending it stay two separate
// steps so a misclick can't fire off an all-in immediately.
function RaisePanel({
  minTotalRaise,
  maxTotal,
  currentBet,
  toCall,
  pot,
  step,
  onCancel,
  onConfirm,
}: {
  minTotalRaise: number;
  maxTotal: number;
  currentBet: number;
  toCall: number;
  pot: number;
  step: number;
  onCancel: () => void;
  onConfirm: (amount: number) => void;
}) {
  // Short stack: the only legal raise left is all-in.
  const min = Math.min(minTotalRaise, maxTotal);
  const [raiseInput, setRaiseInput] = useState(String(min));
  // For a short stack the all-in button lands right where 加註 was; ignore
  // the second half of a double-click.
  const openedAtRef = useRef(Date.now());
  useEscape(onCancel);

  const amount = Math.floor(Number(raiseInput));
  const valid = Number.isFinite(amount) && amount >= min && amount <= maxTotal;
  const clamp = (n: number) => Math.min(maxTotal, Math.max(min, n));

  // Pot-sized math counts our own call first: raise TO currentBet plus a
  // fraction of what the pot would be after calling.
  const presets = [
    { label: '最小', value: min },
    ...[
      { label: '1/2 池', fraction: 0.5 },
      { label: '2/3 池', fraction: 2 / 3 },
      { label: '滿池', fraction: 1 },
    ].map(({ label, fraction }) => ({
      label,
      value: clamp(currentBet + Math.floor((pot + toCall) * fraction)),
    })),
    { label: 'All-in', value: maxTotal },
  ];

  function handleSlide(value: number) {
    // Snap to whole steps, but keep the two ends exact.
    const snapped = min + Math.round((value - min) / step) * step;
    setRaiseInput(String(value >= maxTotal ? maxTotal : clamp(snapped)));
  }

  return (
    <form
      aria-label="加註金額"
      data-raise-open
      onSubmit={(e) => {
        e.preventDefault();
        if (Date.now() - openedAtRef.current < 400) return;
        if (valid) onConfirm(amount);
      }}
    >
      {min < maxTotal && (
        <div className="mb-2 grid grid-cols-5 gap-1.5">
          {presets.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => setRaiseInput(String(p.value))}
              className={`min-h-[44px] rounded border px-1 text-xs transition-colors duration-150 ${
                amount === p.value
                  ? 'border-brass bg-brass/20 text-brass'
                  : 'border-bone/20 text-bone/80 hover:bg-white/5'
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
      )}
      {!valid && (
        <p className="mb-2 text-xs text-loss" role="alert">
          請輸入 {min}～{maxTotal}
        </p>
      )}
      <div className="lg:flex lg:gap-4">
        {min < maxTotal && (
          <div className="mb-3 flex items-center gap-3 lg:mb-0 lg:flex-1">
            <input
              type="range"
              aria-label="加註滑桿"
              className="h-11 min-w-0 flex-1 accent-brass"
              min={min}
              max={maxTotal}
              value={valid ? amount : min}
              onChange={(e) => handleSlide(Number(e.target.value))}
            />
            <input
              type="number"
              inputMode="numeric"
              aria-label="加註金額"
              className="w-24 rounded border border-bone/20 bg-bg px-2 py-2 text-right font-mono tabular-nums"
              value={raiseInput}
              onChange={(e) => setRaiseInput(e.target.value)}
              min={min}
              max={maxTotal}
            />
          </div>
        )}
        <div className="flex gap-2 lg:flex-1">
          <button
            type="button"
            onClick={onCancel}
            className="min-h-[48px] rounded border border-bone/20 px-4 text-base font-semibold text-bone/70 hover:bg-white/5"
          >
            返回
          </button>
          <button
            type="submit"
            autoFocus
            disabled={!valid}
            className={`min-h-[48px] flex-1 rounded px-4 text-base font-bold shadow-lg transition-colors duration-150 disabled:opacity-40 ${
              amount === maxTotal
                ? 'bg-red-700 text-bone hover:bg-red-600'
                : 'bg-brass text-rail hover:bg-brass/90'
            }`}
          >
            {amount === maxTotal
              ? `All-in ${maxTotal.toLocaleString()}`
              : `加註到 ${valid ? amount.toLocaleString() : '—'}`}
          </button>
        </div>
      </div>
    </form>
  );
}

export function ActionBar({
  secondsLeft,
  extended,
  currentBet,
  minRaise,
  pot,
  myBet,
  myChips,
  opponentCanAct,
  bigBlind,
  onAction,
}: {
  secondsLeft: number | null;
  // True after the player pressed 延時 on this turn — just changes color
  // to signal the countdown is now in extended-time territory.
  extended: boolean;
  currentBet: number;
  minRaise: number;
  pot: number;
  myBet: number;
  myChips: number;
  // False when every opponent left in the hand is already all-in — a raise
  // would only be refunded.
  opponentCanAct: boolean;
  bigBlind: number;
  onAction: (a: PlayerAction) => void;
}) {
  const toCall = Math.max(0, currentBet - myBet);
  const canCheck = toCall === 0;
  const minTotalRaise = currentBet + minRaise;
  const maxTotal = myBet + myChips; // = all-in
  // Calling takes the whole stack: there's nothing left to raise with.
  const callIsAllIn = !canCheck && toCall >= myChips;
  const canRaise = !callIsAllIn && opponentCanAct;
  const [raising, setRaising] = useState(false);

  // Desktop hotkeys (U-3 D): F = fold, C = check/call, R = open raise.
  // Only active while ActionBar is mounted (which is only when it's your
  // turn) so there's no "fired at wrong moment" concern. Ignored while
  // typing in a chat input or when the raise modal is already open.
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const el = document.activeElement as HTMLElement | null;
      if (el && ['INPUT', 'TEXTAREA'].includes(el.tagName)) return;
      if (raising) return;
      const key = e.key.toLowerCase();
      if (key === 'f') {
        e.preventDefault();
        onAction({ type: 'fold' });
      } else if (key === 'c') {
        e.preventDefault();
        onAction(canCheck ? { type: 'check' } : { type: 'call' });
      } else if (key === 'r' && canRaise) {
        e.preventDefault();
        setRaising(true);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [onAction, canCheck, canRaise, raising]);

  return (
    <div className="mt-2 rounded-lg border border-brass/40 bg-bg p-3 shadow-sm">
      <div className="mb-2 flex items-center justify-between text-xs">
        <span className={extended ? 'font-bold text-brass' : 'text-brass/90'}>
          {extended ? '⚡ 時間銀行' : '輪到你行動'}
        </span>
        {typeof secondsLeft === 'number' && (
          <span
            className={`font-bold ${
              extended
                ? 'text-brass'
                : secondsLeft <= 5
                  ? 'text-red-400'
                  : 'text-amber-300'
            }`}
          >
            剩 {secondsLeft}s
          </span>
        )}
      </div>
      {raising ? (
        <RaisePanel
          minTotalRaise={minTotalRaise}
          maxTotal={maxTotal}
          currentBet={currentBet}
          toCall={toCall}
          pot={pot}
          step={Math.max(1, Math.floor(bigBlind / 2))}
          onCancel={() => setRaising(false)}
          onConfirm={(amount) => {
            setRaising(false);
            onAction(
              amount === maxTotal
                ? { type: 'all-in' }
                : { type: 'raise', amount },
            );
          }}
        />
      ) : (
        /* U-4: visual weight re-balanced — Fold least prominent (ghost),
           Call/Check medium (felt green), Raise hero (brass). All three
           hit the 44pt mobile-thumb minimum via min-h-[48px]. */
        <div className="flex gap-2">
          <button
            onClick={() => onAction({ type: 'fold' })}
            className="min-h-[48px] flex-1 rounded border border-bone/20 bg-transparent px-2 py-2.5 text-base font-semibold text-bone/70 transition-colors duration-150 hover:bg-white/5"
          >
            棄牌
            <KbdHint k="F" />
          </button>
          <button
            onClick={() => onAction({ type: canCheck ? 'check' : 'call' })}
            className={`min-h-[48px] rounded px-2 py-2.5 text-base font-semibold text-bone transition-colors duration-150 ${
              callIsAllIn
                ? 'flex-[2] bg-red-700 hover:bg-red-600'
                : 'flex-1 bg-felt hover:bg-felt/80'
            }`}
          >
            {canCheck
              ? '過牌'
              : callIsAllIn
                ? `All-in 跟注 ${myChips.toLocaleString()}`
                : `跟注 ${toCall.toLocaleString()}`}
            <KbdHint k="C" />
          </button>
          {canRaise && (
            <button
              onClick={() => setRaising(true)}
              className="min-h-[48px] flex-1 rounded bg-brass px-2 py-2.5 text-base font-bold text-rail shadow-lg transition-colors duration-150 hover:bg-brass/90"
            >
              加註
              <KbdHint k="R" dark />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
