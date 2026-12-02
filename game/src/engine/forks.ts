// Fork replay and turning points. A life is replayed with the decisions you made, then again with
// one big fork taken the other way. The named random streams keep the luck the same, so whatever
// differs comes from that one choice and what it led to.

import { intlToUsd } from "./macro";
import { replay, typical, type Chooser } from "./policy";
import { FIELD_NAMES } from "./content/occupations";
import type { ChoiceRecord, LifeState } from "./types";
import { countryIn } from "./world";

const FLOOR = 1500; // intl $ added before taking ratios so near-zero outcomes don't explode

/** Average real net worth from 25 on — robust to a one-year spike, rewards wealth you kept. */
export function lifetimeWealth(s: LifeState): number {
  const adult = s.history.filter((h) => h.age >= 25);
  return adult.length ? adult.reduce((a, h) => a + h.realNW, 0) / adult.length : 0;
}

/**
 * A chooser that makes the choices `s` made, decision by decision. At choice `flip` it takes
 * `instead`. Anything the life never faced, or an option that isn't open any more, gets the
 * default choice.
 */
export function echo(s: LifeState, flip?: number, instead?: string): { chooser: Chooser; flipped: () => boolean } {
  const made = new Map<string, number>();
  (s.choices ?? []).forEach((c, i) => made.set(`${c.event}@${c.year}#${c.k}`, i));
  const seen = new Map<string, number>();
  let flipped = false;
  const chooser: Chooser = (t, d) => {
    const base = `${d.event}@${d.year}`;
    const k = seen.get(base) ?? 0;
    seen.set(base, k + 1);
    const i = made.get(`${base}#${k}`);
    if (i == null) return typical(t, d);
    const want = i === flip && instead ? instead : s.choices![i].option;
    const ok = d.options.some((o) => o.id === want && !o.disabled);
    if (ok && i === flip) flipped = true;
    return ok ? want : typical(t, d);
  };
  return { chooser, flipped: () => flipped };
}

/** Each year, live the way `s` set it: the same lifestyle and savings mix. */
export function planOf(s: LifeState): (t: LifeState) => void {
  const byYear = new Map((s.plan ?? []).map((p) => [p.year, p]));
  return (t) => {
    const p = byYear.get(t.year);
    if (!p) return;
    if (p.lifestyle) t.lifestyle = p.lifestyle;
    if (p.allocation) t.allocation = { ...p.allocation };
  };
}

/** The life replayed with its own choices, or with choice `flip` taken as `instead`. */
export function replayChoices(s: LifeState, flip?: number, instead?: string): { life: LifeState; flipped: boolean } {
  const e = echo(s, flip, instead);
  const life = replay(s, e.chooser, undefined, 0, planOf(s));
  return { life, flipped: e.flipped() };
}

export interface TurningPoint {
  n: number; // index into s.choices
  age: number;
  year: number;
  title: string;
  chose: string;
  instead: string;
  mine: number; // average adult wealth, replaying your own choices (today's US dollars)
  theirs: number; // ...and with this one changed
  ratio: number; // theirs / mine, floored
  diffs: string[]; // what else would have been different, in a few words each
}

function mainWork(s: LifeState): string | null {
  const n = new Map<string, number>();
  for (const h of s.history) if (h.doing?.kind === "work" && h.doing.label) n.set(h.doing.label, (n.get(h.doing.label) ?? 0) + 1);
  let best: string | null = null;
  let most = 0;
  for (const [k, v] of n) if (v > most) [best, most] = [k, v];
  return best;
}

function eduPhrase(s: LifeState): string {
  const f = s.field && s.field !== "general" ? ` in ${(FIELD_NAMES[s.field] ?? s.field).toLowerCase()}` : "";
  switch (s.edu) {
    case "doctorate":
      return `a doctorate${f}`;
    case "master":
      return `a master's${f}`;
    case "bachelor":
      return `a degree${f}`;
    case "vocational":
      return "a vocational diploma";
    default:
      return "no degree";
  }
}

/** What would have been different, beyond money: who you married, where you lived, your work, children, when you died. */
export function lifeDiffs(mine: LifeState, other: LifeState): string[] {
  const out: string[] = [];
  const a = mine.marriages ?? [];
  const b = other.marriages ?? [];
  // the first marriage that would have gone differently; the same name can be someone else, so names alone don't say it
  const i = a.findIndex((x, k) => x !== b[k]);
  const at = i >= 0 ? i : b.length > a.length ? a.length : -1;
  if (at >= 0) {
    if (b[at] == null) out.push(at === 0 ? "never married" : "not married again");
    else if (a[at] == null) out.push(at === 0 ? `married ${b[at]}` : `married again, to ${b[at]}`);
    else out.push(`married ${b[at]}, not ${a[at]}`);
  }
  if (mine.edu !== other.edu || mine.field !== other.field) out.push(`finished with ${eduPhrase(other)}`);
  const wa = mainWork(mine);
  const wb = mainWork(other);
  if (wb && wa !== wb) out.push(`worked mostly as ${wb.replace(/^[A-Z](?=[a-z])/, (c) => c.toLowerCase())}`);
  if (mine.country !== other.country) out.push(other.country === other.birthCountry ? `stayed in ${countryIn(other.country)}` : `ended up in ${countryIn(other.country)}`);
  if (mine.kids.length !== other.kids.length) {
    const k = other.kids.length;
    out.push(k === 0 ? "had no children" : `had ${k} ${k === 1 ? "child" : "children"}`);
  }
  const da = mine.death?.age ?? mine.age;
  const db = other.death?.age ?? other.age;
  if (Math.abs(da - db) >= 2) out.push(`died at ${db}`);
  return out;
}

const MAX_FORKS = 16;
const MAX_ALTS = 3;

/** The forks worth replaying: the big ones you faced with something else open, latest first if there are many. */
export function forksToTry(s: LifeState): { n: number; c: ChoiceRecord }[] {
  const all = (s.choices ?? []).map((c, n) => ({ n, c })).filter(({ c }) => c.fork && c.alts.length);
  return all.slice(-MAX_FORKS);
}

/** How many replays turningPoints() will run, for a progress bar. */
export function turningPointRuns(s: LifeState): number {
  return 1 + forksToTry(s).reduce((a, f) => a + Math.min(MAX_ALTS, f.c.alts.length), 0);
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));

/**
 * The forks that mattered most: each big choice replayed the other way, ranked by how much it
 * moved your wealth and how much else it changed.
 */
export async function turningPoints(s: LifeState, onRun?: () => void, n = 5): Promise<TurningPoint[]> {
  const base = replayChoices(s).life;
  onRun?.();
  const mine = lifetimeWealth(base);
  const usd = (x: number) => intlToUsd(s.macroSeed, x);
  const out: (TurningPoint & { score: number })[] = [];
  let runs = 0;
  for (const { n: i, c } of forksToTry(s)) {
    let best: (TurningPoint & { score: number }) | null = null;
    for (const alt of c.alts.slice(0, MAX_ALTS)) {
      const r = replayChoices(s, i, alt.id);
      onRun?.();
      if (++runs % 4 === 0) await tick();
      if (!r.flipped) continue;
      const theirs = lifetimeWealth(r.life);
      const ratio = (Math.max(0, theirs) + FLOOR) / (Math.max(0, mine) + FLOOR);
      const diffs = lifeDiffs(base, r.life);
      const score = Math.abs(Math.log(ratio)) + 0.15 * diffs.length;
      if (!best || score > best.score) {
        best = { n: i, age: c.age, year: c.year, title: c.title, chose: c.label, instead: alt.label, mine: usd(mine), theirs: usd(theirs), ratio, diffs: diffs.slice(0, 3), score };
      }
    }
    if (best && (Math.abs(Math.log(best.ratio)) > 0.05 || best.diffs.length)) out.push(best);
  }
  return out
    .sort((a, b) => b.score - a.score)
    .slice(0, n)
    .sort((a, b) => a.n - b.n)
    .map(({ score: _score, ...tp }) => tp);
}
