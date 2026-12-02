// Luck made visible. When chance decides something the game says so: a die rolls, the odds show,
// a lucky break gets a golden shimmer and bad luck drains the colour for a moment. Gold always
// means a good break and plum a bad one.

import { useEffect, useRef, useState } from "react";
import { oddsPhrase, rarity, type Decision, type LifeState, type LuckRecord } from "../engine";

/** Only draws that were at least a little surprising get a ceremony. */
const NOTABLE = 0.5;

/** The luck record behind a chance decision, if chance is what brought it. */
export function luckOf(s: LifeState, d: Decision): LuckRecord | undefined {
  const log = s.luckLog ?? [];
  for (let i = log.length - 1; i >= 0; i--) {
    const l = log[i];
    if (l.year < d.year - 1) break;
    if (l.text === d.title) return l;
  }
  return undefined;
}

/** The notable breaks of one year, rarest first. */
export function breaksIn(s: LifeState, year: number): LuckRecord[] {
  return (s.luckLog ?? []).filter((l) => l.year === year && rarity(l) < NOTABLE).sort((a, b) => rarity(a) - rarity(b));
}

/** "1 in 14" for how unlikely what happened was. */
export function oddsOf(l: LuckRecord): string {
  return oddsPhrase(rarity(l));
}

const PIPS: Record<number, [number, number][]> = {
  1: [[12, 12]],
  2: [[7, 7], [17, 17]],
  3: [[7, 7], [12, 12], [17, 17]],
  4: [[7, 7], [17, 7], [7, 17], [17, 17]],
  5: [[7, 7], [17, 7], [12, 12], [7, 17], [17, 17]],
  6: [[7, 6], [17, 6], [7, 12], [17, 12], [7, 18], [17, 18]],
};

/** A small die. `roll` tumbles it once when it appears. */
export function Die({ good, face = 6, roll = false, size = 24 }: { good: boolean; face?: number; roll?: boolean; size?: number }) {
  return (
    <svg className={`die ${good ? "good" : "bad"} ${roll ? "roll" : ""}`} width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <rect x={1.5} y={1.5} width={21} height={21} rx={5} className="die-body" />
      {PIPS[face].map(([x, y], i) => (
        <circle key={i} cx={x} cy={y} r={2} className="die-pip" />
      ))}
    </svg>
  );
}

/** The band on a decision that chance brought: the die, the odds, and whose side luck was on. */
export function ChanceBand({ l }: { l: LuckRecord }) {
  const face = 1 + (Math.round(rarity(l) * 1000) % 6);
  return (
    <div className={`chance ${l.good ? "good" : "bad"}`}>
      <Die good={l.good} face={face} roll size={30} />
      <span>
        <b>{l.good ? "A lucky break" : "Bad luck"}</b> · chance decided this, about <b className="num">{oddsOf(l)}</b>
      </span>
    </div>
  );
}

/**
 * Watch the luck ledger and, when a notable break lands, flash the screen gold or drain it of colour
 * and say what happened. Quiet at the fastest speed so a fast run doesn't strobe.
 */
export function LuckPulse({ s, version, quiet }: { s: LifeState; version: number; quiet: boolean }) {
  const seen = useRef(s.luckLog?.length ?? 0);
  const [pulse, setPulse] = useState<{ l: LuckRecord; n: number } | null>(null);
  useEffect(() => {
    const log = s.luckLog ?? [];
    if (log.length < seen.current) seen.current = log.length;
    // a break that brought a decision gets its ceremony on the decision card instead
    const fresh = log.slice(seen.current).filter((l) => rarity(l) < NOTABLE && !s.pending.some((d) => d.title === l.text));
    seen.current = log.length;
    if (!fresh.length || quiet) return;
    const l = fresh.sort((a, b) => rarity(a) - rarity(b))[0];
    setPulse((p) => ({ l, n: (p?.n ?? 0) + 1 }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s, version]);
  useEffect(() => {
    if (!pulse) return;
    const t = setTimeout(() => setPulse(null), 3200);
    return () => clearTimeout(t);
  }, [pulse]);
  return (
    <>
      {pulse && <div key={`f${pulse.n}`} className={`luck-flash ${pulse.l.good ? "good" : "bad"}`} aria-hidden="true" />}
      <div className="luck-toast-slot" aria-live="polite">
        {pulse && (
          <div key={`t${pulse.n}`} className={`luck-toast ${pulse.l.good ? "good" : "bad"}`}>
            <Die good={pulse.l.good} face={pulse.l.good ? 6 : 1} roll size={26} />
            <span>
              <b>{pulse.l.good ? "Lucky break" : "Bad luck"}</b>
              <span className="num"> · {oddsOf(pulse.l)}</span>
              <br />
              {pulse.l.text}
            </span>
          </div>
        )}
      </div>
    </>
  );
}

/** Set the page's colours for the stage of life: bright in childhood, faded in old age. */
export function useLifeStage(age: number | null): void {
  const stage = age == null ? null : age < 13 ? "child" : age < 30 ? "young" : age < 60 ? "adult" : "elder";
  useEffect(() => {
    const root = document.documentElement;
    if (stage) root.dataset.stage = stage;
    else delete root.dataset.stage;
    return () => {
      delete root.dataset.stage;
    };
  }, [stage]);
}
