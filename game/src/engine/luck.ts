// The luck ledger: the draws that mattered, with how likely they were. It records only. No odds
// change here: this is the hook a later luck design (visible luck, streaks, earning it) builds on.

import type { LifeState, LuckDomain, LuckRecord } from "./types";

/** Chance events that are luck rather than a choice, and whether they're a good break or a bad one. */
export const LUCKY_EVENTS: Record<string, { domain: LuckDomain; good: boolean }> = {
  layoff: { domain: "career", good: false },
  industry_trouble: { domain: "career", good: false },
  dying_trade: { domain: "career", good: false },
  strike: { domain: "career", good: false },
  credit_thief: { domain: "career", good: false },
  biz_crisis: { domain: "career", good: false },
  promotion: { domain: "career", good: true },
  job_offer: { domain: "career", good: true },
  bidding_war: { domain: "career", good: true },
  startup_offer: { domain: "career", good: true },
  illness: { domain: "health", good: false },
  burnout: { domain: "health", good: false },
  accident: { domain: "health", good: false },
  romance: { domain: "people", good: true },
  disaster: { domain: "world", good: false },
  war: { domain: "world", good: false },
  lockdown: { domain: "world", good: false },
  debt_crisis: { domain: "world", good: false },
  inflation_spike: { domain: "world", good: false },
  bank_run: { domain: "money", good: false },
  scam_call: { domain: "money", good: false },
  romance_scam: { domain: "money", good: false },
  windfall: { domain: "money", good: true },
  house_boom: { domain: "money", good: true },
};

/** Note a draw in the ledger. Returns `hit` so it can wrap a test: `if (luck(s, "school", p, r.chance(p), ...))`. */
export function luck(s: LifeState, domain: LuckDomain, p: number, hit: boolean, good: boolean, text: string): boolean {
  if (s.flags.isTwin) return hit;
  (s.luckLog ??= []).push({ year: s.year, age: s.age, domain, p: Math.min(1, Math.max(0, p)), hit, good, text });
  return hit;
}

/** How unlikely what happened was: 0.05 for a 1-in-20 event that happened, 0.3 for a 70% chance that didn't. */
export function rarity(l: LuckRecord): number {
  return l.hit ? l.p : 1 - l.p;
}

/** The rarest breaks of a life, good and bad. */
export function breaks(s: LifeState, n = 3): { good: LuckRecord[]; bad: LuckRecord[] } {
  const all = (s.luckLog ?? []).filter((l) => rarity(l) < 0.5);
  const by = (good: boolean) => all.filter((l) => l.good === good).sort((a, b) => rarity(a) - rarity(b)).slice(0, n);
  return { good: by(true), bad: by(false) };
}

/** "1 in 20" for a 5% chance, "30%" for anything likelier than one in four. */
export function oddsPhrase(p: number): string {
  if (p >= 0.25) return `${Math.round(p * 100)}%`;
  return `1 in ${Math.max(2, Math.round(1 / Math.max(p, 1e-6))).toLocaleString("en-US")}`;
}
