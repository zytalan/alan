// Who you marry. The people you meet depend on where your earlier choices put you (a
// university, a workplace, a new country, your parents' street), and each of them is someone:
// how they handle money, how far they want to go, whether they want children, what their family
// is like. You see some of it when you meet, more the longer you date, and the rest only after
// the wedding. That last part is luck.

import { clamp, dev, eduAtLeast } from "./ops";
import type { Rng } from "./rng";
import type { Edu, Field, LifeState, MetAt, Partner, PartnerTraits, Suitor } from "./types";
import { EDU_ORDER } from "./types";
import { nearest } from "./world";

/** Income by education, as a multiple of the typical wage. */
export const EDU_PAY: Record<Edu, number> = { none: 0.4, primary: 0.6, secondary: 0.85, vocational: 1, bachelor: 1.4, master: 1.7, doctorate: 2 };

const FIELD_PAY: Partial<Record<Field, number>> = { medicine: 1.35, law: 1.2, cs: 1.2, stem: 1.1, business: 1.05, education: 0.85, arts: 0.8 };

/** Where you're likely to meet someone this year, given how you're living. */
export function meetingPlace(s: LifeState, r: Rng): MetAt {
  const w: [MetAt, number][] = [
    ["college", s.school && (s.school.kind === "bachelor" || s.school.kind === "master" || s.school.kind === "doctorate") ? 4 : 0],
    ["work", s.job ? 3 : 0],
    ["abroad", s.country !== s.birthCountry || s.flags.abroad || s.flags.travelled ? 2 : 0],
    ["home", s.livingWithParents || s.age < 22 ? 2 : 0.6],
    ["friends", 1 + s.stats.network / 40],
    ["app", s.year >= 2008 ? 1.2 : 0],
  ];
  const total = w.reduce((a, [, x]) => a + x, 0);
  let x = r.next() * total;
  for (const [k, v] of w) if ((x -= v) < 0) return k;
  return "friends";
}

function shiftEdu(edu: Edu, by: number): Edu {
  return EDU_ORDER[clamp(EDU_ORDER.indexOf(edu) + by, 0, EDU_ORDER.length - 1)];
}

/** Draw someone you might meet. Where you meet shapes who they are. */
export function drawSuitor(s: LifeState, name: string, r: Rng, met = meetingPlace(s, r)): Suitor {
  // education: classmates study too; colleagues are near you; everyone else is a step either way of you
  let edu: Edu;
  const tier = Number(s.flags.uniTier ?? 1); // 0 open, 1 ordinary, 2 selective
  if (met === "college") edu = r.chance(0.3 + 0.2 * tier) ? shiftEdu("bachelor", r.int(0, 1)) : "bachelor";
  else if (met === "work") edu = shiftEdu(s.edu, r.int(-1, 1));
  else edu = shiftEdu(s.edu, r.int(-1, 1) + (met === "app" ? r.int(-1, 1) : 0));
  if (met !== "college" && s.edu === "none" && eduAtLeast(edu, "bachelor")) edu = "secondary";

  // their parents: a selective university is full of the well off; home is your own street
  const famPct = clamp(
    met === "college" ? s.familyPct * 0.5 + 0.35 + 0.12 * tier + r.normal(0, 0.2)
    : met === "home" ? s.familyPct + r.normal(0, 0.12)
    : met === "abroad" ? r.next()
    : s.familyPct * 0.6 + 0.2 + r.normal(0, 0.25),
    0,
    1,
  );
  const family: PartnerTraits["family"] = famPct > 0.8 ? "wealthy" : famPct < 0.25 ? "struggling" : "modest";

  const ambition = clamp(r.normal(met === "college" ? 0.15 : met === "work" ? 0.1 : 0, 0.45), -1, 1);
  const warmth = clamp(r.normal(met === "friends" ? 0.1 : met === "app" ? -0.05 : 0, 0.5), -1, 1);
  const m = r.next();
  const money: PartnerTraits["money"] = m < 0.3 ? "saver" : m < 0.72 ? "steady" : "spender";
  const tfr = nearest(s.country, "tfr", s.year) ?? 2.5;
  const k = r.next();
  const noKids = clamp(0.06 + (dev(s) >= 0.75 ? 0.08 : 0) - (tfr - 2) * 0.03, 0.03, 0.2);
  const kids: PartnerTraits["kids"] = k < noKids ? "no" : k < noKids + 0.2 ? "open" : "yes";
  const debt = r.chance(money === "spender" ? 0.25 : 0.08) ? r.range(0.4, 2.5) : 0;
  const frail = r.chance(0.08);
  const traits: PartnerTraits = { money, ambition, warmth, kids, family, debt, frail };

  // pay follows schooling, then drive; colleagues earn close to what you do
  let mult = EDU_PAY[edu] * Math.exp(r.normal(0, 0.3) + 0.25 * ambition);
  if (met === "work" && s.job) mult = Math.sqrt(mult * s.job.mult);
  // classmates mostly study what you study, and earn like it
  if (met === "college" && s.field) mult *= FIELD_PAY[s.field] ?? 1;

  // what you notice at first: what they do, and one or two things about them
  const first: (keyof PartnerTraits)[] = r.shuffle(["money", "ambition", "kids", "family"] as (keyof PartnerTraits)[]).slice(0, met === "home" ? 2 : 1);
  if (met === "home" && !first.includes("family")) first[1] = "family"; // everyone knows everyone's family back home
  return { name, met, edu, mult, traits, known: first };
}

/** Learn more while dating: a slow courtship learns most, including what they owe. */
export function learnMore(su: Suitor, years: number, slow: boolean, r: Rng): (keyof PartnerTraits)[] {
  const unknown = (["money", "ambition", "kids", "family", "warmth", "debt"] as (keyof PartnerTraits)[]).filter((k) => !su.known.includes(k));
  const n = Math.min(unknown.length, 1 + years + (slow ? 1 : 0));
  // debt is what people hide: a quick courtship rarely finds it
  const order: (keyof PartnerTraits)[] = r.shuffle(unknown.filter((k) => k !== "debt"));
  if (unknown.includes("debt") && (slow || r.chance(0.25))) order.push("debt" as keyof PartnerTraits);
  const got = order.slice(0, n);
  su.known = [...su.known, ...got];
  return got;
}

const MET_TEXT: Record<MetAt, string[]> = {
  college: ["in a seminar", "at a college party", "in the library"],
  work: ["at work", "on a project at work", "at the office party"],
  friends: ["through friends", "at a friend's wedding"],
  home: ["back home — your families know each other", "at a neighbour's party"],
  abroad: ["far from home", "in a language class abroad"],
  app: ["on a dating app"],
};

export function metText(met: MetAt, r: Rng): string {
  return r.pick(MET_TEXT[met]);
}

const EDU_TEXT: Partial<Record<Edu, string>> = {
  none: "never went to school",
  primary: "left school early",
  secondary: "finished secondary school",
  vocational: "has a trade",
  bachelor: "has a degree",
  master: "has a master's",
  doctorate: "has a doctorate",
};

/** What you'd say about them, as a verb phrase: "is careful with money", "wants children". */
export function traitText(t: PartnerTraits, k: keyof PartnerTraits): string {
  switch (k) {
    case "money":
      return t.money === "saver" ? "is careful with money" : t.money === "spender" ? "loves spending" : "is sensible about money";
    case "ambition":
      return t.ambition > 0.35 ? "is very ambitious" : t.ambition < -0.35 ? "is happy to coast at work" : "is steady at work";
    case "kids":
      return t.kids === "yes" ? "wants children" : t.kids === "no" ? "doesn't want children" : "is open to children";
    case "family":
      return t.family === "wealthy" ? "comes from a well-off family" : t.family === "struggling" ? "comes from a family that struggles" : "comes from an ordinary family";
    case "warmth":
      return t.warmth > 0.35 ? "makes you laugh every day" : t.warmth < -0.35 ? "fights with you more than you'd like" : "is easy to be with";
    case "debt":
      return t.debt > 0 ? "owes money" : "owes nothing";
    default:
      return "";
  }
}

/** "a, b and c" */
export function andList(xs: string[]): string {
  if (xs.length <= 1) return xs[0] ?? "";
  return `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`;
}

/** "Sarah has a degree, is careful with money and wants children." */
export function describe(su: Pick<Suitor, "name" | "edu" | "traits" | "known">): string {
  const bits = [EDU_TEXT[su.edu] ?? "", ...su.known.map((k) => traitText(su.traits, k))].filter(Boolean);
  return bits.length ? `${su.name} ${andList(bits)}.` : "";
}

export function toPartner(s: LifeState, su: Suitor, working: boolean): Partner {
  return { name: su.name, edu: su.edu, mult: su.mult, working, since: s.year, met: su.met, traits: su.traits, known: su.known };
}

// ------------------------------------------------------------------ what a partner does to a life

/** Household wants scale with how your partner spends. */
export function spendFactor(s: LifeState): number {
  const m = s.partner?.traits?.money;
  return m === "saver" ? 0.8 : m === "spender" ? 1.3 : 1;
}

/** Yearly pay growth for a working partner under 50. */
export function partnerGrowth(p: Partner): number {
  return 1.005 + 0.012 * (p.traits?.ambition ?? 0);
}

/** How likely a marriage is to break, relative to an average one. */
export function divorceFactor(s: LifeState): number {
  const t = s.partner?.traits;
  if (!t) return 1;
  let f = clamp(1 - 0.6 * t.warmth, 0.4, 1.6);
  if (s.flags.kidsClash) f *= 1.6; // one of you wanted children and the other didn't
  return f;
}

/** Happiness from being together: anywhere from a little to a lot. */
export function togetherHappiness(s: LifeState): number {
  if (!s.partner) return 0;
  return 5 + 4 * (s.partner.traits?.warmth ?? 0);
}

/** How the baby question goes with this partner. */
export function babyFactor(s: LifeState): number {
  const k = s.partner?.traits?.kids;
  return k === "yes" ? 1.25 : k === "no" ? 0.35 : 1;
}

/** A frail partner is more likely to die early. */
export function partnerMortality(p: Partner): number {
  return p.traits?.frail ? 2.5 : 1;
}

/** What you know about the person you're with, for the summary: two years of marriage tells you most of it. */
export function partnerLine(s: LifeState): string {
  const p = s.partner;
  if (p?.traits) {
    const known = new Set(p.known ?? []);
    if (s.year - p.since >= 2) for (const k of ["money", "ambition", "kids", "family", "warmth"] as const) known.add(k);
    return describe({ name: p.name, edu: p.edu, traits: p.traits, known: [...known].filter((k) => k !== "debt") });
  }
  return s.dating && s.suitor ? describe(s.suitor) : "";
}
