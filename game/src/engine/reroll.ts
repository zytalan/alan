// Same choices, different luck. The turning points hold the luck still and change one choice; this
// holds the choices still and rerolls the luck. Each reroll is the same birth (country, year,
// family, siblings) in the same world history, with a new seed for everything that happens to
// you: who you meet, the offers and layoffs, illness, accidents, when you die. You answer every
// decision the way you did, so where your life lands among the rerolls is how lucky you were.

import { createLife } from "./life";
import { intlToUsd } from "./macro";
import { lifetimeWealth, planOf } from "./forks";
import { runLife, typical, type Chooser } from "./policy";
import { hashString } from "./rng";
import type { LifeState, Setup } from "./types";

/**
 * Your way of answering, for a life whose luck went differently. The nth time a decision comes up
 * you answer it as you did the nth time; past what you faced, the way you answered it most. The
 * same decision can come up in a different year under other luck, so years don't need to match.
 */
export function habits(s: LifeState): Chooser {
  const byEvent = new Map<string, string[]>();
  for (const c of s.choices ?? []) {
    const l = byEvent.get(c.event) ?? [];
    l.push(c.option);
    byEvent.set(c.event, l);
  }
  const usual = new Map<string, string[]>();
  for (const [ev, opts] of byEvent) {
    const n = new Map<string, number>();
    for (const o of opts) n.set(o, (n.get(o) ?? 0) + 1);
    usual.set(ev, [...n.entries()].sort((a, b) => b[1] - a[1]).map(([o]) => o));
  }
  const seen = new Map<string, number>();
  return (t, d) => {
    const k = seen.get(d.event) ?? 0;
    seen.set(d.event, k + 1);
    const open = (id: string | undefined) => id != null && d.options.some((o) => o.id === id && !o.disabled);
    const nth = byEvent.get(d.event)?.[k];
    if (open(nth)) return nth!;
    const most = usual.get(d.event)?.find(open);
    return most ?? typical(t, d);
  };
}

/** The seed of reroll `k`: never the life's own. */
export function rerollSeed(s: LifeState, k: number): number {
  const x = hashString(`${s.seed}|reroll|${k}`) % 2 ** 31;
  return x === s.seed || x === 0 ? x + 1 : x;
}

/** The same birth in the same world, with the luck from `seed`. */
export function rerollSetup(s: LifeState, seed: number): Setup {
  return { ...s.setup, seed, birthSeed: s.setup.birthSeed ?? s.seed, macroSeed: s.macroSeed };
}

/** Live the life again with your choices and the luck from `seed`. */
export function liveWith(s: LifeState, seed: number): LifeState {
  const t = createLife(rerollSetup(s, seed));
  t.flags.isTwin = true;
  if (s.setup.mode === "timetravel") {
    const age = s.setup.startAge ?? 18;
    t.flags.immortalUntil = age;
    runLife(t, typical, (x) => x.age >= age);
  }
  return runLife(t, habits(s), undefined, 130, planOf(s));
}

export interface RerollOutcome {
  wealth: number; // average adult wealth, today's US dollars
  died: number; // age at death
}

function outcome(s: LifeState, life: LifeState): RerollOutcome {
  return { wealth: intlToUsd(s.macroSeed, lifetimeWealth(life)), died: life.death?.age ?? life.age };
}

export interface Rerolls {
  mine: RerollOutcome; // your choices with your own luck, replayed the same way as the rerolls
  lives: RerollOutcome[];
}

/** Share of `xs` below `x`, ties counting half: 0.92 means you did better than 92% of them. */
export function percentile(xs: number[], x: number): number {
  if (!xs.length) return 0.5;
  let below = 0;
  for (const v of xs) below += v < x ? 1 : v === x ? 0.5 : 0;
  return below / xs.length;
}

/** The value a share `q` of the way up `xs`. */
export function quantile(xs: number[], q: number): number {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.max(0, Math.round(q * (a.length - 1))))];
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * Your life again `n` times with the same choices and new luck. `onBatch` sees the results so far
 * every `batch` lives, so a screen can fill in as they come; `cancelled` stops early. It yields to
 * the page every few dozen milliseconds so the screen stays responsive.
 */
export async function rerolls(
  s: LifeState,
  n = 1000,
  onBatch?: (r: Rerolls, done: number) => void,
  cancelled?: () => boolean,
  batch = 25,
): Promise<Rerolls> {
  const out: Rerolls = { mine: outcome(s, liveWith(s, s.seed)), lives: [] };
  let since = Date.now();
  for (let k = 0; k < n; k++) {
    if (cancelled?.()) break;
    try {
      out.lives.push(outcome(s, liveWith(s, rerollSeed(s, k))));
    } catch (e) {
      // one life the engine can't finish shouldn't cost the other 999
      console.warn(`reroll ${k} of seed ${s.seed} failed`, e);
    }
    if ((k + 1) % batch === 0 || k === n - 1) onBatch?.(out, k + 1);
    if (Date.now() - since > 30) {
      await tick();
      since = Date.now();
    }
  }
  return out;
}
