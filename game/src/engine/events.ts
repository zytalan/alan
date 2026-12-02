// The event deck. Each event decides how likely it is this year, builds the
// decision the player sees, and applies the chosen option. Events never hold
// functions in state: a decision stores its event id and payload, and the
// option is applied by looking the event up again.

import { BIZ, BUSINESSES } from "./content/business";
import { FIELD_NAMES, MAJORS, majorOpen, OCC, titleAt, TRADE_COURSE, TRADE_NAMES, TRADES, tradeOpen } from "./content/occupations";
import { givenName, nameGroupFor } from "./content/names";
import { aTitle, lc, pct, signedPct } from "./format";
import { PONZI_WAVES } from "./history";
import { AREA_OF, AREAS, industryGrowth, INDUSTRY_NAMES, recentGrowth, type Area, type Industry } from "./labour";
import { econ, type YearEcon } from "./macro";
import { rentShare, standsEmpty } from "./invest";
import { referenceHealth } from "./mortality";
import { andList, babyFactor, describe, divorceFactor, drawSuitor, learnMore, metText, toPartner, traitText } from "./partner";
import { liquidateDesk, shrinkDesk } from "./desk";
import {
  addDue, adult, annuity, areaChoices, areaGrowth, buyProperty, buyStock, bump, canStartBusiness, careAid, careCost, clamp, commit, commitments, consumerRate, dev, ec,
  eduAtLeast, employerFor, endBusiness, endCommitment, followUp, jobIndustry, searchOffers, startingPay, type AreaChoice,
  fmt, homePrice, invest, liquid, log, loseJob, makeOffers, makeStock, mortgageQuote, mortgageRate, netWorth, pay, payCeiling, payMultiple, raiseCash,
  rebalance, retirementAge, salary, sellProperty, startBusiness, stockValue, takeJob, W, type Offer,
} from "./ops";
import { luck } from "./luck";
import { stream, type Rng } from "./rng";
import { admissionChance, schoolYears, startSchool, tuitionPerYear, universityClosed } from "./school";
import {
  ASSET_KEYS, type Allocation, type AssetKey, type BizType, type Decision, type DecisionOption, type Field,
  type LifeState, type Stock, type Suitor, type Trade,
} from "./types";
import { country, countryIn, countryIsos, devLevel, nearest } from "./world";

export interface EventCtx {
  e: YearEcon;
  prev: YearEcon;
  w: number;
  r: Rng;
}

interface Built {
  title: string;
  body: string;
  options: DecisionOption[];
  payload?: Record<string, unknown>;
}

export interface EventDef {
  id: string;
  tag: Decision["tag"];
  forced?: boolean; // not limited by the per-year cap
  once?: boolean;
  cooldown?: number;
  repeats?: number; // the chance shrinks by this factor each time it has come up before
  core?: boolean; // drives a career, a family or health: never crowded out by the yearly limit
  followUp?: boolean; // only comes back after an earlier choice, in place of a chance event that year
  chance?(s: LifeState, c: EventCtx): number;
  build(s: LifeState, c: EventCtx, payload: Record<string, unknown>): Built | null;
  resolve(s: LifeState, c: EventCtx, payload: Record<string, unknown>, option: string): void;
}

const o = (id: string, label: string, hint?: string, disabled?: string | false): DecisionOption => ({
  id,
  label,
  hint,
  disabled: disabled || undefined,
});

export function ctxFor(s: LifeState, key: string): EventCtx {
  const e = ec(s);
  return { e, prev: ec(s, s.year - 1), w: e.wage, r: stream(s.seed, key, s.year, s.pending.length, s.log.length) };
}

export function enqueue(s: LifeState, id: string, payload: Record<string, unknown> = {}): void {
  const def = EVENT_MAP[id];
  const c = ctxFor(s, `build-${id}`);
  const b = def.build(s, c, payload);
  if (!b) return;
  const seq = Number(s.flags.dseq ?? 0) + 1;
  s.flags.dseq = seq;
  s.pending.push({ id: `d${seq}`, event: id, year: s.year, tag: def.tag, title: b.title, body: b.body, options: b.options, payload: b.payload ?? payload });
}

/** A living parent old enough to need care, with nothing arranged yet. */
function frailParent(s: LifeState): 0 | 1 | null {
  const need = ([0, 1] as const).filter((i) => s.parents.alive[i] && !s.flags[`care${i}`] && s.age + s.parents.ageAtBirth[i] >= 75);
  return need.length ? need.reduce((a, b) => (s.parents.ageAtBirth[a] >= s.parents.ageAtBirth[b] ? a : b)) : null;
}

/** A child between 25 and 35 who hasn't asked for help with a home yet. */
function grownKidBuying(s: LifeState) {
  return s.kids.find((k) => s.year - k.born >= 25 && s.year - k.born <= 35 && s.flags[`deposit:${k.name}`] == null) ?? null;
}

/** Holdings changed by a one-off trade: make the target mix follow what the player now holds. */
export function syncAllocation(s: LifeState): void {
  const total = ASSET_KEYS.reduce((a, k) => a + s.holdings[k], 0);
  if (total <= 0) return;
  for (const k of ASSET_KEYS) s.allocation[k] = s.holdings[k] / total;
}

function move(s: LifeState, from: AssetKey[], to: AssetKey, share: number): number {
  let moved = 0;
  for (const k of from) {
    const amt = s.holdings[k] * share;
    s.holdings[k] -= amt;
    moved += amt;
  }
  if (to === "cash" && !s.access.bank) s.cashHome += moved;
  else s.holdings[to] += moved * (to === "gold" ? 0.98 : to === "crypto" ? 0.99 : 1);
  syncAllocation(s);
  return moved;
}

function setAllocation(s: LifeState, a: Partial<Allocation>): void {
  for (const k of ASSET_KEYS) s.allocation[k] = a[k] ?? 0;
}

function equityShare(s: LifeState): number {
  const l = liquid(s);
  if (l <= 0) return 0;
  return (s.holdings.localEq + s.holdings.globalEq + stockValue(s, true)) / l;
}

function partnerOf(s: LifeState) {
  return s.sex === "M" ? "F" : "M";
}

/** Your own family's name tradition, or the local one once you live abroad. */
function familyNames(s: LifeState, ...keys: (string | number)[]): string {
  const own = typeof s.flags.nameGroup === "string" ? s.flags.nameGroup : nameGroupFor(s.birthCountry, country(s.birthCountry).r, s.seed);
  return s.country === s.birthCountry ? own : nameGroupFor(s.country, country(s.country).r, s.seed, ...keys);
}

/** Most people marry within their own community; some don't. */
function partnerNames(s: LifeState): string {
  if (s.country === s.birthCountry && stream(s.seed, "partner-names", s.year).chance(0.75)) return familyNames(s);
  return nameGroupFor(s.country, country(s.country).r, s.seed, "partner", s.year);
}

function moneyYears(s: LifeState, amount: number): string {
  const yrs = amount / W(s);
  return yrs >= 1 ? `${yrs.toFixed(yrs < 10 ? 1 : 0)} years of a typical wage here` : `${Math.round(yrs * 12)} months of a typical wage here`;
}

function upperFirst(text: string): string {
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}


function offerLine(of: Offer): string {
  return `${of.title} at ${of.employer}`;
}

/** What an area holds for you: whether it's yours, the work you'd most likely get, its pay and how its hiring went last year. */
function areaHint(s: LifeState, a: AreaChoice, w: number): string {
  const tag = a.mine === "work" ? (s.job ? "Where you work now" : "Where you worked") : a.mine === "study" ? (eduAtLeast(s.edu, "bachelor") ? "What you studied" : "What you trained for") : "";
  const jobs = a.jobs.slice(0, 3).map(lc).join(", ") + (a.jobs.length > 3 ? ` and ${a.jobs.length - 3} more` : "");
  const [lo, hi] = a.pay;
  const pay = hi <= lo * 1.08 ? fmt(s, lo * w) : `${fmt(s, lo * w)}–${fmt(s, hi * w)}`;
  return [tag, jobs, `${s.workYears > 0 ? "pays" : "starts at"} about ${pay}`, `jobs ${signedPct(a.hiring)} last year`].filter(Boolean).join(" · ");
}

/** Every job search starts with where to look; with only one place open, it goes straight to the openings there. */
export function lookForWork(s: LifeState, payload: Record<string, unknown> = {}): void {
  const open = areaChoices(s, (payload.shut as Area[] | undefined) ?? []).filter((a) => !a.closed);
  if (open.length <= 1) enqueue(s, "first_job", { ...payload, area: open[0]?.id ?? null });
  else enqueue(s, "job_area", payload);
}

/** Back to school: a graduate to a higher degree, anyone else to the choice school leavers get. */
export function backToSchool(s: LifeState): void {
  enqueue(s, s.edu === "bachelor" || s.edu === "master" ? "grad_next" : "after_school");
}

// ------------------------------------------------------------------ leaving school

/** Kinds of university: harder to get into, dearer, and full of different people. */
export const UNI_TIERS = [
  { id: "selective", tier: 2, label: "A selective university", hint: "better first jobs, richer classmates, alumni who open doors" },
  { id: "ordinary", tier: 1, label: "A public university nearby", hint: "the usual route" },
  { id: "open", tier: 0, label: "An open or distance university", hint: "cheap and easy to get into, but fewer doors open" },
] as const;

// where young men (and in Israel everyone) are called up; elsewhere the forces take volunteers
const CONSCRIPTION: Record<string, "men" | "all"> = { KOR: "men", SGP: "men", ISR: "all", TUR: "men", RUS: "men", EGY: "men", VNM: "men", IRN: "men", CHE: "men", GRC: "men", AUT: "men", FIN: "men", NOR: "all", ERI: "all", UKR: "men", COL: "men", THA: "men" };

function serviceRule(s: LifeState): "conscript" | "volunteer" | null {
  const rule = CONSCRIPTION[s.country];
  if (rule === "all" || (rule === "men" && s.sex === "M")) return "conscript";
  return s.age <= 25 ? "volunteer" : null;
}

/** Work in the family's own business or farm, if they have one. */
function familyWork(s: LifeState): { occ: string; title: string; pay: number; label: string; hint: string } | null {
  if (!(s.parents.alive[0] || s.parents.alive[1])) return null;
  const agr = (nearest(s.country, "agr", s.birthYear) ?? 30) / 100;
  if (s.parents.incomeMult >= 5) return { occ: "manager", title: "Manager in the family firm", pay: 0.9, label: "Join the family business", hint: "A job waiting for you, and one day the business" };
  if (s.parents.incomeMult < 0.9 && agr > 0.4) return { occ: "farmer", title: "Farmer", pay: 1, label: "Work on the family farm", hint: "Work you know; the land may be yours one day" };
  return null;
}

function frailOrPoorHome(s: LifeState): boolean {
  const old = ([0, 1] as const).some((i) => s.parents.alive[i] && s.age + s.parents.ageAtBirth[i] >= 60);
  return (s.parents.alive[0] || s.parents.alive[1]) && (old || s.familyPct < 0.3);
}

const MIGRATION: Record<string, string[]> = {
  SAS: ["USA", "GBR", "ARE", "SAU", "CAN", "AUS"],
  EAS: ["USA", "CAN", "AUS", "JPN", "KOR", "SGP"],
  LCN: ["USA", "ESP", "CAN", "ITA"],
  SSF: ["GBR", "USA", "FRA", "ZAF", "CAN"],
  MEA: ["DEU", "FRA", "SAU", "ARE", "CAN"],
  ECS: ["DEU", "GBR", "USA", "CAN"],
  NAC: ["GBR", "AUS"],
};

export function destinations(s: LifeState): string[] {
  const region = country(s.country).r;
  const all = new Set(countryIsos());
  return (MIGRATION[region] ?? ["USA", "GBR", "DEU"]).filter((d) => all.has(d) && d !== s.country && devLevel(d, s.year) > dev(s) + 0.1);
}

/** Move to another country: everything converts at the going exchange rate. */
export function moveCountry(s: LifeState, dest: string, lossShare = 0): void {
  liquidateDesk(s, "Sold everything before moving abroad");
  const fromFx = ec(s).fx;
  const toFx = econ(dest, s.macroSeed, s.year, s.marketVariant).fx;
  const conv = toFx / fromFx;
  for (const p of [...s.properties]) {
    if (lossShare >= 0.99) s.properties = s.properties.filter((x) => x !== p);
    else sellProperty(s, p.id, 0.1 + lossShare * 0.5);
  }
  if (s.business) {
    const v = s.business.valuation * (0.4 - lossShare * 0.4);
    endBusiness(s, "sold", Math.max(0, v));
  }
  const keep = 1 - lossShare;
  for (const b of s.bondLots ?? []) s.holdings.cash += b.value * 0.99;
  s.bondLots = [];
  for (const k of ["cash", "bonds", "corp", "linkers", "localEq", "reit"] as AssetKey[]) s.holdings[k] *= conv * keep;
  for (const k of ["usd", "ust", "globalEq", "gold", "crypto"] as AssetKey[]) s.holdings[k] *= conv; // dollar assets travel
  s.cashHome *= conv * keep;
  s.consumerDebt *= conv;
  s.studentDebt *= conv;
  for (const st of s.stocks) {
    st.value *= conv * keep;
    st.cost *= conv;
  }
  for (const k of ["localEq", "corp", "linkers", "reit"] as AssetKey[]) {
    s.holdings.cash += s.holdings[k];
    s.holdings[k] = 0;
  }
  s.country = dest;
  s.flags.hpl = undefined as unknown as number;
  delete s.flags.hpl;
  s.access = { bank: devLevel(dest, s.year) > 0.6, localEq: false, globalEq: false, globalFriction: 0, crypto: false, mortgage: false };
  if (s.access.bank && s.cashHome > 0) {
    s.holdings.cash += s.cashHome;
    s.cashHome = 0;
  }
  s.livingWithParents = false;
  s.counters.moves++;
  s.flags.immigrantSince = s.year;
  if (s.partner) s.partner.mult *= 0.6;
  bump(s, "network", -20);
  bump(s, "happiness", -8);
  syncAllocation(s);
}

// work where people get hurt more often
const RISKY_WORK = new Set(["construction", "agriculture", "energy", "manufacturing", "transport"]);

/** Each year's chance of an accident, by kind: the road (more on a motorbike, less on the bus, more where roads are worse), work and falls. */
export function accidentWeights(s: LifeState): { road: number; work: number; fall: number } {
  if (s.age < 16) return { road: 0, work: 0, fall: 0 };
  const v = String(s.flags.vehicle ?? "");
  const ride = v === "bike" ? 3 : v === "new" || v === "used" ? 1.4 : v === "transit" ? 0.6 : 1;
  const young = s.age <= 25 ? 1.5 : 1;
  const road = 0.004 * ride * young * (1 + (1 - Math.min(1, dev(s))));
  const ind = s.job ? OCC[s.job.occ]?.industry : undefined;
  const work = s.job && ind && RISKY_WORK.has(ind) ? 0.005 : 0;
  const fall = s.age >= 65 ? 0.002 + (s.age - 65) * 0.0006 : 0.001;
  return { road, work, fall };
}

// what you might be diagnosed with: name, how serious, the age it starts to show up, and what kind of illness it is
type IllKind = "injury" | "acute" | "chronic" | "grave";
const CONDITIONS: [string, number, number, IllKind][] = [
  ["a slipped disc", 1, 25, "injury"],
  ["pneumonia", 1, 18, "acute"],
  ["a bad fracture", 1, 18, "injury"],
  ["appendicitis", 0.8, 18, "acute"],
  ["a torn knee ligament", 0.8, 18, "injury"],
  ["depression", 1.2, 18, "chronic"],
  ["asthma", 0.8, 18, "chronic"],
  ["kidney stones", 0.8, 25, "acute"],
  ["diabetes", 1.5, 35, "chronic"],
  ["high blood pressure", 1, 35, "chronic"],
  ["a heart condition", 2.5, 45, "chronic"],
  ["a tumour", 3, 40, "grave"],
  ["kidney disease", 2, 45, "chronic"],
  ["a stroke", 3, 55, "grave"],
  ["cataracts", 0.8, 60, "injury"],
  ["a broken hip", 1.5, 65, "injury"],
];

// what a rotating savings circle is called where it's common
const SAVINGS_CIRCLES: Record<string, string> = {
  GHA: "susu", NGA: "ajo", SEN: "tontine", CIV: "tontine", CMR: "tontine", BEN: "tontine", TGO: "tontine", MLI: "tontine",
  BFA: "tontine", KEN: "chama", UGA: "chama", TZA: "upatu", ZAF: "stokvel", ETH: "equb", SOM: "ayuuto", EGY: "gameya",
  IND: "chit fund", PAK: "committee", IDN: "arisan", PHL: "paluwagan", VNM: "hụi", CHN: "hui", KOR: "gye", MEX: "tanda",
  GTM: "cuchubal", PER: "pandero", BOL: "pasanaku",
};

/** What a lifetime annuity pays a year per unit of savings: more the older you buy it. */
function annuityRate(s: LifeState): number {
  return 0.045 + 0.0025 * Math.max(0, s.age - 60);
}

/** Side work you can take on, by era and what you know. */
const HUSTLES: { id: string; label: (s: LifeState) => string; hint: string; wage: number; ok: (s: LifeState) => boolean; health?: number; happiness?: number; skill?: number; network?: number }[] = [
  { id: "tutor", label: () => "Tutoring kids", hint: "Keeps you sharp", wage: 0.1, skill: 2, ok: (s) => s.stats.skill >= 45 },
  { id: "drive", label: (s) => (s.year >= 2012 ? "Driving for a ride app" : "Driving a taxi at night"), hint: "Good money, long nights", wage: 0.18, health: -2, ok: () => true },
  { id: "market", label: () => "A market stall on weekends", hint: "You'll meet half the town", wage: 0.14, network: 2, ok: () => true },
  { id: "online", label: () => "Selling things online", hint: "Slow to start", wage: 0.12, ok: (s) => s.year >= 2005 },
  { id: "repair", label: () => "Fixing things for the neighbours", hint: "Cash in hand", wage: 0.1, network: 1, ok: () => true },
  { id: "deliver", label: (s) => (s.year >= 2014 ? "Delivering food" : "Delivering newspapers at dawn"), hint: "Tiring, but steady", wage: 0.12, health: -1, ok: () => true },
  { id: "translate", label: () => "Translation work", hint: "Quiet work at home", wage: 0.13, ok: (s) => eduAtLeast(s.edu, "bachelor") },
  { id: "bar", label: () => "Bar shifts on Friday and Saturday nights", hint: "The tips are good", wage: 0.12, happiness: -1, network: 2, ok: (s) => s.age <= 40 },
  { id: "freelance", label: () => "Freelance design and websites", hint: "Clients come and go", wage: 0.2, ok: (s) => s.year >= 2000 && s.stats.skill >= 55 },
];

/** A flat you've just bought to let: tenants and repairs may call. A boom buy is checked once prices have moved. */
function watchRental(s: LifeState, r: Rng, boom = false): void {
  const flat = s.properties[s.properties.length - 1];
  if (!flat || flat.kind !== "rental" || flat.personal) return;
  if (boom) followUp(s, "rental_trouble", r.int(2, 3), { id: flat.id, boom: true });
  else if (r.chance(0.6)) followUp(s, "rental_trouble", r.int(1, 4), { id: flat.id });
}

/** What you did when an older child went to university, by the choice you made. */
const COLLEGE_DID: Record<string, string> = {
  pay: "paid for all of it",
  half: "paid half",
  local: "paid for a university near home",
  loans: "left it to student loans",
  no: "told them to get a job",
};

/** What each kind of business is, in a sentence. */
const BIZ_KIND: Record<BizType, string> = {
  stall: "a street stall",
  shop: "a shop",
  trading: "an import and export business",
  workshop: "a workshop",
  agency: "a services firm",
  tech: "a tech startup",
};

/** The business a side hustle grows into. */
const HUSTLE_BIZ: Record<string, BizType> = {
  tutor: "agency", drive: "agency", market: "shop", online: "trading", repair: "workshop", deliver: "agency", translate: "agency", bar: "shop", freelance: "agency",
};

const DEFS: EventDef[] = [
  // ------------------------------------------------------------- childhood
  {
    id: "temperament",
    tag: "childhood",
    forced: true,
    once: true,
    chance: (s) => (s.age === 2 ? 1 : 0),
    build: () => ({
      title: "Two years old",
      body: "The world outside is huge and strange. What kind of toddler are you?",
      options: [
        o("curious", "Into everything", "Skill"),
        o("social", "Glued to the other kids", "Network"),
        o("careful", "Careful and watchful", "Health, and a lifelong saver's streak"),
        o("bold", "Fearless — climbs everything", "A taste for risk"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "curious") bump(s, "skill", 6);
      if (opt === "social") bump(s, "network", 6);
      if (opt === "careful") {
        bump(s, "health", 3);
        s.flags.prudent = true;
      }
      if (opt === "bold") {
        s.flags.bold = true;
        bump(s, "happiness", 2);
      }
    },
  },
  {
    id: "no_school",
    tag: "childhood",
    forced: true,
    once: true,
    chance: (s) => (s.age === 7 && s.edu === "none" && !s.school ? 1 : 0),
    build: () => ({
      title: "No school for you",
      body: "There's no place at school, or no money for it. You spend your days working alongside your family.",
      options: [
        o("learn", "Learn whatever you can on your own", "Skill"),
        o("trade", "Learn a trade from a neighbour", "Some skill, some family income"),
        o("work", "Work hard to help the family", "Family income"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "learn") bump(s, "skill", 5);
      else if (opt === "trade") {
        bump(s, "skill", 3);
        s.parents.incomeMult *= 1.02;
      } else {
        s.parents.incomeMult *= 1.05;
        bump(s, "health", -2);
      }
    },
  },
  {
    id: "school_focus",
    tag: "childhood",
    forced: true,
    once: true,
    chance: (s) => (s.age === 8 && s.school?.kind === "primary" ? 1 : 0),
    build: (s) => ({
      title: "Eight years old",
      body: "School has become your world. Where does your energy go?",
      options: [
        o("books", "Books and top marks", "Skill"),
        o("friends", "Friends and sport", "Network, health"),
        o("help", "Helping out at home", "Family income", s.familyPct > 0.6 && "Your family doesn't need it"),
        o("dream", "Drawing and daydreaming", "Happiness"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "books") {
        bump(s, "skill", 8);
        bump(s, "happiness", -2);
      }
      if (opt === "friends") {
        bump(s, "network", 6);
        bump(s, "health", 2);
      }
      if (opt === "help") {
        s.parents.incomeMult *= 1.04;
        bump(s, "skill", -2);
        bump(s, "network", 2);
      }
      if (opt === "dream") {
        bump(s, "happiness", 4);
        s.flags.creative = true;
      }
    },
  },
  {
    id: "pocket_money",
    tag: "childhood",
    forced: true,
    once: true,
    chance: (s) => (s.age === 11 ? 1 : 0),
    build: (s, c) => {
      const amt = c.w * (0.004 + 0.03 * s.familyPct ** 2);
      return {
        title: "Your first money",
        body: `An uncle presses ${fmt(s, amt)} into your hand. It's more money than you've ever held.`,
        options: [o("save", "Save it in a jar", "Builds the habit"), o("spend", "Spend it on something fun", "Happiness"), o("flip", "Buy snacks wholesale and resell them at school", "Could double it")],
        payload: { amt },
      };
    },
    resolve: (s, c, p, opt) => {
      const amt = Number(p.amt);
      if (opt === "save") {
        s.cashHome += amt;
        s.flags.saver = true;
        log(s, "You keep the money in a jar and watch it.", "money");
      }
      if (opt === "spend") bump(s, "happiness", 3);
      if (opt === "flip") {
        s.flags.hustler = true;
        bump(s, "skill", 2);
        if (c.r.chance(0.6)) {
          s.cashHome += amt * 2;
          log(s, `Your snack business works: you turn it into ${fmt(s, amt * 2)}.`, "good");
        } else {
          s.cashHome += amt * 0.4;
          log(s, "A teacher confiscates your stock. You learn something about risk.", "bad");
        }
      }
    },
  },
  {
    id: "stay_in_school",
    tag: "childhood",
    forced: true,
    once: true,
    chance: (s) => (s.age === 15 && s.school?.kind === "secondary" ? clamp((1 - s.familyPct) * (1 - dev(s)) * 1.5, 0, 0.9) : 0),
    build: (s, c) => ({
      title: "Fifteen, and needed",
      body: `Your family is struggling. A job now would bring in about ${fmt(s, c.w * 0.4)} a year.`,
      options: [
        o("stay", "Stay in school", "Better jobs later"),
        o("both", "Stay in school and work evenings", "Some money, little sleep"),
        o("leave", "Leave school and start working", "Money now"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "both") {
        s.parents.incomeMult *= 1.03;
        bump(s, "health", -3);
        bump(s, "happiness", -2);
        s.flags.persisted = true;
      } else if (opt === "stay") {
        bump(s, "happiness", -2);
        s.flags.persisted = true;
      } else {
        s.school = null;
        s.edu = "primary";
        s.parents.incomeMult *= 1.08;
        log(s, "You leave school to work.", "neutral");
        lookForWork(s);
      }
    },
  },
  {
    id: "teen_gadget",
    tag: "childhood",
    once: true,
    chance: (s) => (s.age === 13 ? 0.6 : 0),
    build: (s, c) => {
      const item = s.year < 1965 ? "a bicycle" : s.year < 1977 ? "a transistor radio" : s.year < 1987 ? "a cassette player" : s.year < 1997 ? "a games console" : s.year < 2008 ? "a mobile phone" : "the latest smartphone";
      return {
        title: "Everyone has one",
        body: `Half your class has ${item}. It costs about ${fmt(s, c.w * (s.year < 1997 ? 0.03 : 0.05))}.`,
        options: [
          o("save", "Save up for it yourself", "A year of pocket money"),
          o("ask", "Beg your parents", s.familyPct < 0.3 ? "Money is tight at home" : "They might say yes"),
          o("used", "Hunt for a second-hand one", "Half the price"),
          o("skip", "Decide you don't need it", "A saver's streak"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "save") {
        s.flags.saver = true;
        bump(s, "skill", 1);
      } else if (opt === "ask") {
        if (c.r.chance(clamp(s.familyPct + 0.2, 0.1, 0.95))) bump(s, "happiness", 4);
        else {
          bump(s, "happiness", -2);
          log(s, "You beg your parents for one. They say no.", "neutral");
        }
      } else if (opt === "used") {
        s.flags.hustler = true;
        bump(s, "happiness", 2);
      } else {
        s.flags.prudent = true;
        bump(s, "happiness", -2);
      }
    },
  },
  {
    id: "teen_job",
    tag: "childhood",
    once: true,
    chance: (s) => (s.age === 15 && s.school ? (s.familyPct < 0.4 ? 0.8 : 0.5) : 0),
    build: (s, c) => {
      const work = c.r.pick(
        s.year < 1990
          ? ["a paper round", "a Saturday job at the grocer's", "picking fruit in the summer", "washing dishes at a café"]
          : ["a Saturday job in a shop", "waiting tables at weekends", "babysitting for the neighbours", "a summer job at a burger place"],
      );
      const earn = 0.04 * c.w;
      return {
        title: "Your first job?",
        body: `You could get ${work}: about ${fmt(s, earn)} a year.`,
        options: [
          o("work", "Take it and save the money", "Money, and the habit of work"),
          o("spend", "Take it and enjoy the money", "Freedom"),
          o("sport", "Spend weekends on the team instead", "Health and friends"),
          o("study", "Study instead", "Better marks"),
        ],
        payload: { earn },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "work") {
        const saved = Number(p.earn) * 2;
        s.cashHome += saved;
        s.flags.workEthic = true;
        bump(s, "skill", 1);
        log(s, `Two years of weekend work: ${fmt(s, saved)} saved.`, "money");
      } else if (opt === "spend") {
        s.flags.workEthic = true;
        bump(s, "happiness", 4);
      } else if (opt === "sport") {
        bump(s, "health", 4);
        bump(s, "network", 3);
      } else bump(s, "skill", 5);
    },
  },
  {
    id: "exam_year",
    tag: "childhood",
    once: true,
    chance: (s) => (s.age === 16 && s.school?.kind === "secondary" ? 0.7 : 0),
    build: (s, c) => ({
      title: "Exam year",
      body: "Next year's exams decide a lot: university places, apprenticeships, first jobs.",
      options: [
        o("tutor", "A private tutor", `Your family pays about ${fmt(s, 0.05 * c.w)}`, s.familyPct < 0.35 && "Your family can't afford it"),
        o("group", "Study with friends", "Marks and friends"),
        o("alone", "Grind alone every evening", "The best marks, the least fun"),
        o("coast", "Coast through", "Enjoy being sixteen"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "tutor") {
        bump(s, "skill", 7);
        s.parents.wealthMult = Math.max(0, s.parents.wealthMult - 0.05);
      } else if (opt === "group") {
        bump(s, "skill", 4);
        bump(s, "network", 3);
      } else if (opt === "alone") {
        bump(s, "skill", 6);
        bump(s, "happiness", -3);
      } else {
        bump(s, "happiness", 4);
        bump(s, "skill", -2);
      }
    },
  },
  // ------------------------------------------------------------- education
  {
    id: "after_school",
    tag: "life",
    build: (s, c) => {
      const pUni = admissionChance(s, "bachelor");
      const pVoc = admissionChance(s, "vocational");
      const tuition = tuitionPerYear(s, "bachelor", false, undefined, 1);
      const stall = canStartBusiness(s, "stall");
      const abroadOk = s.familyPct >= 0.85 && dev(s) < 0.85;
      const first = !s.flags.leftSchool; // the wider choices come once, the year you leave school
      const options = [
        o("uni", "Apply to university", `Admission chance ${pct(pUni)} · tuition ${fmt(s, tuition)}/yr`, universityClosed(s) && "Universities are closed"),
        o("voc", "Vocational training (2 years)", `Admission chance ${pct(pVoc)}`),
        o("work", "Start working", "Earn now"),
        o("stall", "Start a street stall", `Costs ${fmt(s, stall.cost)}`, !stall.ok && stall.reason),
      ];
      if (abroadOk) options.push(o("abroad", "Study abroad", `About ${fmt(s, tuitionPerYear(s, "bachelor", true))}/yr — your family pays`));
      if (first) {
        options.push(o("apprentice", "An apprenticeship (3 years)", "Learn a trade on the job, paid as you go, no fees"));
        const gapCost = 0.3 * c.w;
        if (s.familyPct >= 0.45 || liquid(s) >= gapCost) options.push(o("gap", "Take a gap year to travel", `About ${fmt(s, gapCost)} · see the world, meet people, decide later`));
        const svc = serviceRule(s);
        if (svc === "conscript") options.push(o("service", "Do your national service now", "Two years, a small wage; then decide"));
        else if (svc === "volunteer") options.push(o("army", "Join the armed forces", "A steady wage and training from day one"));
        const fam = familyWork(s);
        if (fam) options.push(o("family", fam.label, fam.hint));
        const away = destinations(s);
        if (away.length && dev(s) < 0.75) options.push(o("workabroad", `Go to work in ${countryIn(away[0])}`, "Leave home young; wages are higher, starting over is hard"));
        if (frailOrPoorHome(s)) options.push(o("care", "Stay home to help the family", "A year for them, not you"));
        options.push(o("passion", "Chase a dream: music, art or sport", "Three lean years; a few make it"));
        if (s.dating) options.push(o("follow", `Follow ${s.flags.datingName} to their city`, "Love first; you'll find work there"));
      }
      return {
        title: "School's out",
        body: `You're ${s.age}. ${c.e.recession ? "The economy is in a slump. " : ""}What next?`,
        options,
        payload: { pUni, pVoc },
      };
    },
    resolve: (s, c, p, opt) => {
      s.flags.leftSchool = true;
      if (opt === "uni") enqueue(s, "choose_uni", { pUni: p.pUni });
      else if (opt === "voc") {
        if (c.r.chance(Number(p.pVoc))) {
          log(s, "You get a place on a training course.", "good");
          enqueue(s, "choose_trade");
        } else {
          log(s, "There are no places left on the course.", "bad");
          lookForWork(s);
        }
      } else if (opt === "work") lookForWork(s);
      else if (opt === "stall") {
        enqueue(s, "start_business", { only: "stall" });
      } else if (opt === "abroad") {
        s.flags.abroad = true;
        s.flags.uniTier = 2;
        enqueue(s, "choose_field", { abroad: true });
      } else if (opt === "apprentice") enqueue(s, "choose_trade", { apprentice: true });
      else if (opt === "gap") {
        pay(s, 0.3 * c.w);
        s.flags.travelled = true;
        s.flags.busyUntil = s.year;
        s.flags.retakeYear = s.year + 1;
        bump(s, "happiness", 6);
        bump(s, "network", 4);
        log(s, `You set off to see the world. ${c.r.pick(["Hostels, night buses and new friends.", "You pick fruit, wash dishes and keep moving.", "You come back a little different."])}`, "milestone");
        if (c.r.chance(0.25)) followUp(s, "gap_friend", c.r.int(3, 9));
      } else if (opt === "service" || opt === "army") {
        const yrs = opt === "service" ? 2 : 4;
        commit(s, { key: "service", label: opt === "service" ? "National service pay" : "Army pay", wage: opt === "service" ? 0.25 : 0.8, until: s.year + yrs - 1, health: 1 });
        s.flags.busyUntil = s.year + yrs - 1;
        s.flags.retakeYear = s.year + yrs;
        s.flags.served = true;
        bump(s, "skill", 3);
        bump(s, "network", 4);
        bump(s, "happiness", -3);
        log(s, opt === "service" ? "You report for national service." : "You join the armed forces.", "milestone");
      } else if (opt === "family") {
        const fam = familyWork(s)!;
        const occ = OCC[fam.occ];
        takeJob(s, { occ: fam.occ, title: fam.title, mult: payMultiple(s, occ, c.r) * fam.pay, employer: "the family business" });
        s.livingWithParents = true;
        s.flags.familyBiz = fam.occ;
        log(s, `You go to work in the family ${fam.occ === "farmer" ? "farm" : "business"}.`, "milestone");
        followUp(s, "family_handover", c.r.int(10, 20));
      } else if (opt === "workabroad") {
        const dest = destinations(s)[0];
        moveCountry(s, dest);
        bump(s, "happiness", -2);
        log(s, `You leave home for ${countryIn(dest)}, with a bag and a phone number.`, "milestone");
        lookForWork(s, { title: "A new country", body: `You're in ${countryIn(dest)} and need work.` });
      } else if (opt === "care") {
        s.flags.busyUntil = s.year;
        s.flags.retakeYear = s.year + 1;
        s.parents.incomeMult *= 1.05;
        bump(s, "happiness", -2);
        bump(s, "network", -2);
        log(s, "You stay home for a year to help your family.", "neutral");
        if (s.parents.alive[0] || s.parents.alive[1]) followUp(s, "family_thanks", c.r.int(8, 20));
      } else if (opt === "passion") {
        s.flags.busyUntil = s.year + 2;
        s.flags.passion = c.r.pick(["music", "art", "sport"]);
        commit(s, { key: "passion", label: "Odd jobs while chasing a dream", wage: 0.35, until: s.year + 2, happiness: 2 });
        log(s, `You give yourself three years to make it in ${s.flags.passion}.`, "milestone");
        followUp(s, "passion_result", 3);
      } else if (opt === "follow") {
        bump(s, "network", -4);
        bump(s, "happiness", 4);
        s.flags.datingSince = Number(s.flags.datingSince ?? s.year) - 1; // you'll be ready to settle sooner
        if (s.suitor) s.suitor.traits.warmth = clamp(s.suitor.traits.warmth + 0.2, -1, 1);
        log(s, `You move to be with ${s.flags.datingName}.`, "milestone");
        lookForWork(s);
      }
    },
  },
  {
    id: "choose_uni",
    tag: "life",
    build: (s) => {
      const tiers = UNI_TIERS.map((u) => ({ ...u, p: u.tier === 0 ? 0.95 : admissionChance(s, "bachelor", undefined, u.tier), fee: tuitionPerYear(s, "bachelor", false, undefined, u.tier) }));
      const tried = (s.flags.uniTried as string | undefined)?.split(",") ?? [];
      return {
        title: "Where to apply",
        body: tried.length ? "One door has closed. Where else?" : "Which kind of university? The better ones are harder to get into, cost more, and change who you'll know.",
        options: tiers.map((u) =>
          o(u.id, u.label, `Admission chance ${pct(u.p)} · ${fmt(s, u.fee)}/yr · ${u.hint}`, tried.includes(u.id) && "Already turned down"),
        ),
        payload: { p: Object.fromEntries(tiers.map((u) => [u.id, u.p])) },
      };
    },
    resolve: (s, c, p, opt) => {
      const u = UNI_TIERS.find((x) => x.id === opt)!;
      const pIn = Number((p.p as Record<string, number>)[opt]);
      const inOk = c.r.chance(pIn);
      if (pIn < 0.9) luck(s, "school", pIn, inOk, inOk, inOk ? `Got into ${u.label.toLowerCase()}` : `Turned down by ${u.label.toLowerCase()}`);
      if (inOk) {
        s.flags.uniTier = u.tier;
        delete s.flags.uniTried;
        log(s, u.tier === 2 ? "You get into a selective university!" : u.tier === 0 ? "You enrol at an open university." : "You get into university!", "good");
        enqueue(s, "choose_field");
      } else {
        log(s, u.tier === 2 ? "The selective universities turn you down." : "Your university applications are rejected.", "bad");
        const tried = [...((s.flags.uniTried as string | undefined)?.split(",") ?? []), opt];
        s.flags.uniTried = tried.join(",");
        if (u.tier === 2) enqueue(s, "choose_uni");
        else {
          delete s.flags.uniTried;
          enqueue(s, "rejected");
        }
      }
    },
  },
  {
    id: "secondary_choice",
    tag: "childhood",
    build: (s, c) => {
      const pExam = clamp(1 / (1 + Math.exp(-(s.stats.skill + 10 * s.familyPct - 42) / 6)), 0.03, 0.9);
      const fee = 0.25 * c.w;
      const priv = s.familyPct >= 0.7 && dev(s) >= 0.35;
      return {
        title: "Which secondary school?",
        body: "Primary school is over. Your parents ask where you want to go next.",
        options: [
          o("local", "The local school", "With your friends"),
          o("exam", "Sit the entrance exam for a selective school", `Chance about ${pct(pExam)}`),
          ...(priv ? [o("private", "A private school", `${fmt(s, fee)} a year, paid by your parents`)] : []),
        ],
        payload: { pExam },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "exam") {
        if (c.r.chance(Number(p.pExam))) {
          s.flags.secTier = 2;
          bump(s, "skill", 4);
          log(s, "You pass the entrance exam for a selective school.", "good");
        } else {
          bump(s, "happiness", -3);
          log(s, "You miss the cut for the selective school and go to the local one.", "bad");
        }
      } else if (opt === "private") {
        s.flags.secTier = 1;
        s.parents.wealthMult = Math.max(0, s.parents.wealthMult - 1.5);
        bump(s, "network", 6);
        bump(s, "skill", 2);
        log(s, "You start at a private school.", "neutral");
      }
    },
  },
  {
    id: "gap_friend",
    tag: "career",
    followUp: true,
    build: (s) => {
      if (s.age > 45 || s.retired) return null;
      const away = destinations(s);
      const where = away.length ? countryIn(away[0]) : "another city";
      return {
        title: "A friend from the road",
        body: `Someone you met on your gap year now runs a small company in ${where}. They offer you a job: about a third more than you earn now.`,
        options: [o("go", "Go", away.length ? "A new country" : "A new city"), o("no", "Stay where you are")],
        payload: { dest: away[0] ?? null },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt !== "go") return;
      if (p.dest) moveCountry(s, String(p.dest));
      const occ = OCC[s.job?.occ ?? "sales"];
      const mult = Math.max(payMultiple(s, occ, c.r), (s.job?.mult ?? 0.8) * 1.33);
      takeJob(s, { occ: occ.id, title: s.job?.title ?? occ.title, mult, employer: "a friend's company" });
      bump(s, "happiness", 4);
      log(s, `You take a job with an old friend from the road${p.dest ? ` in ${countryIn(String(p.dest))}` : ""}.`, "milestone");
    },
  },
  {
    id: "family_handover",
    tag: "business",
    followUp: true,
    build: (s, c) => {
      if (s.flags.familyBiz == null || !s.job || s.job.occ !== s.flags.familyBiz || s.business) return null;
      const farm = s.flags.familyBiz === "farmer";
      return {
        title: farm ? "The farm is yours" : "Your parents step back",
        body: farm ? "Your parents can't work the land any more. It passes to you." : "Your parents want to retire and hand you the firm.",
        options: [
          o("take", farm ? "Take over the farm" : "Take over the firm", "Its profit is yours, and so are its troubles"),
          o("sell", "Sell it and do something else", `About ${fmt(s, (farm ? 2 : 6) * c.w)} split with your siblings`),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      const farm = s.flags.familyBiz === "farmer";
      delete s.flags.familyBiz;
      if (opt === "sell") {
        const got = ((farm ? 2 : 6) * W(s)) / (1 + s.siblings);
        invest(s, got);
        log(s, `You sell the family ${farm ? "farm" : "business"}. Your share: ${fmt(s, got)}.`, "money");
        return;
      }
      if (farm) {
        const v = 2 * W(s);
        s.properties.push({ id: `p${s.year}-${s.properties.length}`, kind: "rental", use: "farm", value: v, price: v, mortgage: 0, rate: 0, payment: 0, bought: s.year });
        log(s, "You take over the family farm.", "milestone");
        return;
      }
      const type = "trading";
      s.holdings.cash += BIZ[type].cost * W(s);
      if (startBusiness(s, type, c.r) && s.business) {
        s.business.scale = 3;
        s.business.name = `${s.name.split(" ").slice(-1)[0]} & Family`;
        s.job = null;
        log(s, `You take over ${s.business.name}.`, "milestone");
      }
    },
  },
  {
    id: "family_thanks",
    tag: "money",
    followUp: true,
    build: (s, c) => {
      if (!(s.parents.alive[0] || s.parents.alive[1]) || s.parents.wealthMult < 0.5) return null;
      const gift = Math.min(s.parents.wealthMult * 0.3, 3) * c.w;
      return {
        title: "They haven't forgotten",
        body: `Your parents remember the year you stayed home for them. They want you to have ${fmt(s, gift)} now, while they can see you enjoy it.`,
        options: [o("take", "Thank them and take it"), o("no", "Tell them to keep it for themselves")],
        payload: { gift },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "take") {
        const gift = Number(p.gift);
        s.parents.wealthMult = Math.max(0, s.parents.wealthMult - gift / W(s));
        invest(s, gift);
        log(s, `Your parents give you ${fmt(s, gift)}.`, "good");
      } else bump(s, "happiness", 2);
    },
  },
  {
    id: "passion_result",
    tag: "career",
    followUp: true,
    build: (s, c) => {
      const what = String(s.flags.passion ?? "music");
      // a few make it, more scrape a living, most don't; talent and contacts tilt the odds
      const r = c.r.next() - (s.stats.skill - 40) / 400 - (s.stats.network - 40) / 500;
      const outcome = r < 0.06 ? "big" : r < 0.3 ? "small" : "none";
      const body =
        outcome === "big" ? `It's happening: ${what === "sport" ? "a professional contract" : what === "music" ? "a record deal" : "a gallery that sells everything you make"}.`
        : outcome === "small" ? `You make a modest living from ${what}: enough to get by, not enough to get ahead.`
        : `Three years on, ${what} still doesn't pay.`;
      return {
        title: "Three years on",
        body,
        options:
          outcome === "big" ? [o("go", "Go for it")]
          : [o("keep", "Keep at it", outcome === "small" ? "A small, steady income" : "Another lean year or three"), o("study", "Go back to studying"), o("work", "Get a regular job")],
        payload: { outcome, what },
      };
    },
    resolve: (s, c, p, opt) => {
      const what = String(p.what);
      const title = what === "sport" ? "Professional athlete" : what === "music" ? "Musician" : "Artist";
      delete s.flags.busyUntil;
      if (opt === "go") {
        takeJob(s, { occ: "creator", title, mult: c.r.range(2.5, 6), employer: what === "sport" ? "a professional club" : "your own name" });
        bump(s, "happiness", 10);
        log(s, `You make it as a${what === "art" ? "n" : ""} ${lc(title)}.`, "milestone");
      } else if (opt === "keep") {
        if (p.outcome === "small") takeJob(s, { occ: "creator", title, mult: c.r.range(0.6, 1.1), employer: "gigs and commissions" });
        else {
          commit(s, { key: "passion", label: "Odd jobs while chasing a dream", wage: 0.35, until: s.year + 2, happiness: 1 });
          s.flags.busyUntil = s.year + 2;
          followUp(s, "passion_result", 3);
        }
        log(s, `You keep going with ${what}.`, "neutral");
      } else if (opt === "study") {
        delete s.flags.leftSchool;
        backToSchool(s);
      } else lookForWork(s);
    },
  },
  {
    id: "alumni",
    tag: "career",
    followUp: true,
    build: (s, c) => {
      if (s.age > 55 || s.retired) return null;
      const st = makeStock(s, c.r, true);
      return {
        title: "An old classmate",
        body: `A classmate from university is starting ${st.name} and asks you to come along.`,
        options: [
          o("join", "Join as an early employee", `Less pay now (${s.job ? "15% less" : "a modest wage"}), a stake that could be worth a lot`),
          o("invest", "Invest instead", fmt(s, 0.5 * c.w)),
          o("no", "Wish them luck"),
        ],
        payload: { st },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "no") return;
      const st = { ...(p.st as Record<string, unknown>) } as unknown as Parameters<typeof buyStock>[1];
      if (opt === "invest") {
        if (buyStock(s, st, 0.5 * W(s))) log(s, `You invest in your classmate's ${st.name}.`, "money");
        return;
      }
      const occ = OCC[s.job?.occ ?? "manager"];
      takeJob(s, { occ: occ.id, title: s.job?.title ?? occ.title, mult: (s.job?.mult ?? payMultiple(s, occ, c.r)) * 0.85, employer: st.name });
      s.holdings.cash += 0.5 * W(s);
      buyStock(s, st, 0.5 * W(s)); // the stake, granted rather than bought
      log(s, `You join ${st.name}, a classmate's startup.`, "milestone");
    },
  },
  {
    id: "switch_major",
    tag: "life",
    once: true,
    core: true,
    chance: (s) => {
      const sc = s.school;
      if (!sc || sc.kind !== "bachelor" || !sc.field || s.flags.abroad) return 0;
      const done = schoolYears("bachelor", sc.field) - sc.yearsLeft;
      if (done < 1 || done > 2) return 0;
      return 0.14 + (s.stats.happiness < 45 ? 0.15 : 0);
    },
    build: (s, c) => {
      const sc = s.school!;
      const other = MAJORS.filter((m) => m.field !== sc.field && majorOpen(m.field, s.year, dev(s)) && m.need <= s.stats.skill);
      const alt = other.length ? c.r.pick(other).field : null;
      const startup = s.year >= 1995 && (sc.field === "cs" || sc.field === "stem" || sc.field === "business") && s.stats.network >= 35;
      return {
        title: "Second thoughts",
        body: `A year into ${FIELD_NAMES[sc.field!]}, you're not sure it's for you.${alt ? ` A class in ${FIELD_NAMES[alt]} has caught your eye.` : ""}`,
        options: [
          o("stay", "Stick with it"),
          ...(alt ? [o("switch", `Switch to ${FIELD_NAMES[alt]}`, "Start that degree over: the years you've done count for less"), o("double", `Add ${FIELD_NAMES[alt]} as a second major`, "One more year, and doors open in both")] : []),
          o("drop", startup ? "Drop out to build a startup" : "Drop out and start working", startup ? "Most fail. A few become legends" : "Earn now, without the degree"),
        ],
        payload: { alt, startup },
      };
    },
    resolve: (s, _c, p, opt) => {
      const sc = s.school!;
      const alt = p.alt as Field | null;
      if (opt === "switch" && alt) {
        sc.field = alt;
        s.field = alt;
        sc.yearsLeft = schoolYears("bachelor", alt) - 1;
        log(s, `You switch to ${FIELD_NAMES[alt]}.`, "milestone");
      } else if (opt === "double" && alt) {
        sc.yearsLeft += 1;
        s.flags.secondField = alt;
        bump(s, "skill", 2);
        log(s, `You add ${FIELD_NAMES[alt]} as a second major.`, "milestone");
      } else if (opt === "drop") {
        s.school = null;
        s.flags.droppedOut = true;
        delete s.field;
        bump(s, "happiness", 2);
        log(s, "You drop out of university.", "milestone");
        if (p.startup) enqueue(s, "start_business", { only: "tech" });
        else lookForWork(s);
      } else bump(s, "skill", 1);
    },
  },
  {
    id: "law_track",
    tag: "career",
    once: true,
    core: true,
    chance: (s) => (s.job?.occ === "lawyer" && s.job.years >= 5 && s.age <= 45 ? 0.35 : 0),
    build: () => ({
      title: "Partner track",
      body: "Your firm says you could make partner in a few years, if you give it everything. Others from your year are leaving.",
      options: [
        o("push", "Go for partner", "Long hours for years; much more pay if you make it"),
        o("inhouse", "Move in-house at a company", "Better hours, a little more pay now, a lower ceiling"),
        o("public", "Work for the public good", "Less money, more meaning"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      const j = s.job!;
      if (opt === "push") {
        commit(s, { key: "partnerTrack", label: "Partner-track hours", wage: 0, until: s.year + 3, health: -1, happiness: -2 });
        if (s.partner?.traits) s.partner.traits.warmth = clamp(s.partner.traits.warmth - 0.1, -1, 1);
        followUp(s, "law_partner", 4, { made: c.r.chance(0.35 + s.stats.skill / 300) });
        log(s, "You go for partner. Nights and weekends belong to the firm now.", "neutral");
      } else if (opt === "inhouse") {
        j.mult *= 1.08;
        j.title = "In-house counsel";
        bump(s, "happiness", 3);
        log(s, "You move in-house.", "milestone");
      } else {
        j.mult *= 0.7;
        j.title = "Public interest lawyer";
        bump(s, "happiness", 6);
        bump(s, "network", 4);
        log(s, "You leave the firm for public interest law.", "milestone");
      }
    },
  },
  {
    id: "law_partner",
    tag: "career",
    followUp: true,
    build: (s, _c, p) =>
      s.job?.occ === "lawyer"
        ? {
            title: p.made ? "Partner" : "Passed over",
            body: p.made ? "Your name goes on the door. Your share of the profits is several times your old salary." : "The firm makes someone else partner. You can stay on as a senior associate, or leave.",
            options: p.made ? [o("ok", "Celebrate")] : [o("stay", "Stay on"), o("leave", "Leave for a firm that wants you", "A bit more pay, a fresh start")],
            payload: p,
          }
        : null,
    resolve: (s, _c, p, opt) => {
      const j = s.job!;
      if (p.made) {
        j.mult *= 2.2;
        j.title = "Partner";
        j.level = Math.max(j.level, 4);
        bump(s, "network", 8);
        log(s, "You make partner.", "milestone");
      } else if (opt === "leave") {
        j.mult *= 1.1;
        bump(s, "happiness", 2);
        log(s, "You leave for another firm.", "neutral");
      } else bump(s, "happiness", -4);
    },
  },
  {
    id: "med_track",
    tag: "career",
    once: true,
    core: true,
    chance: (s) => (s.job?.occ === "doctor" && s.job.years >= 1 && s.job.years <= 4 ? 0.4 : 0),
    build: (s) => {
      const away = destinations(s);
      return {
        title: "What kind of doctor?",
        body: `Training is nearly done. Specialise and you'll earn far more later, but the next years are long and badly paid.${s.partner ? ` ${s.partner.name} would barely see you.` : ""}`,
        options: [
          o("special", "Specialise", "Four more lean years, then much more pay"),
          o("gp", "Become a family doctor", "Settled hours, sooner"),
          ...(away.length ? [o("abroad", `Practise in ${countryIn(away[0])}`, "Doctors earn far more there; re-qualifying takes a while")] : []),
        ],
        payload: { dest: away[0] ?? null },
      };
    },
    resolve: (s, _c, p, opt) => {
      const j = s.job!;
      if (opt === "special") {
        j.mult *= 0.8;
        j.title = "Registrar";
        commit(s, { key: "residency", label: "Specialist training", wage: 0, until: s.year + 3, health: -1, happiness: -1 });
        if (s.partner?.traits) s.partner.traits.warmth = clamp(s.partner.traits.warmth - 0.1, -1, 1);
        followUp(s, "specialist_done", 4);
        log(s, "You start specialist training.", "milestone");
      } else if (opt === "gp") {
        j.title = "Family doctor";
        bump(s, "happiness", 3);
        log(s, "You become a family doctor.", "milestone");
      } else if (p.dest) {
        moveCountry(s, String(p.dest));
        j.mult *= 0.85;
        log(s, `You move to ${countryIn(String(p.dest))} to practise medicine.`, "milestone");
      }
    },
  },
  {
    id: "specialist_done",
    tag: "career",
    followUp: true,
    build: (s) =>
      s.job?.occ === "doctor"
        ? { title: "Consultant", body: "Your specialist training is done.", options: [o("ok", "At last")] }
        : null,
    resolve: (s) => {
      const j = s.job!;
      j.mult *= 1.9;
      j.title = "Consultant";
      j.level = Math.max(j.level, 3);
      bump(s, "happiness", 4);
      log(s, "You qualify as a consultant.", "milestone");
    },
  },
  {
    id: "rejected",
    tag: "life",
    build: () => ({
      title: "Rejected",
      body: "No university wants you this year.",
      options: [o("retake", "Study for a year and try again", "Skill +5, a year without income"), o("voc", "Vocational training instead"), o("work", "Start working")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "retake") {
        bump(s, "skill", 5);
        s.flags.retakeYear = s.year + 1;
      } else if (opt === "voc") enqueue(s, "choose_trade");
      else lookForWork(s);
    },
  },
  {
    id: "choose_field",
    tag: "life",
    build: (s, c, p) => {
      // what a student could know: what graduates earn now, and how hiring has gone lately
      const options = MAJORS.filter((m) => majorOpen(m.field, s.year, dev(s))).map((m) => {
        const job = OCC[m.job];
        const years = schoolYears("bachelor", m.field);
        const hiring = recentGrowth(s.country, s.year, job.industry, s.macroSeed);
        return o(
          m.field,
          FIELD_NAMES[m.field],
          `${years} years · new ${lc(job.title)}s earn about ${fmt(s, startingPay(s, job) * c.w)} · ${INDUSTRY_NAMES[job.industry]} jobs ${signedPct(hiring)} a year lately`,
          m.need > s.stats.skill && `Needs skill ${m.need}+`,
        );
      });
      return {
        title: "Pick your major",
        body: p.abroad ? "You're heading abroad. What will you study?" : "What will you study?",
        options,
        payload: p,
      };
    },
    resolve: (s, _c, p, opt) => {
      startSchool(s, "bachelor", opt as Field, Boolean(p.abroad));
      log(s, `You start a degree in ${FIELD_NAMES[opt]}${p.abroad ? " abroad" : ""}.`, "milestone");
    },
  },
  {
    id: "choose_trade",
    tag: "life",
    build: (s, c, p) => {
      // what a trainee could know: what the newly qualified earn, and how hiring has gone lately
      const parents = s.parents.alive[0] || s.parents.alive[1];
      const family = parents ? clamp(s.familyPct ** 1.2 * 1.3, 0, 1) : 0;
      const loans = s.access.bank && dev(s) >= 0.55;
      const options = TRADES.filter((t) => tradeOpen(t.trade, s.year, dev(s))).map((t) => {
        const job = OCC[t.job];
        const fee = p.apprentice ? 0 : tuitionPerYear(s, "vocational", false, t.trade);
        const hiring = recentGrowth(s.country, s.year, job.industry, s.macroSeed);
        // the trained start above the untrained in work that doesn't require the training
        const start = startingPay(s, job) * (!job.fields && !job.trades ? 1.15 : 1);
        // a student loan stretches to about two years' wages; beyond that the family or your savings must pay
        const tooDear = fee > c.w && !(loans && fee <= 2 * c.w) && family < 0.7 && liquid(s) < 2 * fee && `Costs ${fmt(s, fee)} a year — more than you can raise`;
        return o(
          t.trade,
          TRADE_NAMES[t.trade],
          `${p.apprentice ? "3 years, paid" : "2 years"}${fee >= 0.05 * c.w ? ` · ${fmt(s, fee)} a year` : ""} · new ${lc(job.title)}s earn about ${fmt(s, start * c.w)} · ${INDUSTRY_NAMES[job.industry]} jobs ${signedPct(hiring)} a year lately`,
          (t.need > s.stats.skill && `Needs skill ${t.need}+`) || tooDear,
        );
      });
      return {
        title: "Pick a trade",
        body: p.retrain ? "You're starting again. What will you train for?" : p.apprentice ? "Which trade will you learn on the job?" : "What will you train for?",
        options,
        payload: p,
      };
    },
    resolve: (s, _c, p, opt) => {
      startSchool(s, "vocational", undefined, false, opt as Trade);
      if (p.apprentice && s.school) {
        // learn on the job: no fees, a wage, a year longer
        s.school.cost = 0;
        s.school.yearsLeft = 3;
        commit(s, { key: "apprentice", label: "Apprentice's wage", wage: 0.45, until: s.year + 2 });
        bump(s, "network", 3);
        log(s, `You start an apprenticeship: ${TRADE_COURSE[opt as Trade]}, learnt on the job.`, "milestone");
      } else log(s, `You start ${TRADE_COURSE[opt as Trade]}.`, "milestone");
    },
  },
  {
    id: "grad_next",
    tag: "career",
    build: (s) => {
      const pMa = admissionChance(s, "master", s.field);
      const pPhd = admissionChance(s, "doctorate", s.field);
      return {
        title: "Degree in hand",
        body: "You've graduated. Keep studying or start earning?",
        options: [
          o("work", "Start working"),
          o("master", s.field === "law" ? "Law school (2 years)" : "Master's degree (2 years)", `Admission chance ${pct(pMa)}`),
          o("phd", "Doctorate (4 years)", `Admission chance ${pct(pPhd)}`, s.stats.skill < 60 && "Needs skill 60+"),
        ],
        payload: { pMa, pPhd },
      };
    },
    resolve: (s, c, p, opt) => {
      const pIn = Number(opt === "master" ? p.pMa : opt === "phd" ? p.pPhd : 1);
      const inOk = opt !== "work" && c.r.chance(pIn);
      if (opt !== "work") luck(s, "school", pIn, inOk, inOk, inOk ? (opt === "phd" ? "Got into a doctorate" : "Got into graduate school") : "Turned down for graduate school");
      if (opt === "master" && inOk) {
        startSchool(s, "master", s.field);
        log(s, "You start graduate school.", "neutral");
      } else if (opt === "phd" && inOk) {
        startSchool(s, "doctorate", s.field);
        log(s, "You start a doctorate.", "neutral");
      } else {
        if (opt !== "work") log(s, "You don't get in. Time to find a job.", "bad");
        lookForWork(s);
      }
    },
  },
  // ------------------------------------------------------------- career
  {
    id: "job_area",
    tag: "career",
    build: (s, c, p) => {
      const areas = areaChoices(s, (p.shut as Area[] | undefined) ?? []);
      const work = areas.find((a) => a.mine === "work");
      const study = areas.find((a) => a.mine === "study");
      const ind = s.job ? jobIndustry(s) : (s.flags.lastInd as Industry | undefined);
      const years = Math.round((ind && s.indYears?.[ind]) || 0);
      const intro = p.body
        ? String(p.body)
        : work
          ? `You've worked in ${work.name.toLowerCase()} for ${years} years.`
          : study && s.field && eduAtLeast(s.edu, "bachelor")
            ? `You have a degree in ${FIELD_NAMES[s.field].toLowerCase()}.`
            : study && s.trade
              ? `You've finished ${TRADE_COURSE[s.trade]}.`
              : "You're looking for work.";
      return {
        title: p.title ? String(p.title) : s.job ? "Job hunting" : s.workYears > 0 ? "Looking for work" : "Your first job",
        body: `${intro} Where do you look?`,
        options: [
          ...areas.map((a) => o(a.id, a.name, areaHint(s, a, c.w), a.closed)),
          o("any", "Anything going", "Whatever's hiring, in any line of work"),
        ],
        payload: { ...p, mine: areas.filter((a) => a.mine && !a.closed).map((a) => a.id) },
      };
    },
    resolve: (s, _c, p, opt) => enqueue(s, "first_job", { ...p, area: opt === "any" ? null : opt, asked: true }),
  },
  {
    id: "first_job",
    tag: "career",
    build: (s, c, p) => {
      // the openings in the area you chose, or anywhere; the same search in the same year finds the same ones
      const area = (p.area as Area | null | undefined) ?? null;
      const name = area ? AREAS.find((a) => a.id === area)!.name.toLowerCase() : "";
      const offers = searchOffers(s, area);
      if (!offers.length && !area) offers.push({ occ: "laborer", title: "Day laborer", mult: 0.45, employer: "the market" });
      const g = area ? areaGrowth(s, area, s.year) : 0;
      const mood = !area
        ? `${c.e.recession ? "Jobs are scarce right now. " : ""}Here's what you can get:`
        : !offers.length
          ? `Nobody in ${name} is hiring right now.`
          : g <= -0.03
            ? `Jobs in ${name} are scarce right now. Here's what you can get:`
            : g >= 0.05
              ? `${upperFirst(name)} is hiring. Here's what you can get:`
              : `Here's what ${name} has for you:`;
      const now = s.job?.mult ?? 0;
      return {
        title: p.title ? String(p.title) : s.job ? "Job hunting" : s.workYears > 0 ? "Looking for work" : "Your first job",
        body: p.body && !p.asked ? `${String(p.body)} ${mood}` : mood,
        options: [
          ...offers.map((of, i) => o(`o${i}`, offerLine(of), `${fmt(s, of.mult * c.w)} a year${now ? ` (${signedPct(of.mult / now - 1)} on now)` : ""}`)),
          ...(area ? [o("back", "Look somewhere else", "Another line of work")] : []),
          o("wait", "Keep looking", "A year without pay, better odds next time"),
        ],
        payload: { ...p, offers },
      };
    },
    resolve: (s, _c, p, opt) => {
      const offers = p.offers as Offer[];
      if (opt === "back") {
        // an area with nothing for you stays shut for the rest of the year
        const shut = [...((p.shut as Area[] | undefined) ?? []), ...(offers.length ? [] : [p.area as Area])];
        enqueue(s, "job_area", { ...p, shut, area: undefined, offers: undefined, asked: undefined });
        return;
      }
      if (opt === "wait") {
        s.flags.searching = s.year + 1;
        bump(s, "skill", 1);
        log(s, "You keep looking for something better.", "neutral");
        return;
      }
      const of = offers[Number(opt.slice(1))];
      takeJob(s, of);
      log(s, `You start work as ${aTitle(of.title)} at ${of.employer}, on ${fmt(s, of.mult * W(s))} a year.`, "milestone");
    },
  },
  {
    id: "job_offer",
    tag: "career",
    core: true,
    cooldown: 2,
    chance: (s) =>
      s.job && !s.retired && s.age >= 22 && s.age <= 62
        ? (0.05 + s.stats.network / 800 + s.stats.skill / 1500) * clamp(1 + 3 * industryGrowth(s.country, s.year, jobIndustry(s), s.macroSeed), 0.3, 2)
        : 0,
    build: (s, c) => {
      const cur = s.job;
      if (!cur) return null; // asked for after a job was already lost
      // most moves are to another employer in the same line of work, sometimes a rung up
      let of: Offer | undefined;
      if (c.r.chance(0.7)) {
        const level = Math.min(4, cur.level + (c.r.chance(0.4) ? 1 : 0));
        const mult = Math.min(cur.mult * c.r.range(1.08, 1.2), Math.max(cur.mult, payCeiling(s, OCC[cur.occ])));
        of = { occ: cur.occ, title: titleAt(OCC[cur.occ], level), mult, employer: employerFor(cur.occ, c.r), level, industry: jobIndustry(s) };
      } else of = makeOffers(s, c.r, 1).find((x) => x.mult > cur.mult * 1.08);
      if (!of) return null;
      const raise = of.mult / cur.mult - 1;
      const who = `${of.employer[0].toUpperCase()}${of.employer.slice(1)}`;
      const [title, lead] = c.r.pick([
        ["A job offer", `${who} wants you as ${aTitle(of.title)}`],
        ["Headhunted", `${who} has had its eye on you, and wants you as ${aTitle(of.title)}`],
        ["An old colleague calls", `An old colleague, now at ${of.employer}, wants you there as ${aTitle(of.title)}`],
        ["A recruiter's message", `A recruiter has a post for ${aTitle(of.title)} at ${of.employer}`],
      ]);
      // after the first offer, what you can ask for depends on the offer and the times
      const seen = Number(s.flags["n:job_offer"] ?? 0);
      const ask =
        seen === 0
          ? o("haggle", "Negotiate for more", "Could go either way")
          : raise >= 0.25
            ? o("bonus", "Take it, if they add a signing bonus", "They might say no")
            : s.year >= 2010
              ? o("remote", "Take it, if you can work from home", "A little less pay, a lot more life")
              : o("haggle", "Negotiate for more", "Could go either way");
      return {
        title,
        body: `${lead}: ${fmt(s, of.mult * c.w)} a year (${signedPct(raise)}).`,
        options: [
          o("take", "Take it"),
          ask,
          o("counter", "Ask your boss to match it", "A raise, or a cold shoulder"),
          o("stay", seen > 0 && cur.years < 2 ? "Stay, you've only just started" : "Stay where you are"),
        ],
        payload: { of },
      };
    },
    resolve: (s, c, p, opt) => {
      const of = p.of as Offer;
      if (opt === "take") {
        takeJob(s, of);
        log(s, `You switch jobs: ${lc(of.title)} at ${of.employer}, on ${fmt(s, of.mult * W(s))} a year.`, "good");
      } else if (opt === "haggle") {
        const roll = c.r.next();
        if (roll < 0.55) {
          takeJob(s, { ...of, mult: of.mult * 1.1 });
          log(s, `You negotiate 10% more and take the job: ${lc(of.title)} at ${of.employer}, on ${fmt(s, of.mult * 1.1 * W(s))} a year.`, "good");
        } else if (roll < 0.8) {
          takeJob(s, of);
          log(s, `${upperFirst(of.employer)} won't budge on pay, but you take the job anyway: ${lc(of.title)}, on ${fmt(s, of.mult * W(s))} a year.`, "neutral");
        } else log(s, `You haggle, and ${of.employer} withdraws its offer.`, "bad");
      } else if (opt === "bonus") {
        const roll = c.r.next();
        if (roll < 0.6) {
          takeJob(s, of);
          const bonus = 0.2 * of.mult * W(s);
          invest(s, bonus);
          log(s, `You take the job at ${of.employer}, with a ${fmt(s, bonus)} signing bonus: ${lc(of.title)}, on ${fmt(s, of.mult * W(s))} a year.`, "good");
        } else if (roll < 0.85) {
          takeJob(s, of);
          log(s, `No signing bonus, but you take the job anyway: ${lc(of.title)} at ${of.employer}.`, "neutral");
        } else log(s, `You ask for a signing bonus, and ${of.employer} finds someone cheaper.`, "bad");
      } else if (opt === "remote") {
        takeJob(s, { ...of, mult: of.mult * 0.95 });
        bump(s, "happiness", 3);
        bump(s, "health", 1);
        log(s, `You switch jobs, and work from home: ${lc(of.title)} at ${of.employer}, on ${fmt(s, of.mult * 0.95 * W(s))} a year.`, "good");
      } else if (opt === "counter" && s.job) {
        const roll = c.r.next();
        if (roll < 0.45) {
          s.job.mult = Math.max(s.job.mult, Math.min(of.mult, s.job.mult * 1.1));
          log(s, `Offered a job at ${of.employer}, you ask your boss to match it. They match most of it to keep you.`, "good");
        } else if (roll < 0.85) log(s, `Offered a job at ${of.employer}, you ask your boss to match it. They wish you well, and by then the other job has gone.`, "neutral");
        else {
          bump(s, "network", -3);
          log(s, `Offered a job at ${of.employer}, you ask your boss to match it. They don't take it well.`, "bad");
        }
      }
    },
  },
  {
    id: "layoff",
    tag: "career",
    forced: true,
    chance: (s, c) => {
      if (!s.job || s.retired) return 0;
      const occ = OCC[s.job.occ];
      // the everyday risk, which a country's slump and a dying trade raise...
      const slump = c.e.recession ? 1 + 0.5 * occ.cyclical * Math.min(2, -c.e.realGrowth * 25) : 1;
      const fading = occ.fades && s.year > occ.fades ? Math.min(0.1, 0.01 * (s.year - occ.fades)) : 0;
      const everyday = (occ.layoff * slump + fading) * (s.job.years < 3 ? 1.1 : s.job.years >= 10 ? 0.8 : 1);
      // ...and the jobs an industry is shedding, cut newest first
      const shed = Math.max(0, -industryGrowth(s.country, s.year, jobIndustry(s), s.macroSeed)) * (s.job.years < 3 ? 1.8 : s.job.years >= 10 ? 0.5 : 1);
      const steady = Number(s.flags.steadyUntil ?? 0) >= s.year ? 0.5 : 1;
      return clamp((everyday + shed) * steady * (1.2 - s.stats.skill / 200) * (c.e.war > 100 ? 2 : 1), 0, 0.6);
    },
    build: (s, c) => {
      const sev = s.job!.formal && dev(s) >= 0.5 ? 0.25 * salary(s) : 0;
      const why = c.e.recession
        ? "The slump reaches your workplace."
        : c.r.pick([
            "Your employer is cutting staff.",
            "The company is restructuring, and your team is gone.",
            "Your employer goes bust.",
            s.year >= 1985 ? "Your work is moving to a cheaper country." : "The business loses its biggest customer.",
            s.year >= 1990 ? "New software does most of your job now." : "New machines do most of your job now.",
          ]);
      const before = Number(s.flags["n:layoff"] ?? 0);
      const sevLine = sev > 0 ? ` Severance: ${fmt(s, sev)}.` : "";
      // laid off in a bust: nobody in the field is hiring
      const ind = jobIndustry(s);
      const g = industryGrowth(s.country, s.year, ind, s.macroSeed);
      if (g <= -0.03) {
        return {
          title: c.r.pick([`Nobody in ${INDUSTRY_NAMES[ind]} is hiring`, "Laid off in a bust"]),
          body: `${why} You lose your job as ${aTitle(s.job!.title)}. Jobs in ${INDUSTRY_NAMES[ind]} here are down ${pct(-g, 0)} this year, and nobody in it is hiring.${sevLine}`,
          options: [
            o("outside", "Look for work outside your field", "Another line of work, starting lower"),
            o("wait", `Wait for ${INDUSTRY_NAMES[ind]} to recover`, "A year or more without pay"),
            o("study", "Retrain for a growing field", s.age > 45 ? undefined : "Back to school", s.age > 45 && "Too late for that"),
            o("freelance", "Freelance in your old line of work", "Some income, no security"),
          ],
          payload: { sev, ind },
        };
      }
      if (before === 0) {
        return {
          title: c.r.pick(["Laid off", "Out of a job", "The end of a job"]),
          body: `${why} You lose your job as ${aTitle(s.job!.title)}.${sevLine}`,
          options: [
            o("quick", "Take the first job you can find", "Lower pay"),
            o("search", "Search properly", "A year without pay, better offers"),
            o("study", "Go back to school", s.age > 45 ? undefined : "Retrain", s.age > 45 && "Too late for that"),
            o("biz", "Start a business", sev > 0 ? "Use the severance" : "Start small, with what you have"),
          ],
          payload: { sev },
        };
      }
      // laid off before: the choices are about not going through it again
      const safe = makeOffers(s, c.r, 6).find((x) => OCC[x.occ].layoff <= 0.01 && OCC[x.occ].formal);
      const safeMult = safe ? Math.min(safe.mult, s.job!.mult * 0.85) : 0;
      return {
        title: c.r.pick(["Laid off again", "Another layoff", "Here we go again"]),
        body: `${why} You lose your job as ${aTitle(s.job!.title)}, ${before === 1 ? "the second time this has happened to you" : `${before + 1} times now`}.${sevLine}`,
        options: [
          o("quick", "Take the first job you can find", "Lower pay"),
          o("safe", safe ? `Become ${aTitle(safe.title)}` : "Find something safer", safe ? `${fmt(s, safeMult * c.w)} a year, and jobs like it rarely go` : undefined, !safe && "Nothing safer is hiring people like you"),
          s.age >= 55
            ? o("early", s.age >= retirementAge(s) ? "Retire" : "Retire early", s.age >= retirementAge(s) ? "Your pension, starting now" : "A smaller pension, starting now")
            : o("study", "Retrain for a growing field", s.age > 45 ? undefined : "Back to school", s.age > 45 && "Too late for that"),
          before >= 2
            ? o("move", "Move to where the jobs are", `${fmt(s, 0.1 * c.w)} to move, and you start again socially`)
            : o("biz", "Work for yourself from now on", sev > 0 ? "Use the severance to start a business" : "Start a business, small"),
        ],
        payload: { sev, safe: safe ? { ...safe, mult: safeMult } : null },
      };
    },
    resolve: (s, c, p, opt) => {
      if (!s.job) return; // already gone, on a redundancy package
      const sev = Number(p.sev);
      const lastMult = s.job.mult;
      loseJob(s);
      if (sev > 0) invest(s, sev);
      bump(s, "happiness", -6);
      log(s, "You're out of work.", "bad");
      if (opt === "outside") {
        lookForWork(s, { title: "Outside your field", body: "Your old line of work isn't hiring.", shut: [AREA_OF[p.ind as Industry]] });
      } else if (opt === "wait") s.flags.searching = s.year + 1;
      else if (opt === "freelance") commit(s, { key: "freelance", label: "Freelance work", wage: 0.35 * lastMult, until: s.year + 1, happiness: -1 });
      else if (opt === "quick") {
        const offers = makeOffers(s, c.r, 3);
        const of = offers.sort((a, b) => Math.abs(a.mult - lastMult * 0.85) - Math.abs(b.mult - lastMult * 0.85))[0];
        if (of) {
          takeJob(s, { ...of, mult: Math.min(of.mult, lastMult * 0.9) });
          log(s, `You take the first job you can find: ${lc(of.title)} at ${of.employer}, on ${fmt(s, Math.min(of.mult, lastMult * 0.9) * W(s))} a year.`, "neutral");
        }
      } else if (opt === "safe" && p.safe) {
        const of = p.safe as Offer;
        takeJob(s, of);
        log(s, `You take a steadier job as ${aTitle(of.title)}, on ${fmt(s, of.mult * W(s))} a year.`, "neutral");
      } else if (opt === "move") {
        const of = makeOffers(s, c.r, 3)[0];
        pay(s, 0.1 * W(s));
        bump(s, "network", -6);
        bump(s, "happiness", -3);
        if (of) {
          takeJob(s, { ...of, mult: Math.min(of.mult, lastMult * 1.05) });
          log(s, `You move across the country for a job as ${aTitle(of.title)}, on ${fmt(s, Math.min(of.mult, lastMult * 1.05) * W(s))} a year.`, "milestone");
        }
      } else if (opt === "early") {
        const early = s.age < retirementAge(s);
        s.pension = pensionFor(s) * (early ? 0.8 : 1);
        s.retired = true;
        log(s, early ? `You retire early, at ${s.age}.` : `You retire at ${s.age}.`, "milestone");
      } else if (opt === "search") s.flags.searching = s.year + 1;
      else if (opt === "study") backToSchool(s);
      else enqueue(s, "start_business");
    },
  },
  {
    id: "promotion",
    tag: "career",
    core: true,
    cooldown: 3,
    chance: (s) =>
      s.job && s.job.years >= 3 && s.job.level < 4 && !s.retired && s.job.formal
        ? (0.06 + s.stats.skill / 900 + s.stats.network / 1200) * clamp(1 + 2 * industryGrowth(s.country, s.year, jobIndustry(s), s.macroSeed), 0.5, 1.6)
        : 0,
    build: (s, c) => {
      const j = s.job!;
      // each job climbs its own ladder, management rungs included; the corner office is for the top of a company's ladders
      const corporate = !["public", "health", "education"].includes(jobIndustry(s));
      const toExec = (j.occ === "manager" || (corporate && OCC[j.occ].ladder != null && j.level >= 3)) && s.stats.skill >= 75 && s.stats.network >= 60 && s.formalYears >= 12;
      const occ = OCC[j.occ];
      const ceiling = payCeiling(s, occ);
      if (!toExec && j.mult >= ceiling) return null;
      const base = { occ: j.occ, title: j.title, from: j.occ, since: s.year - j.years };
      const next = lc(titleAt(occ, j.level + 1));
      // the same work a rung higher: each offer in a job asks something different
      const stage = toExec ? 0 : Math.min(3, Number(s.flags["n:promotion"] ?? 0));
      if (stage === 1) {
        const mult = Math.min(ceiling, j.mult * c.r.range(1.06, 1.12));
        return {
          title: c.r.pick(["A senior role", "More responsibility"]),
          body: `They want you as ${aTitle(next)}: ${fmt(s, mult * c.w)} a year, and you'd answer for other people's work as well as your own.`,
          options: [
            o("yes", "Take it", `${signedPct(mult / j.mult - 1)} pay, longer hours`),
            o("flex", s.year >= 2005 ? "Take it, if you can work from home two days a week" : "Take it, if you can keep shorter hours", "Half the raise, more of your life"),
            o("train", "Ask for training instead of the raise", "Skills you can take anywhere"),
            o("no", "Decline", "Keep your evenings"),
          ],
          payload: { ...base, mult, stage },
        };
      }
      if (stage === 2) {
        const mult = Math.min(ceiling * 1.1, j.mult * c.r.range(1.15, 1.25));
        return {
          title: "Your boss is leaving",
          body: `Your boss is moving on, and the job is open: ${next}, at ${fmt(s, mult * c.w)} a year. A colleague you like wants it too.`,
          options: [o("apply", "Go for it", "You might get it. You might not"), o("back", "Back your colleague for it", "A friend in a high place"), o("stay", "Stay out of it")],
          payload: { ...base, mult, stage },
        };
      }
      if (stage === 3) {
        const mult = Math.min(ceiling * 1.15, j.mult * 1.2);
        return {
          title: "The top of the ladder",
          body: `They want you to run the whole department as ${next}: ${fmt(s, mult * c.w)} a year, and everything that goes wrong is yours.`,
          options: [
            o("run", "Take it", "The pay, and the pressure"),
            o("share", "Share it with a colleague", "A smaller raise, half the weight"),
            o("mentor", "Turn it down, and train the next one", "Respect, and your evenings"),
          ],
          payload: { ...base, mult, stage },
        };
      }
      const mult = toExec ? Math.max(j.mult * 1.4, 3.5) : Math.min(ceiling, j.mult * c.r.range(1.05, 1.12));
      const title = toExec ? "Executive" : j.title;
      const step = toExec ? `a job as ${aTitle(title)}` : `a step up, to ${next}`;
      const why = c.r.pick([
        `Your boss offers you ${step}`,
        `A senior colleague is leaving, and they want you to take over: ${step}`,
        `Head office has noticed your work. They offer you ${step}`,
        `After a strong year, you're offered ${step}`,
      ]);
      const raise = `${signedPct(mult / j.mult - 1)} pay`;
      return {
        title: toExec ? "The corner office" : c.r.pick(["A promotion", "A step up", "Moving up"]),
        body: `${why}: ${fmt(s, mult * c.w)} a year, longer hours.`,
        options: toExec
          ? [o("yes", "Take the corner office", raise), o("equity", "Take less salary, for shares in the company", "A tenth less pay, and a stake if it's ever sold"), o("no", "Decline", "Keep your life")]
          : [
              o("yes", "Accept", raise),
              o("more", "Accept, but ask for more", "Often works. Sometimes the job goes to someone else"),
              o("no", "Decline", "Keep your evenings"),
            ],
        payload: { mult, occ: toExec ? "executive" : j.occ, title, from: j.occ, since: s.year - j.years, stage },
      };
    },
    resolve: (s, c, p, opt) => {
      if (!s.job || s.job.occ !== p.from || s.year - s.job.years !== p.since) return; // you changed jobs in the meantime
      const job = s.job;
      if (opt === "no" || opt === "stay") return;
      let mult = Number(p.mult);
      if (opt === "train") {
        job.mult *= 1.02;
        bump(s, "skill", 6);
        log(s, "Offered a senior role, you take training instead of the raise.", "good");
        return;
      }
      if (opt === "back") {
        bump(s, "network", 6);
        if (c.r.chance(0.35)) job.mult *= 1.05;
        log(s, "Your boss's job goes to the colleague you backed, who remembers it.", "good");
        return;
      }
      if (opt === "mentor") {
        job.level = 4;
        bump(s, "network", 6);
        bump(s, "happiness", 3);
        log(s, "You turn down the top job and train the person who takes it.", "good");
        return;
      }
      if (opt === "apply" && !c.r.chance(0.55)) {
        bump(s, "happiness", -3);
        log(s, "You go for your boss's job, but it goes to your colleague.", "bad");
        return;
      }
      if (opt === "flex") {
        mult = job.mult + (mult - job.mult) / 2;
        bump(s, "happiness", 4);
        bump(s, "health", 2);
      }
      if (opt === "share") mult = job.mult * 1.08;
      if (opt === "run") commit(s, { key: "pressure", label: "Running the department", wage: 0, until: s.year + 4, needsJob: true, health: -1, happiness: -1 });
      if (opt === "equity") {
        mult *= 0.9;
        const st = makeStock(s, c.r, true);
        Object.assign(st, { name: "Your company", sector: "Your employer", value: W(s), cost: W(s), beta: 0.8, drift: 0.03, vol: 0.35, hazard: 0.02, exitYear: s.year + c.r.int(5, 8) });
        s.stocks.push(st);
      }
      if (opt === "more") {
        if (c.r.chance(0.25)) {
          bump(s, "happiness", -3);
          log(s, "You push too hard for more pay, and the promotion goes to someone else.", "bad");
          return;
        }
        if (c.r.chance(0.6)) mult *= 1.06;
      }
      const was = { mult: job.mult, title: job.title };
      job.mult = mult;
      job.level = opt === "run" || opt === "share" ? 4 : job.level + 1; // the top of the ladder is as high as this job goes
      if (p.occ === job.occ && OCC[job.occ].ladder) job.title = titleAt(OCC[job.occ], job.level);
      if (p.occ !== job.occ) {
        job.occ = String(p.occ);
        job.title = String(p.title);
        s.flags.pastJobs = `${s.flags.pastJobs ?? ""},${p.occ}`;
      }
      bump(s, "happiness", 3);
      const done: Record<string, string> = {
        equity: "You take the corner office, and shares instead of part of the salary",
        flex: `You take the senior role on your terms: ${lc(job.title)}`,
        apply: `You get your boss's job: ${lc(job.title)}`,
        run: `You take charge of the department as ${lc(job.title)}`,
        share: "You and a colleague run the department together",
      };
      const head = done[opt] ?? (job.title !== was.title ? `Promoted to ${lc(job.title)}` : `A step up as ${lc(job.title)}`);
      log(s, `${head}: ${fmt(s, job.mult * W(s))} a year (${signedPct(job.mult / was.mult - 1)}).`, "good");
    },
  },
  {
    id: "side_hustle",
    tag: "career",
    cooldown: 8,
    repeats: 0.6,
    chance: (s) => (s.job && s.age >= 20 && s.age <= 55 ? 0.04 : 0),
    build: (s, c) => {
      const pool = HUSTLES.filter((h) => h.ok(s));
      const picks = c.r.shuffle(pool).slice(0, 3);
      return {
        title: c.r.pick(["Extra money on the side", "Weekend work", "A second income?"]),
        body: "Your pay only goes so far. There's work going in the evenings and on weekends.",
        options: [...picks.map((h) => o(h.id, h.label(s), `About ${fmt(s, h.wage * c.w)} a year · ${h.hint}`)), o("no", "Keep your weekends")],
      };
    },
    resolve: (s, c, _p, opt) => {
      const h = HUSTLES.find((x) => x.id === opt);
      if (!h) return;
      commit(s, { key: "hustle", label: h.label(s), wage: h.wage, until: s.year + 3, health: h.health, happiness: h.happiness });
      if (c.r.chance(0.45)) followUp(s, "hustle_grows", 2, { id: h.id });
      if (h.skill) bump(s, "skill", h.skill);
      if (h.network) bump(s, "network", h.network);
      log(s, `On the side: ${h.label(s).toLowerCase()}.`, "money");
    },
  },
  {
    id: "burnout",
    tag: "life",
    cooldown: 5,
    chance: (s) => {
      const stressed = (s.job && OCC[s.job.occ].stress >= 6) || s.business;
      return stressed && s.stats.health < referenceHealth(s.age) - 3 ? 0.12 : 0;
    },
    build: () => ({
      title: "Running on empty",
      body: "You can't remember the last time you slept well. Something has to give.",
      options: [
        o("break", "Take three months off", "Lose a quarter of this year's pay"),
        o("part", "Go part-time for two years", "A third less pay, your evenings back"),
        o("push", "Push through", "Health takes the hit"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "break") {
        s.flags.incomeCut = 0.25;
        bump(s, "health", 8);
        bump(s, "happiness", 5);
      } else if (opt === "part" && s.job) {
        commit(s, { key: "parttime", label: "Working part-time", wage: -0.33 * s.job.mult, until: s.year + 2, needsJob: true, health: 3, happiness: 2 });
        log(s, "Burnt out, you go part-time for two years.", "neutral");
      } else bump(s, "health", -7);
    },
  },
  {
    id: "retire",
    tag: "career",
    forced: true,
    chance: (s) => {
      if (s.retired || (!s.job && !s.business)) return 0;
      if (s.age >= retirementAge(s)) return s.flags.askedRetire === s.year - 1 ? 0.5 : 1;
      const fi = liquid(s) * 0.04 + rentIncome(s) > spendingEstimate(s);
      return s.age >= 45 && fi && !s.flags.fiAsked ? 1 : 0;
    },
    build: (s) => {
      const early = s.age < retirementAge(s);
      if (early) s.flags.fiAsked = true;
      s.flags.askedRetire = s.year;
      return {
        title: early ? "You could stop" : "Retirement age",
        body: early
          ? `Your savings could cover your spending for good. You're ${s.age}.`
          : `You're ${s.age}. ${pensionFor(s) > 0 ? `Your pension would be about ${fmt(s, pensionFor(s) * W(s))} a year.` : "There's no pension waiting for you."}`,
        options: [
          o("retire", early ? "Retire early" : "Retire"),
          o("part", "Work part-time", "Half the pay, half the hours", (!s.job || Boolean(s.flags.partTime)) && "You're not in a job you can cut back"),
          o("work", "Keep working"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (opt === "part" && s.job) {
        s.job.mult *= 0.5;
        s.flags.partTime = true;
        bump(s, "happiness", 3);
        log(s, "You go part-time instead of retiring.", "milestone");
        return;
      }
      if (opt !== "retire") return;
      s.pension = pensionFor(s);
      loseJob(s);
      if (s.business) s.business.forSale = true;
      s.retired = true;
      bump(s, "happiness", 5);
      log(s, `You retire at ${s.age}.`, "milestone");
    },
  },
  // ------------------------------------------------------------- money
  {
    id: "first_savings",
    tag: "money",
    forced: true,
    once: true,
    chance: (s, c) => (adult(s) && s.age >= 18 && liquid(s) >= 0.4 * c.w ? 1 : 0),
    build: (s) => {
      const a = s.access;
      const local = country(s.country).cur;
      const options = [
        o("bank", a.bank ? "Keep it in the bank" : "Keep it at home", a.bank ? `Earns ${pct(ec(s).dep, 1)} interest` : "No bank will take you yet"),
        o("index", "A local stock index fund", "Rides the national market", !a.localEq && (country(s.country).mkt == null || s.year < (country(s.country).mkt ?? 9999) ? "No stock market here yet" : "You can't access the stock market")),
        o("global", "A global index fund", "Owns the world, priced in dollars", !a.globalEq && "Not available to you"),
        o("gold", "Gold", "The old reliable"),
      ];
      if (local !== "USD") options.push(o("usd", "US dollars", `Protection if the ${local} falls`));
      options.push(o("mix", "A bit of everything"));
      return {
        title: "Your first savings",
        body: `You've put aside ${fmt(s, liquid(s))}. Where should your money live? (You can change this any time.)`,
        options,
      };
    },
    resolve: (s, _c, _p, opt) => {
      const map: Record<string, Partial<Allocation>> = {
        bank: { cash: 1 },
        index: { localEq: 0.8, cash: 0.2 },
        global: { globalEq: 0.6, localEq: 0.2, cash: 0.2 },
        gold: { gold: 0.6, cash: 0.4 },
        usd: { usd: 0.7, cash: 0.3 },
        mix: { cash: 0.25, bonds: 0.15, localEq: 0.25, globalEq: 0.15, gold: 0.1, usd: 0.1 },
      };
      setAllocation(s, map[opt]);
      rebalance(s);
      const where: Record<string, string> = {
        bank: s.access.bank ? "in the bank" : "at home",
        index: "into a local stock index fund",
        global: "into a global index fund",
        gold: "into gold",
        usd: "into US dollars",
        mix: "into a bit of everything",
      };
      log(s, `You put your first savings, ${fmt(s, liquid(s))}, ${where[opt]}.`, "money");
    },
  },
  {
    id: "crash_reaction",
    tag: "market",
    forced: true,
    chance: (s) => {
      const eqLoss = Number(s.flags.lastEqReal ?? 0);
      const cryptoLoss = Number(s.flags.lastCrypto ?? 0);
      const l = liquid(s);
      if (l <= 0) return 0;
      if (eqLoss < -0.2 && equityShare(s) >= 0.25) return 1;
      if (cryptoLoss < -0.5 && s.holdings.crypto / l >= 0.15) return 1;
      return 0;
    },
    build: (s, c) => {
      const eqLoss = Number(s.flags.lastEqReal ?? 0);
      const crypto = eqLoss > -0.2;
      const loss = crypto ? Number(s.flags.lastCrypto) : eqLoss;
      const what = crypto ? "crypto" : "stocks";
      const seen = Number(s.flags["n:crash_reaction"] ?? 0);
      const again = s.flags.crashYear === s.year - 1;
      const last = String(s.flags.crashLast ?? "");
      const title = again
        ? crypto ? "Crypto falls again" : "Down again"
        : seen === 0
          ? crypto ? "Crypto crash" : "The market crashed"
          : c.r.pick(crypto ? ["Crypto crash", "Coins in free fall"] : ["Another crash", "Red on every screen", "Panic selling", "The market is falling"]);
      const before = { sell: "Last time you sold near the bottom.", half: "Last time you sold half.", hold: "Last time you held on.", buy: "Last time you bought more." }[last] ?? "";
      const crowd = c.r.pick(["Everyone around you is selling.", "The news talks of nothing else.", "Friends keep asking what you're doing.", "The headlines say this time is different."]);
      const nth = ["", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"][seen];
      return {
        title,
        body: [
          `Last year your ${what} lost ${pct(-loss)} after inflation.`,
          again ? "It's the second bad year in a row." : nth ? `It's the ${nth} crash you've lived through.` : seen >= 10 ? "You've lost count of the crashes you've lived through." : "",
          before,
          crowd,
        ].filter(Boolean).join(" "),
        options: [o("sell", "Sell everything", "Stop the bleeding"), o("half", "Sell half", "Sleep a little better"), o("hold", "Hold on", "Wait it out"), o("buy", "Buy more", "Everything is on sale")],
        payload: { crypto },
      };
    },
    resolve: (s, _c, p, opt) => {
      const keys: AssetKey[] = p.crypto ? ["crypto"] : ["localEq", "globalEq"];
      s.flags.crashYear = s.year;
      s.flags.crashLast = opt;
      if (opt === "sell" || opt === "half") {
        const share = opt === "sell" ? 1 : 0.5;
        move(s, keys, "cash", share);
        if (!p.crypto) for (const st of s.stocks.filter((x) => !x.illiquid)) {
          s.holdings.cash += st.value * share;
          st.value *= 1 - share;
          if (share === 1) st.alive = false;
        }
        s.stocks = s.stocks.filter((x) => x.alive);
        if (opt === "sell") {
          s.counters.soldInCrash++;
          log(s, `${p.crypto ? "Crypto crashes" : "Stocks crash"}, and you sell near the bottom. At least you can sleep.`, "money");
        } else log(s, `${p.crypto ? "Crypto crashes" : "Stocks crash"}. You sell half and keep the rest riding.`, "money");
      } else if (opt === "hold") {
        s.counters.heldThroughCrash++;
        log(s, `${p.crypto ? "Crypto crashes" : "Stocks crash"}. You hold on and try not to look.`, "money");
      } else {
        const target = p.crypto ? "crypto" : s.access.localEq ? "localEq" : "globalEq";
        move(s, ["cash", "bonds"], target, 0.5);
        s.counters.heldThroughCrash++;
        log(s, `${p.crypto ? "Crypto crashes" : "Stocks crash"}, and you buy while everyone else is selling.`, "money");
      }
    },
  },
  {
    id: "bubble",
    tag: "market",
    cooldown: 4,
    repeats: 0.6,
    chance: (s) => {
      if (!adult(s) || liquid(s) < W(s) * 0.5) return 0;
      const eqHot = Number(s.flags.lastEqReal ?? 0) > 0.2 && Number(s.flags.prevEqReal ?? 0) > 0.15 && s.access.localEq;
      const cryptoHot = Number(s.flags.lastCrypto ?? 0) > 1 && s.access.crypto;
      return eqHot || cryptoHot ? 0.5 : 0;
    },
    build: (s, c) => {
      const cryptoHot = Number(s.flags.lastCrypto ?? 0) > 1 && s.access.crypto;
      const asset: AssetKey = cryptoHot ? "crypto" : "localEq";
      const gain = cryptoHot ? Number(s.flags.lastCrypto) : Number(s.flags.lastEqReal);
      const last = s.flags.boomLast ? String(s.flags.boomLast) : null;
      const did: Record<string, string> = {
        allin: "Last time, you went all in.",
        trim: "Last time, you took some profits.",
        steady: "Last time, you stayed the course.",
        out: "Last time, you sold everything and waited.",
      };
      return {
        title: last ? c.r.pick(["Another boom", "Here we go again"]) : cryptoHot ? "Crypto fever" : "Everyone is getting rich",
        body: `${
          cryptoHot
            ? `Bitcoin rose ${pct(gain)} last year. A coworker just quit to trade full time.`
            : `The stock market is up ${pct(gain)} after inflation last year, and the year before. Your barber gives you stock tips.`
        }${last ? ` ${did[last] ?? ""}` : ""}`,
        options: [
          o("allin", "Go all in", "80% of your savings"),
          o("trim", "Take some profits"),
          ...(last ? [o("out", "Sell everything and wait for the crash", "If it comes")] : []),
          o("steady", "Stay the course"),
        ],
        payload: { asset },
      };
    },
    resolve: (s, _c, p, opt) => {
      const asset = p.asset as AssetKey;
      s.flags.boomLast = opt;
      if (opt === "out") {
        move(s, asset === "crypto" ? ["crypto"] : ["localEq", "globalEq"], "cash", 1);
        log(s, `${p.asset === "crypto" ? "Crypto is soaring" : "Shares are soaring"}. You sell everything and sit in cash, waiting for the crash.`, "money");
      } else if (opt === "allin") {
        const others = ASSET_KEYS.filter((k) => k !== asset);
        move(s, others, asset, 0.8);
        log(s, `${p.asset === "crypto" ? "Crypto is soaring" : "Shares are soaring"}, and you go all in. It feels amazing.`, "money");
      } else if (opt === "trim" && s.holdings[asset] > 0) {
        s.holdings.cash += s.holdings[asset] * 0.4;
        s.holdings[asset] *= 0.6;
        syncAllocation(s);
        log(s, `${p.asset === "crypto" ? "Crypto is soaring" : "Shares are soaring"}. You take some chips off the table.`, "money");
      }
    },
  },
  {
    id: "stock_tip",
    tag: "market",
    cooldown: 3,
    repeats: 0.5,
    chance: (s, c) => (adult(s) && s.access.localEq && liquid(s) >= 0.5 * c.w ? 0.07 : 0),
    build: (s, c) => {
      const st = makeStock(s, c.r);
      const who = c.r.pick(["A colleague", "Your brother-in-law", "A man at the gym", "Your barber", "A financial columnist", "An old school friend"]);
      return {
        title: c.r.pick([`A hot tip: ${st.name}`, `Everyone's talking about ${st.name}`, `${st.name} is going to the moon`]),
        body: `${who} swears by it. ${st.sector} company. "${st.pitch}"`,
        options: [o("small", "Invest 10% of your savings", fmt(s, liquid(s) * 0.1)), o("big", "Invest 30%", fmt(s, liquid(s) * 0.3)), o("pass", "Pass")],
        payload: { st },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "pass") return;
      const st = { ...(p.st as Record<string, unknown>) } as unknown as Parameters<typeof buyStock>[1];
      const amt = liquid(s) * (opt === "big" ? 0.3 : 0.1);
      if (buyStock(s, st, amt)) log(s, `You buy ${fmt(s, amt)} of ${st.name}.`, "money");
    },
  },
  {
    id: "ponzi",
    tag: "market",
    cooldown: 6,
    repeats: 0.5,
    chance: (s, c) => {
      if (!adult(s) || liquid(s) < 0.3 * c.w || s.flags.ponziEnd) return 0;
      const wave = PONZI_WAVES.some((w) => w.iso === s.country && s.year >= w.from && s.year <= w.to);
      return 0.01 + (wave ? 0.4 : 0);
    },
    build: (s) => {
      const wave = PONZI_WAVES.find((w) => w.iso === s.country && s.year >= w.from && s.year <= w.to);
      return {
        title: "A guaranteed return",
        body: wave ? wave.text : "A smooth-talking acquaintance offers an investment club paying 5% a month, guaranteed. Early members swear by it.",
        options: [o("some", "Put in 10%", fmt(s, liquid(s) * 0.1)), o("lots", "Put in half", fmt(s, liquid(s) * 0.5)), o("no", "Walk away")],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "no") return;
      const amt = raiseCash(s, liquid(s) * (opt === "lots" ? 0.5 : 0.1));
      s.flags.ponziAmt = amt;
      s.flags.ponziEnd = s.year + c.r.int(1, 3);
      if (Number(s.flags.ponziEnd) > s.year + 1) followUp(s, "ponzi_more", 1);
      log(s, `You hand over ${fmt(s, amt)}.`, "money");
    },
  },
  {
    id: "lottery",
    tag: "money",
    cooldown: 6,
    repeats: 0.4,
    chance: (s) => (adult(s) ? 0.03 : 0),
    build: (s, c) => ({
      ...c.r.pick([
        { title: "The jackpot is enormous", body: "Everyone at work is buying tickets this week." },
        { title: "The office syndicate", body: "Your colleagues are pooling money for the big draw." },
        { title: "A rollover week", body: "Nobody has won for weeks. The queue at the corner shop is out the door." },
      ]),
      options: [o("one", "Buy a ticket", fmt(s, 0.0005 * c.w)), o("many", "Buy a hundred", fmt(s, 0.03 * c.w)), o("no", "Skip it")],
    }),
    resolve: (s, c, _p, opt) => {
      if (opt === "no") return;
      const cost = (opt === "many" ? 0.03 : 0.0005) * W(s);
      pay(s, cost);
      const tickets = opt === "many" ? 100 : 1;
      if (c.r.chance(tickets * 2e-7)) {
        const prize = 200 * W(s);
        invest(s, prize);
        log(s, `You win the jackpot: ${fmt(s, prize)}!`, "good");
      } else if (c.r.chance(0.02 * tickets ** 0.5)) {
        invest(s, cost * 5);
        log(s, `A small prize: ${fmt(s, cost * 5)}.`, "good");
      } else log(s, "Your lottery ticket: not even close.", "neutral");
    },
  },
  {
    id: "inflation_spike",
    tag: "market",
    forced: true,
    cooldown: 2,
    chance: (s, c) => (adult(s) && c.e.infl > 0.25 && s.holdings.cash + s.cashHome >= 0.3 * c.w ? 1 : 0),
    build: (s, c) => ({
      title: "Your cash is melting",
      body: `Prices are rising ${pct(c.e.infl)} a year. Money in the bank pays ${pct(c.e.dep)}.`,
      options: [o("usd", "Swap most of it for US dollars", s.country === "USA" ? undefined : `Black-market premium where controls apply`), o("gold", "Buy gold"), o("stay", "Keep it as it is")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "stay") return;
      if (s.cashHome > 0) {
        s.holdings.cash += s.cashHome;
        s.cashHome = 0;
      }
      move(s, ["cash"], opt === "usd" ? "usd" : "gold", 0.8);
      log(s, opt === "usd" ? "You turn your savings into dollars." : "You buy gold.", "money");
    },
  },
  {
    id: "bank_run",
    tag: "market",
    forced: true,
    once: false,
    chance: (s, c) => (c.e.bankCrisis && s.access.bank && s.holdings.cash >= 0.3 * c.w ? 1 : 0),
    build: (s) => ({
      title: "Are the banks safe?",
      body: "There are queues outside the banks. People say deposits could be frozen.",
      options: [
        o("withdraw", "Take your cash out", "Keep it at home — no interest, some risk"),
        o("dollars", "Change it into US dollars", "If the banks fall, the currency may too", s.country === "USA" && "You already hold dollars"),
        o("keep", "Leave it in the bank"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "dollars") {
        move(s, ["cash"], "usd", 1);
        log(s, "Fearing for the banks, you swap your savings for dollars.", "money");
      }
      if (opt === "withdraw") {
        s.cashHome += s.holdings.cash;
        s.holdings.cash = 0;
        s.flags.withdrew = s.year;
        log(s, "Fearing for the banks, you withdraw your savings and hide them at home.", "money");
      }
    },
  },
  {
    id: "home_buy",
    tag: "money",
    core: true,
    cooldown: 3,
    chance: (s) => {
      if (!adult(s) || s.age < 24 || s.age > 62 || s.properties.some((p) => p.kind === "home")) return 0;
      return mortgageQuote(s, homePrice(s)).ok ? 0.25 : 0;
    },
    build: (s, c) => {
      const price = homePrice(s) * c.r.range(0.75, 1.25);
      const q = mortgageQuote(s, price);
      if (!q.ok) return null;
      return {
        title: "A place of your own?",
        body: `A ${s.kids.length ? "house" : "flat"} you like is for sale for ${fmt(s, price)}. ${q.loan > 0 ? `With ${fmt(s, q.down)} down, the mortgage is ${fmt(s, q.payment)} a year at ${pct(mortgageRate(s), 1)}.` : "No bank will lend here — it's cash only."}`,
        options: [o("home", "Buy it and move in", "No more rent"), o("rent", "Buy it to rent out", `Rent ~${fmt(s, price * c.e.rentYield)}/yr`), o("no", "Keep renting")],
        payload: { price },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "no") return;
      if (buyProperty(s, opt === "home" ? "home" : "rental", Number(p.price))) {
        if (opt === "home") s.livingWithParents = false;
        else watchRental(s, c.r);
        log(s, opt === "home" ? `You buy a home for ${fmt(s, Number(p.price))}.` : `You buy a rental property for ${fmt(s, Number(p.price))}.`, "milestone");
      }
    },
  },
  {
    id: "angel",
    tag: "market",
    cooldown: 5,
    chance: (s, c) => (s.stats.network >= 45 && liquid(s) >= 2 * c.w && s.age >= 28 && s.age <= 65 ? 0.05 : 0),
    build: (s, c) => {
      const st = makeStock(s, c.r, true);
      return {
        title: "A startup is raising money",
        body: `A former colleague is building ${st.name}. They're asking friends to invest. Most startups fail; a few return 100×.`,
        options: [o("small", "Invest", fmt(s, 0.5 * c.w)), o("big", "Invest big", fmt(s, 2 * c.w)), o("no", "Pass")],
        payload: { st },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "no") return;
      const st = { ...(p.st as Record<string, unknown>) } as unknown as Parameters<typeof buyStock>[1];
      const amt = (opt === "big" ? 2 : 0.5) * W(s);
      if (buyStock(s, st, amt)) log(s, `You invest ${fmt(s, amt)} in ${st.name}.`, "money");
    },
  },
  {
    id: "crypto_discovery",
    tag: "market",
    once: true,
    forced: true,
    chance: (s) => (s.year >= 2011 && s.year <= 2013 && s.age >= 15 && s.age <= 65 && s.access.crypto ? 0.45 : 0),
    build: (s, c) => ({
      title: "Magic internet money",
      body: `An online forum is buzzing about Bitcoin, a digital currency trading at about ${fmtUsd(c.prev.btc ?? 1)}. Most people think it's a joke.`,
      options: [o("little", "Buy a little", fmt(s, Math.max(0.02 * c.w, liquid(s) * 0.05))), o("lot", "Buy a lot", fmt(s, liquid(s) * 0.25)), o("no", "Ignore it")],
    }),
    resolve: (s, c, _p, opt) => {
      s.flags.cryptoSeen = true;
      if (opt === "no") return;
      const amt = opt === "lot" ? liquid(s) * 0.25 : Math.min(liquid(s), Math.max(0.02 * c.w, liquid(s) * 0.05));
      const got = raiseCash(s, amt);
      s.holdings.crypto += got * 0.99;
      log(s, `You buy ${fmt(s, got)} of bitcoin.`, "money");
      enqueue(s, "crypto_custody");
    },
  },
  {
    id: "crypto_later",
    tag: "market",
    cooldown: 4,
    chance: (s) => (s.year >= 2014 && !s.flags.cryptoSeen && s.access.crypto && s.age >= 18 && s.age <= 65 && liquid(s) > 0 ? 0.06 : 0),
    build: (s, c) => ({
      title: "Bitcoin again",
      body: `Bitcoin is at ${fmtUsd(c.prev.btc ?? 1)}. Your nephew says it's going to the moon.`,
      options: [o("buy", "Buy some", fmt(s, liquid(s) * 0.05)), o("lots", "Bet big", fmt(s, liquid(s) * 0.2)), o("no", "Pass")],
    }),
    resolve: (s, _c, _p, opt) => {
      s.flags.cryptoSeen = true;
      if (opt !== "buy" && opt !== "lots") return;
      const got = raiseCash(s, liquid(s) * (opt === "lots" ? 0.2 : 0.05));
      s.holdings.crypto += got * 0.99;
      log(s, `You buy ${fmt(s, got)} of bitcoin.`, "money");
      enqueue(s, "crypto_custody");
    },
  },
  {
    id: "crypto_custody",
    tag: "market",
    once: true,
    build: () => ({
      title: "Where do you keep your coins?",
      body: "You can leave them on the exchange, or move them to a wallet only you control.",
      options: [
        o("exchange", "Leave them on the exchange", "Easy. You trust them."),
        o("self", "Your own wallet", "Lose the key, lose the coins"),
        o("backup", "Your own wallet, with the recovery words in a safe", "A bit of effort, far less risk"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      s.cryptoCustody = opt === "exchange" ? "exchange" : "self";
      if (opt === "backup") s.flags.walletBackup = true;
    },
  },
  {
    id: "debt_crisis",
    tag: "money",
    forced: true,
    cooldown: 3,
    chance: (s, c) => (s.consumerDebt > 2.5 * c.w && liquid(s) < s.consumerDebt * 0.2 ? 1 : 0),
    build: (s, c) => {
      const legal = dev(s) >= 0.5;
      const family = (s.parents.alive[0] || s.parents.alive[1]) && s.parents.wealthMult > 1;
      const last = s.flags.debtLast ? { opt: String(s.flags.debtLast), year: Number(s.flags.debtYear) } : null;
      const home = s.properties.find((x) => x.kind === "home");
      const tooSoon = last?.opt === "bankrupt" && s.year - last.year < 8;
      const before: Record<string, string> = {
        bankrupt: `You went bankrupt in ${last?.year}.`,
        family: `Your family bailed you out in ${last?.year}.`,
        plan: `You agreed a repayment plan in ${last?.year}.`,
        pay: `You've been struggling since ${last?.year}.`,
        home: `You sold your home to clear your debts in ${last?.year}.`,
      };
      return {
        title: last ? c.r.pick(["Drowning again", "Back in the red"]) : "Drowning in debt",
        body: `You owe ${fmt(s, s.consumerDebt)} at ${pct(consumerRate(s))} interest. ${moneyYears(s, s.consumerDebt)}.${last ? ` ${before[last.opt] ?? ""}` : ""}`,
        options: [
          o("bankrupt", legal ? "Declare bankruptcy" : "Default and disappear for a while", legal ? "Debts wiped, credit locked for 7 years" : "The lenders won't forget", tooSoon && "Too soon after your last bankruptcy"),
          o("family", last?.opt === "family" ? "Ask your family again" : "Ask your family for help", last?.opt === "family" ? "They helped once. They may not again" : undefined, !family && "They can't help"),
          ...(last && home ? [o("home", "Sell your home to clear it", "Debt-free, and renting")] : []),
          o("plan", "Agree a repayment plan", "A fifth written off, credit locked for 3 years"),
          o("pay", "Keep paying"),
        ],
        payload: { again: last?.opt === "family" },
      };
    },
    resolve: (s, c, p, opt) => {
      s.flags.debtLast = opt;
      s.flags.debtYear = s.year;
      if (opt === "family" && p.again && c.r.chance(0.5)) {
        bump(s, "network", -4);
        log(s, "Drowning in debt, you ask your family for help again. They say no this time.", "bad");
        return;
      }
      if (opt === "home") {
        const home = s.properties.find((x) => x.kind === "home");
        if (home) sellProperty(s, home.id);
        s.consumerDebt -= raiseCash(s, s.consumerDebt);
        bump(s, "happiness", -6);
        log(s, "You sell your home to clear your debts.", "bad");
        return;
      }
      if (opt === "bankrupt") {
        const legal = dev(s) >= 0.5;
        liquidateDesk(s, "The trading account is closed in the bankruptcy");
        const seized = raiseCash(s, Math.max(0, liquid(s) - 0.3 * W(s)));
        s.consumerDebt = legal ? 0 : Math.max(0, s.consumerDebt - seized) * 0.5;
        s.creditLockUntil = s.year + 7;
        s.counters.bankruptcies++;
        bump(s, "happiness", -15);
        bump(s, "network", legal ? -5 : -12);
        log(s, legal ? "You declare bankruptcy." : "You default on your lenders.", "bad");
      } else if (opt === "plan") {
        s.consumerDebt *= 0.8;
        s.creditLockUntil = s.year + 3;
        bump(s, "happiness", -5);
        log(s, "You agree a repayment plan with your lenders.", "neutral");
      } else if (opt === "family") {
        const help = s.consumerDebt * 0.5;
        s.consumerDebt -= help;
        s.parents.wealthMult = Math.max(0, s.parents.wealthMult - help / W(s));
        bump(s, "network", -4);
        log(s, `Your family pays off ${fmt(s, help)} of your debts.`, "neutral");
      }
    },
  },
  // ------------------------------------------------------------- family
  {
    id: "romance",
    tag: "life",
    core: true,
    cooldown: 2,
    chance: (s) => (!s.partner && !s.dating && s.age >= 18 && s.age <= 55 ? (s.age < 30 ? 0.13 : s.age < 40 ? 0.07 : 0.03) : 0),
    build: (s, c, p) => {
      // someone from before, or someone new from wherever your choices have put you
      const su = (p.suitor as Suitor | undefined) ?? drawSuitor(s, givenName(partnerNames(s), partnerOf(s), c.r), c.r);
      const again = Boolean(s.flags.wasMarried);
      const back = Boolean(p.back);
      return {
        title: back ? `${su.name} again` : again ? c.r.pick(["Love, again?", "A second chance"]) : c.r.pick(["Someone new", "A spark", "A first date"]),
        body: back
          ? `Years after you turned them down, you run into ${su.name}. Still single, and still glad to see you. ${describe(su)}`
          : `You meet ${su.name} ${metText(su.met, c.r)}. There's a spark. ${describe(su)}${again ? " After last time, you're more careful." : ""}`,
        options: [
          o("yes", "See where it goes"),
          o("slow", "Keep it slow", "No rush: you'll learn more about them before deciding"),
          ...(again ? [o("prenup", "See where it goes, but with a prenup if it gets serious", "Protects what you have. Not very romantic")] : []),
          o("no", back ? "Let it be" : "Not now — focus on yourself"),
        ],
        payload: { name: su.name, suitor: su },
      };
    },
    resolve: (s, c, p, opt) => {
      const su = p.suitor as Suitor | undefined;
      if (opt === "yes" || opt === "slow" || opt === "prenup") {
        if (opt === "prenup") s.flags.prenup = true;
        else delete s.flags.prenup;
        s.dating = true;
        s.suitor = su ?? null;
        s.flags.datingName = String(p.name);
        s.flags.datingSince = s.year;
        s.flags.datingSlow = opt === "slow";
        bump(s, "happiness", 4);
      } else if (su && !p.back && su.traits.warmth > 0.2 && c.r.chance(0.35)) {
        // the one that got away can come back
        followUp(s, "romance_back", c.r.int(4, 10), { suitor: su });
      }
    },
  },
  {
    id: "romance_back",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      if (s.partner || s.dating || s.age > 60) return null;
      const su = { ...(p.suitor as Suitor) };
      su.mult *= Math.exp(0.02 * 6 * (1 + su.traits.ambition)); // their career went on without you
      return EVENT_MAP.romance.build(s, c, { suitor: su, back: true });
    },
    resolve: (s, c, p, opt) => EVENT_MAP.romance.resolve(s, c, { ...p, back: true }, opt),
  },
  {
    id: "wedding",
    tag: "life",
    forced: true,
    chance: (s) => (s.dating && s.year - Number(s.flags.datingSince ?? s.year) >= (s.flags.datingSlow ? 3 : 1) ? 0.5 : 0),
    build: (s, c) => {
      const name = String(s.flags.datingName);
      const su = s.suitor;
      let learned = "";
      if (su) {
        const years = s.year - Number(s.flags.datingSince ?? s.year);
        const got = learnMore(su, years, Boolean(s.flags.datingSlow), c.r);
        if (got.length) {
          const list = got.map((k) => traitText(su.traits, k) + (k === "debt" && su.traits.debt > 0 ? ` (about ${fmt(s, su.traits.debt * c.w)})` : ""));
          learned = ` ${years >= 2 ? `After ${years} years together` : "Over the year"} you've learned that ${name} ${andList(list)}.`;
        }
      }
      return {
        title: "Marriage?",
        body: `${name} wants to get married.${learned}${s.flags.prenup ? " You'll both sign a prenup first." : ""}`,
        options: [
          o("small", "A small wedding", fmt(s, 0.25 * c.w)),
          o("big", "A big wedding", `${fmt(s, 1.2 * c.w)} — the whole town comes`),
          o("wait", "Not ready yet"),
          o("end", "End it", "Better now than later"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "end" || (opt === "wait" && c.r.chance(0.3))) {
        s.dating = false;
        s.suitor = null;
        bump(s, "happiness", opt === "end" ? -4 : -8);
        log(s, opt === "end" ? `You and ${s.flags.datingName} break up.` : `${s.flags.datingName} leaves.`, "bad");
        return;
      }
      if (opt === "wait") return;
      pay(s, (opt === "big" ? 1.2 : 0.25) * W(s));
      // lives from before the people you meet had traits: meet them now
      const su = s.suitor ?? drawSuitor(s, String(s.flags.datingName), c.r);
      const region = country(s.country).r;
      const partnerFemale = partnerOf(s) === "F";
      const lfp = partnerFemale ? (region === "MEA" || region === "SAS" ? 0.3 : 0.7) : 0.9;
      s.partner = toPartner(s, su, c.r.chance(lfp + 0.15 * su.traits.ambition));
      s.marriages = [...(s.marriages ?? []), su.name];
      s.dating = false;
      s.suitor = null;
      delete s.flags.datingSlow;
      s.flags.wasMarried = true;
      s.livingWithParents = false;
      bump(s, "happiness", opt === "big" ? 9 : 6);
      if (opt === "big") bump(s, "network", 5);
      log(s, `You marry ${s.partner.name}.`, "milestone");
      // what you didn't know comes out after the wedding
      const t = su.traits;
      if (t.debt > 0 && !su.known.includes("debt")) followUp(s, "partner_debt", c.r.int(1, 3), { debt: t.debt });
      if (t.family === "wealthy" && c.r.chance(0.6)) followUp(s, "inlaws", c.r.int(1, 6), { kind: "gift" });
      if (t.family === "struggling" && c.r.chance(0.7)) followUp(s, "inlaws", c.r.int(2, 12), { kind: "need" });
      if (t.frail) followUp(s, "partner_ill", c.r.int(4, 25));
      if (t.ambition > 0.5 && c.r.chance(0.5)) followUp(s, "partner_career", c.r.int(3, 10));
    },
  },
  {
    id: "partner_debt",
    tag: "money",
    followUp: true,
    build: (s, c, p) => {
      if (!s.partner) return null;
      const debt = Number(p.debt) * c.w;
      return {
        title: "What they didn't tell you",
        body: `A letter from a debt collector: ${s.partner.name} owes ${fmt(s, debt)} from before you met, and never said.`,
        options: [
          o("pay", "Pay it off together", fmt(s, debt)),
          o("theirs", "Their debt, their problem", "They pay it from their wages for years; it'll sour things"),
          o("leave", "This is a deal-breaker", "Divorce"),
        ],
        payload: { debt },
      };
    },
    resolve: (s, _c, p, opt) => {
      const debt = Number(p.debt);
      if (opt === "pay") {
        pay(s, debt);
        bump(s, "happiness", -3);
        log(s, `You clear ${s.partner!.name}'s old debts.`, "bad");
      } else if (opt === "theirs") {
        s.partner!.mult *= 0.85;
        if (s.partner!.traits) s.partner!.traits.warmth = clamp(s.partner!.traits.warmth - 0.3, -1, 1);
        bump(s, "happiness", -4);
        log(s, `${s.partner!.name} pays off their debts on their own. Things are cooler between you.`, "neutral");
      } else enqueue(s, "divorce", { why: "debt" });
    },
  },
  {
    id: "inlaws",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      if (!s.partner) return null;
      const n = s.partner.name;
      if (p.kind === "gift") {
        const gift = c.r.range(1, 4) * c.w;
        return {
          title: "Family money",
          body: `${n}'s parents are well off, and they want to help: ${fmt(s, gift)}, for a home or whatever you need.`,
          options: [o("take", "Take it, gratefully"), o("home", "Put it towards a home", s.properties.some((x) => x.kind === "home") ? "Pays down the mortgage" : "A deposit"), o("no", "Politely decline", "Keep your independence")],
          payload: { gift },
        };
      }
      const need = 0.12;
      return {
        title: "Your in-laws need help",
        body: `${n}'s parents can't make ends meet. ${n} asks if you can send them about ${fmt(s, need * c.w)} a year.`,
        options: [
          o("help", "Help them every year", `${fmt(s, need * c.w)} a year for about eight years`),
          o("once", "Send something once", fmt(s, 0.3 * c.w)),
          o("no", "We can't", `${n} won't forget it`),
        ],
      };
    },
    resolve: (s, c, p, opt) => {
      const n = s.partner!.name;
      const t = s.partner!.traits;
      if (p.kind === "gift") {
        if (opt === "no") {
          bump(s, "happiness", 1);
          log(s, `You turn down ${n}'s parents' money.`, "neutral");
          return;
        }
        const gift = Number(p.gift);
        const home = s.properties.find((x) => x.kind === "home");
        if (opt === "home" && home && home.mortgage > 0) {
          const off = Math.min(home.mortgage, gift);
          home.mortgage -= off;
          s.holdings.cash += gift - off;
        } else s.holdings.cash += gift;
        if (opt === "home" && !home) s.flags.homeHelp = s.year;
        bump(s, "happiness", 3);
        log(s, `${n}'s parents give you ${fmt(s, gift)}.`, "good");
        return;
      }
      if (opt === "help") {
        commit(s, { key: "inlaws", label: "Help for your in-laws", wage: -0.12, until: s.year + 8 });
        if (t) t.warmth = clamp(t.warmth + 0.2, -1, 1);
        log(s, `You start sending ${n}'s parents money every year.`, "neutral");
      } else if (opt === "once") {
        pay(s, 0.3 * c.w);
        log(s, `You send ${n}'s parents some money.`, "neutral");
      } else {
        if (t) t.warmth = clamp(t.warmth - 0.25, -1, 1);
        bump(s, "happiness", -3);
        log(s, `You tell ${n} you can't help their parents.`, "bad");
      }
    },
  },
  {
    id: "partner_ill",
    tag: "life",
    followUp: true,
    build: (s, c) => {
      if (!s.partner) return null;
      const cost = (dev(s) >= 0.75 ? 0.5 : 1.2) * c.w;
      return {
        title: "Bad news",
        body: `${s.partner.name} is diagnosed with a serious illness. Treatment would cost about ${fmt(s, cost)}.`,
        options: [
          o("treat", "The best treatment, whatever it costs", fmt(s, cost)),
          o("basic", "Basic care", `${fmt(s, 0.3 * cost)}; a slower recovery`),
          o("care", "Cut back at work to look after them", "Less pay for a few years"),
        ],
        payload: { cost },
      };
    },
    resolve: (s, c, p, opt) => {
      const p_ = s.partner!;
      const cost = Number(p.cost);
      if (opt === "treat") pay(s, cost);
      if (opt === "basic") pay(s, 0.3 * cost);
      if (opt === "care") {
        commit(s, { key: "caring", label: "Caring for your partner", wage: -0.25, until: s.year + 3, needsJob: true });
        if (p_.traits) p_.traits.warmth = clamp(p_.traits.warmth + 0.3, -1, 1);
      }
      p_.working = opt === "treat" ? p_.working : false;
      if (opt !== "treat") s.flags.partnerBack = s.year + 3;
      const recovers = c.r.chance(opt === "treat" ? 0.8 : opt === "care" ? 0.65 : 0.5);
      if (recovers && p_.traits) p_.traits.frail = false;
      bump(s, "happiness", recovers ? -3 : -8);
      log(s, recovers ? `${p_.name} pulls through.` : `${p_.name} is never quite well again.`, recovers ? "good" : "bad");
    },
  },
  {
    id: "partner_career",
    tag: "career",
    followUp: true,
    build: (s, c) => {
      if (!s.partner || !s.partner.working) return null;
      const n = s.partner.name;
      const abroad = destinations(s);
      const elsewhere = abroad.length && c.r.chance(0.35) ? abroad[0] : null;
      return {
        title: `${n}'s big chance`,
        body: `${n} is offered a much bigger job${elsewhere ? ` in ${countryIn(elsewhere)}` : " in another city"}: about 40% more pay. It means you moving too.`,
        options: [
          o("go", "Go with them", elsewhere ? "You'd have to find new work there" : "You'd look for a new job"),
          o("apart", "They go; you visit at weekends", "Hard on you both"),
          o("stay", "Ask them to turn it down", `${n} will resent it`),
        ],
        payload: { elsewhere },
      };
    },
    resolve: (s, _c, p, opt) => {
      const p_ = s.partner!;
      if (opt === "go") {
        p_.mult *= 1.4;
        if (p.elsewhere) moveCountry(s, String(p.elsewhere));
        else bump(s, "network", -8);
        if (s.job) {
          loseJob(s);
          lookForWork(s);
        }
        log(s, `You move for ${p_.name}'s new job.`, "milestone");
      } else if (opt === "apart") {
        p_.mult *= 1.4;
        commit(s, { key: "apart", label: "Living apart in the week", wage: -0.08, until: s.year + 3, happiness: -2 });
        if (p_.traits) p_.traits.warmth = clamp(p_.traits.warmth - 0.15, -1, 1);
        log(s, `${p_.name} takes the job; you see each other at weekends.`, "neutral");
      } else {
        if (p_.traits) {
          p_.traits.warmth = clamp(p_.traits.warmth - 0.35, -1, 1);
          p_.traits.ambition = clamp(p_.traits.ambition - 0.3, -1, 1);
        }
        log(s, `${p_.name} turns the job down for you.`, "neutral");
      }
    },
  },
  {
    id: "baby",
    tag: "life",
    core: true,
    cooldown: 1,
    chance: (s) => {
      if (!s.partner || s.age < 20 || s.age > 44 || s.kids.length >= 6 || s.flags.noMoreKids || Number(s.flags.babyWait ?? 0) > s.year) return 0;
      const tfr = nearest(s.country, "tfr", s.year) ?? 2.5;
      return clamp(tfr * 0.07, 0.03, 0.4) * (s.kids.length >= 2 ? 0.5 : 1) * babyFactor(s);
    },
    build: (s, c) => {
      const n = s.kids.length;
      const roomy = commitments(s).some((x) => x.key === "space");
      return {
        title: n ? c.r.pick(["Another child?", "A bigger family?"]) : c.r.pick(["A baby?", "Starting a family"]),
        body: `${n ? `You have ${n === 1 ? "one child" : `${n} children`}${n >= 2 && !roomy ? ", and the place already feels small" : ""}. ` : `You and ${s.partner!.name} talk about children. `}Each child costs about ${fmt(s, 0.2 * c.w)} a year until they leave home.`,
        options: [
          o("yes", n && !roomy ? "Yes, and squeeze in" : "Yes"),
          ...(n && !roomy ? [o("bigger", "Yes, and move somewhere bigger", `About ${fmt(s, 0.1 * c.w)} a year more for the space`)] : []),
          o("later", "In a couple of years"),
          o("never", n ? "Our family is complete" : "We don't want children"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "later") s.flags.babyWait = s.year + 2;
      if (opt === "never") s.flags.noMoreKids = true;
      // wanting different things about children wears a marriage down
      const wants = s.partner?.traits?.kids;
      const clash = (wants === "no" && (opt === "yes" || opt === "bigger") && s.kids.length === 0) || (wants === "yes" && opt === "never" && s.kids.length === 0);
      if (clash && s.partner?.traits && !s.flags.kidsClash) {
        s.flags.kidsClash = true;
        s.partner.traits.warmth = clamp(s.partner.traits.warmth - 0.3, -1, 1);
        log(s, wants === "no" ? `${s.partner.name} never wanted children. It hangs between you.` : `${s.partner.name} always wanted children. It hangs between you.`, "bad");
      }
      if (opt !== "yes" && opt !== "bigger") return;
      if (opt === "bigger") commit(s, { key: "space", label: "A bigger place", wage: -0.1, until: s.year + 20, happiness: 1 });
      const sex = c.r.chance(0.51) ? "M" : "F";
      const names = familyNames(s, "kids");
      let name = givenName(names, sex, c.r);
      for (let k = 0; k < 6 && (s.kids.some((x) => x.name === name) || s.partner?.name === name); k++) name = givenName(names, sex, c.r);
      s.kids.push({ name, born: s.year, sex });
      bump(s, "happiness", 6);
      log(s, `${name} is born.`, "milestone");
      // two small children and two jobs: who looks after them?
      if (s.kids.length === 2 && s.partner?.working && (s.job || s.business)) enqueue(s, "childcare", { name });
    },
  },
  {
    id: "divorce",
    tag: "life",
    core: true,
    cooldown: 5,
    chance: (s) => {
      if (!s.partner) return 0;
      const strain = (s.stats.happiness < 40 ? 0.015 : 0) + (s.consumerDebt > 2 * W(s) ? 0.01 : 0);
      return (0.01 + strain) * (dev(s) >= 0.6 ? 1.5 : 0.6) * divorceFactor(s);
    },
    build: (s) => ({
      title: "It's over",
      body: `You and ${s.partner!.name} are splitting up. Your net worth is ${fmt(s, netWorth(s))}.${s.flags.prenup ? " Your prenup protects most of it." : ""}`,
      options: [
        o("split", "Split everything evenly"),
        o("mediate", "Go to a mediator", `${fmt(s, 0.08 * W(s))}, a calmer deal`),
        o("court", "Fight it in court", `Legal fees ${fmt(s, 0.4 * W(s))}, could go either way`),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (!s.partner) return; // the marriage already ended earlier in the year
      let share = 0.5;
      if (opt === "mediate") {
        pay(s, 0.08 * W(s));
        share = c.r.range(0.42, 0.5);
        bump(s, "happiness", 3);
      }
      if (opt === "court") {
        pay(s, 0.4 * W(s));
        share = c.r.chance(0.5) ? 0.35 : 0.6;
      }
      if (s.flags.prenup) share *= 0.4;
      delete s.flags.prenup;
      delete s.flags.partnerBack;
      delete s.flags.kidsClash;
      giveAway(s, share);
      log(s, `You divorce ${s.partner!.name}. They leave with ${pct(share)} of what you had.`, "bad");
      s.partner = null;
      bump(s, "happiness", -14);
    },
  },
  {
    id: "illness",
    tag: "life",
    core: true,
    chance: (s) => (s.age >= 18 ? (0.012 + 0.0012 * Math.max(0, s.age - 30)) * clamp(1 + (referenceHealth(s.age) - s.stats.health) / 40, 0.4, 3) : 0),
    build: (s, c) => {
      // what happened last time shapes this time: an illness skimped on can come back worse; one treated well is caught early
      const last = s.flags.illName ? { name: String(s.flags.illName), opt: String(s.flags.illOpt), year: Number(s.flags.illYear) } : null;
      const back = last && (last.opt === "skip" || last.opt === "basic") && s.year - last.year <= 8 && c.r.chance(0.45) ? CONDITIONS.find(([n]) => n === last.name) : undefined;
      const [name, sev0, , kind] = back ?? c.r.pick(CONDITIONS.filter(([, , from]) => s.age >= from));
      const early = !back && (last?.opt === "best" || last?.opt === "abroad");
      const severity = sev0 * (back ? 1.5 : early ? 0.8 : 1);
      const oop = (country(s.country).oop ?? 40) / 100;
      const cost = c.w * severity * 1.2 * oop * (s.flags.insured ? 0.25 : s.flags.insuredBasic ? 0.6 : 1);
      const yearly = Math.max(0.01 * c.w, cost * 0.08);
      const abroad = !back && dev(s) >= 0.75 && cost >= 0.4 * c.w;
      return {
        title: back ? "It's back" : c.r.pick(["Bad news from the doctor", "Test results", "A hospital visit"]),
        body: back
          ? `The ${name} you ${last!.opt === "skip" ? "never had treated" : "treated on the cheap"} in ${last!.year} has come back, worse. Full treatment now costs ${fmt(s, cost)} out of pocket.`
          : `${early ? `The doctors who treated you in ${last!.year} keep an eye on you, and catch it early: ` : "You're diagnosed with "}${name}. The best treatment will cost you ${fmt(s, cost)} out of pocket.`,
        options: back
          ? [
              o("best", "Full treatment, this time", fmt(s, cost)),
              o("manage", "Manage it with medication", `${fmt(s, yearly)} a year, for good`),
              o("change", "Change how you live", "Cheap, if you stick to it"),
              o("skip", "Ignore it again", "Free"),
            ]
          : kind === "injury"
            ? [
                o("best", "Surgery", fmt(s, cost)),
                o("rest", "Rest and physiotherapy", `${fmt(s, cost * 0.3)}, and a quarter of this year's pay`),
                o("skip", "Painkillers, and carry on", "Free"),
              ]
            : kind === "acute"
              ? [o("best", "Hospital, right away", fmt(s, cost)), o("basic", "A local clinic", fmt(s, cost * 0.3)), o("skip", "Wait it out", "Free, and risky")]
              : kind === "chronic"
                ? [
                    o("best", "The best specialists", fmt(s, cost)),
                    o("manage", "Medication, for good", `${fmt(s, yearly)} a year`),
                    o("basic", "Basic treatment", fmt(s, cost * 0.3)),
                    o("skip", "Skip it and hope", "Free"),
                  ]
                : [
                    o("best", "The best treatment, whatever it costs", fmt(s, cost)),
                    ...(abroad ? [o("abroad", "Get treated abroad", `${fmt(s, cost * 0.45)} and a long trip`)] : []),
                    o("basic", "Standard treatment", fmt(s, cost * 0.3)),
                    o("live", "Spend the money on living instead", "Time, not years"),
                  ],
        payload: { cost, severity, name, yearly },
      };
    },
    resolve: (s, _c, p, opt) => {
      const cost = Number(p.cost);
      const sev = Number(p.severity);
      s.flags.illName = String(p.name);
      s.flags.illOpt = opt;
      s.flags.illYear = s.year;
      if (opt === "rest") {
        pay(s, cost * 0.3);
        bump(s, "health", -6 * sev);
        s.flags.incomeCut = Math.max(Number(s.flags.incomeCut ?? 0), 0.25);
      } else if (opt === "live") {
        bump(s, "health", -20 * sev);
        bump(s, "happiness", 12);
      } else if (opt === "manage") {
        bump(s, "health", -5 * sev);
        commit(s, { key: `med:${p.name}`, label: "Medication", wage: -Number(p.yearly) / W(s), until: s.year + 40, health: 1 });
      } else if (opt === "change") {
        bump(s, "health", -10 * sev);
        commit(s, { key: "healthier", label: "A healthier life", wage: -0.01, until: s.year + 5, health: 2, happiness: -1 });
      } else if (opt === "best") {
        pay(s, cost);
        bump(s, "health", -3 * sev);
      } else if (opt === "abroad") {
        pay(s, cost * 0.45);
        bump(s, "health", -4 * sev);
        bump(s, "happiness", -2);
      } else if (opt === "basic") {
        pay(s, cost * 0.3);
        bump(s, "health", -8 * sev);
      } else if (opt === "skip") bump(s, "health", -16 * sev);
      bump(s, "happiness", -4);
      const said: Record<string, string> = {
        manage: `You start medication for ${p.name}.`,
        change: `You change how you live to keep ${p.name} at bay.`,
        rest: `You rest and rebuild after ${p.name}.`,
        live: `You decide to live fully with the time you have.`,
      };
      log(s, said[opt] ?? `You're treated for ${p.name}.`, opt === "skip" ? "bad" : "neutral");
    },
  },
  // ------------------------------------------------------------- accidents
  {
    id: "accident",
    tag: "life",
    core: true,
    cooldown: 5,
    repeats: 0.6,
    chance: (s) => {
      const w = accidentWeights(s);
      return w.road + w.work + w.fall;
    },
    build: (s, c) => {
      const w = accidentWeights(s);
      const kind = c.r.weighted(["road", "work", "fall"] as const, (k) => w[k]);
      // how bad: most are a few weeks; some stay with you for good. The older you are, the worse.
      const lasting = 0.08 + Math.max(0, s.age - 50) * 0.003;
      const roll = c.r.next();
      const sev = roll < lasting ? 2 : roll < lasting + 0.3 ? 1 : 0;
      luck(s, "health", sev === 2 ? lasting : sev === 1 ? 0.3 : 1 - lasting - 0.3, true, sev === 0, sev === 2 ? "An injury that stays with you" : sev === 1 ? "A serious injury" : "Walked away with bruises");
      const oop = (country(s.country).oop ?? 40) / 100;
      const care = c.w * [0.05, 0.35, 0.9][sev] * oop * (s.flags.insured ? 0.25 : s.flags.insuredBasic ? 0.6 : 1);
      const hurt = ["bruised and shaken", "badly hurt", "hurt in a way that won't fully heal"][sev];
      const claim = c.w * [0.1, 0.6, 2.2][sev] * (dev(s) >= 0.6 ? 1 : dev(s) >= 0.35 ? 0.5 : 0.2); // what a claim is worth here
      const insuredRoad = dev(s) >= 0.6;
      const base = { kind, sev, care, claim };
      if (kind === "road") {
        const vehicle = String(s.flags.vehicle ?? "");
        const mine = vehicle !== "transit" && c.r.chance(vehicle === "bike" ? 0.55 : vehicle ? 0.45 : 0.25);
        const how = vehicle === "bike" ? "on your motorbike" : vehicle === "new" || vehicle === "used" ? "in your car" : "crossing the road";
        if (mine) {
          const damages = c.w * (0.3 + 0.7 * sev);
          return {
            title: c.r.pick(["A moment's inattention", "The wet road", "Too fast into the bend"]),
            body: `An accident ${how}, and it was your fault. You're ${hurt}; your care costs ${fmt(s, care)}. The other side wants ${fmt(s, damages)} for their damage${insuredRoad ? ", most of which your insurer can cover" : ""}.`,
            options: [
              o("own", "Own up and pay", insuredRoad ? `${fmt(s, 0.1 * c.w)} excess, and dearer insurance for five years` : fmt(s, damages)),
              o("fight", "Dispute it in court", `${fmt(s, 0.15 * c.w)} in lawyers; you might pay nothing, or more`),
            ],
            payload: { ...base, fault: true, damages, insuredRoad },
          };
        }
        return {
          title: c.r.pick(["A driver runs the red light", "Hit from behind", "Out of nowhere"]),
          body: `Someone else's car hits you ${how}. You're ${hurt}; your care costs ${fmt(s, care)}. Their insurer offers ${fmt(s, claim)} to settle.`,
          options: [
            o("settle", "Take the settlement", fmt(s, claim)),
            o("sue", "Take them to court", `${fmt(s, 0.1 * c.w)} in lawyers now; a few years, and maybe much more`),
            o("drop", "Let it go", "No lawyers, no years of it"),
          ],
          payload: { ...base, fault: false },
        };
      }
      if (kind === "work") {
        const formal = !!s.job?.formal;
        return {
          title: c.r.pick(["Hurt on the job", "An accident at work", "The scaffold gives way"]),
          body: `An accident at work leaves you ${hurt}. Your care costs ${fmt(s, care)}.${formal ? ` Workers' compensation offers ${fmt(s, claim * 0.6)} and paid time off.` : " There's no compensation where you work."}`,
          options: formal
            ? [
                o("comp", "Take the compensation and recover", `${fmt(s, claim * 0.6)}; part of this year's pay`),
                o("sue", "Sue your employer", "More money, maybe; you'll lose the job"),
                o("back", "Back to work straight away", "Keep your pay; slower to heal"),
              ]
            : [o("rest", "Stop and heal", "Lose a good part of this year's pay"), o("back", "Keep working through it", "Keep your pay; slower to heal")],
          payload: { ...base, formal },
        };
      }
      return {
        title: c.r.pick(["A bad fall", "The stairs", "Slipped on the ice"]),
        body: `You fall and are ${hurt}. Care costs ${fmt(s, care)}.`,
        options: [o("rehab", "Do the physiotherapy properly", fmt(s, care * 0.5)), o("carry", "Get on with it", "Free")],
        payload: base,
      };
    },
    resolve: (s, c, p, opt) => {
      const sev = Number(p.sev);
      const w = W(s);
      pay(s, Number(p.care));
      bump(s, "health", -[3, 10, 22][sev]);
      bump(s, "happiness", -[1, 4, 8][sev]);
      if (sev === 2) commit(s, { key: "injury", label: "Living with an old injury", wage: -0.03, until: s.year + 25, health: -0.5, happiness: -0.5 });
      if (p.kind === "road" && p.fault) {
        if (opt === "own") {
          if (p.insuredRoad) {
            pay(s, 0.1 * w);
            commit(s, { key: "carins", label: "Dearer car insurance", wage: -0.03, until: s.year + 5 });
          } else pay(s, Number(p.damages));
          log(s, "You own up to the accident and pay for the damage.", "bad");
        } else {
          pay(s, 0.15 * w);
          const ok = c.r.chance(0.45);
          luck(s, "money", 0.45, ok, ok, ok ? "Cleared in court after an accident" : "Lost an accident case in court");
          if (!ok) pay(s, Number(p.damages) * 1.5);
          log(s, ok ? "The court finds the road partly to blame. You pay nothing more." : `The court finds against you: ${fmt(s, Number(p.damages) * 1.5)} in damages.`, ok ? "good" : "bad");
        }
      } else if (p.kind === "road") {
        if (opt === "settle") {
          invest(s, Number(p.claim));
          log(s, `You settle with their insurer for ${fmt(s, Number(p.claim))}.`, "money");
        } else if (opt === "sue") {
          pay(s, 0.1 * w);
          followUp(s, "accident_case", c.r.int(2, 4), { claim: Number(p.claim), against: "driver" });
          log(s, "You hire a lawyer and take the driver to court.", "neutral");
        } else log(s, "You let it go and get on with your life.", "neutral");
      } else if (p.kind === "work") {
        if (opt === "comp") {
          invest(s, Number(p.claim) * 0.6);
          s.flags.incomeCut = Math.max(Number(s.flags.incomeCut ?? 0), [0.05, 0.2, 0.35][sev]);
          log(s, "You take the compensation and time off to heal.", "neutral");
        } else if (opt === "sue") {
          s.job = null;
          followUp(s, "accident_case", c.r.int(2, 4), { claim: Number(p.claim), against: "employer" });
          log(s, "You sue your employer, and lose the job over it.", "bad");
        } else if (opt === "rest") {
          s.flags.incomeCut = Math.max(Number(s.flags.incomeCut ?? 0), [0.1, 0.35, 0.5][sev]);
          log(s, "You stop work to heal.", "neutral");
        } else {
          bump(s, "health", -[2, 8, 12][sev]);
          log(s, "You go back to work before you've healed.", "bad");
        }
      } else if (opt === "rehab") {
        pay(s, Number(p.care) * 0.5);
        bump(s, "health", [1, 4, 8][sev]);
        log(s, "You do the physiotherapy, and it helps.", "neutral");
      } else {
        bump(s, "health", -[1, 4, 6][sev]);
        log(s, "You get on with it. It never quite heals right.", "bad");
      }
    },
  },
  {
    id: "accident_case",
    tag: "money",
    followUp: true,
    build: (s, _c, p) => {
      const claim = Number(p.claim);
      const offer = claim * 1.2;
      const win = p.against === "employer" ? 0.5 : 0.62;
      return {
        title: "Your day in court",
        body: `Your case against ${p.against === "employer" ? "your old employer" : "the driver"} is about to be heard. Your lawyer thinks it could bring ${fmt(s, claim * 3)}. The other side offers ${fmt(s, offer)} to settle today.`,
        options: [o("hear", "Let the judge decide", `About a ${Math.round(win * 100)}% chance, your lawyer says`), o("settle", "Take their offer", fmt(s, offer))],
        payload: { claim, offer, win },
      };
    },
    resolve: (s, c, p, opt) => {
      const claim = Number(p.claim);
      if (opt === "settle") {
        invest(s, Number(p.offer));
        log(s, `You settle the case for ${fmt(s, Number(p.offer))}.`, "money");
        return;
      }
      const win = Number(p.win);
      const ok = c.r.chance(win);
      luck(s, "money", win, ok, ok, ok ? "Won an injury case" : "Lost an injury case");
      if (ok) {
        invest(s, claim * 3);
        log(s, `The judge rules for you: ${fmt(s, claim * 3)}.`, "good");
      } else {
        pay(s, 0.1 * W(s));
        log(s, "The judge rules against you, and you pay their costs.", "bad");
      }
    },
  },
  {
    id: "insurance",
    tag: "money",
    once: true,
    chance: (s) => (s.age >= 25 && s.age <= 45 && s.access.bank && dev(s) >= 0.3 && !s.flags.insured && !s.flags.insuredBasic ? 0.15 : 0),
    build: (s, c) => ({
      title: "Health insurance",
      body: `An agent offers a full health plan for ${fmt(s, 0.03 * c.w)} a year, covering most big medical bills, or a basic one for ${fmt(s, 0.012 * c.w)} that covers about half.`,
      options: [o("buy", "The full plan"), o("basic", "The basic plan"), o("no", "No thanks")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "buy") {
        s.flags.insured = true;
        log(s, `You buy a full health plan: ${fmt(s, 0.03 * W(s))} a year.`, "money");
      } else if (opt === "basic") {
        s.flags.insuredBasic = true;
        log(s, `You buy a basic health plan: ${fmt(s, 0.012 * W(s))} a year.`, "money");
      }
    },
  },
  {
    id: "parents_support",
    tag: "life",
    cooldown: 6,
    chance: (s) => ((s.parents.alive[0] || s.parents.alive[1]) && s.age >= 28 && s.parents.incomeMult < 1 && dev(s) < 0.8 && Number(s.flags.supportUntil ?? 0) < s.year ? 0.12 : 0),
    build: (s) => {
      const last = s.flags.supportLast ? String(s.flags.supportLast) : null;
      const did: Record<string, string> = {
        yes: "For six years you sent them about 8% of your income.",
        some: "Last time you sent what you could.",
        share: "Last time you and your siblings shared it.",
        no: "Last time you couldn't help.",
      };
      return {
        title: last ? "Your parents need help again" : "Your parents are getting old",
        body: last ? `${did[last] ?? ""} Now they're older, and the money has run out again.` : "They can't work anymore and they never had savings.",
        options: [
          o("yes", last === "yes" ? "Keep supporting them" : "Support them", "About 8% of your income for six years"),
          o("some", "Send what you can", "About 4% of your income"),
          ...(s.siblings ? [o("share", "Ask your siblings to share it", "Half each, if they agree")] : []),
          o("no", "You can't afford it"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      s.flags.supportLast = opt;
      if (opt === "share") {
        const agree = c.r.chance(0.6);
        s.flags.supportUntil = s.year + 6;
        s.flags.supportShare = agree ? 0.04 : 0.08;
        bump(s, "network", agree ? 3 : -2);
        log(s, agree ? "Your siblings agree to share the cost." : "Your siblings won't help, so it all falls to you.", agree ? "good" : "bad");
      } else if (opt === "yes" || opt === "some") {
        s.flags.supportUntil = s.year + 6;
        s.flags.supportShare = opt === "some" ? 0.04 : 0.08;
        bump(s, "happiness", 3);
        bump(s, "network", 3);
      } else bump(s, "happiness", -5);
    },
  },
  {
    id: "parent_care",
    tag: "life",
    forced: true,
    chance: (s) => {
      const i = frailParent(s);
      return i == null || !adult(s) || s.age < 25 ? 0 : clamp((s.age + s.parents.ageAtBirth[i] - 74) * 0.04, 0.04, 0.35);
    },
    build: (s, c) => {
      const i = frailParent(s);
      if (i == null) return null;
      const who = i === 0 ? "mother" : "father";
      const cost = careCost(s);
      const theirs = Math.max(0, s.parents.wealthMult * c.w);
      const aid = careAid(s);
      const yours = (Math.max(0, cost - theirs) * (1 - aid)) / (s.siblings + 1);
      const home = dev(s) >= 0.45;
      return {
        title: `Your ${who} needs care`,
        body:
          `Your ${who} is ${s.age + s.parents.ageAtBirth[i]} and can't live alone any more. ${home ? "A care home" : "A carer at home"} costs about ${fmt(s, cost)} a year here.` +
          (theirs >= 0.1 * c.w ? ` Their savings, ${fmt(s, theirs)}, pay first.` : "") +
          (aid >= 0.5 ? " Once they're spent, the state pays most of it." : aid > 0 ? " Once they're spent, the state helps a little." : "") +
          (s.siblings ? ` You'd split the rest with ${s.siblings === 1 ? "your sibling" : `your ${s.siblings} siblings`}.` : ""),
        options: [
          o("home", home ? "Pay for a care home" : "Pay for a carer", yours > 0 ? `About ${fmt(s, yours)} a year from you` : "Their savings cover it for now"),
          o("together", "Move them in with you", s.job ? "A quarter of the cost and about 15% less pay" : "A quarter of the cost, and a full house"),
          o("self", "Look after them yourself", s.job ? "About 40% less pay while they need you" : "It will wear on you"),
          ...(s.siblings ? [o("siblings", "Leave it to your siblings", "Free now. The family will remember")] : []),
        ],
        payload: { i },
      };
    },
    resolve: (s, c, p, opt) => {
      const i = Number(p.i);
      const who = i === 0 ? "mother" : "father";
      s.flags[`care${i}`] = opt;
      followUp(s, "care_change", c.r.int(2, 3), { i, n: 0 });
      if (opt === "home") log(s, dev(s) >= 0.45 ? `Your ${who} moves into a care home.` : `You pay a carer to look after your ${who}.`, "neutral");
      else if (opt === "together") {
        bump(s, "network", 2);
        log(s, `Your ${who} moves in with you, with a carer coming in by day.`, "neutral");
      } else if (opt === "self") {
        bump(s, "network", 3);
        log(s, `You cut back at work to look after your ${who}.`, "neutral");
      } else {
        s.flags.careLeft = true;
        bump(s, "happiness", -4);
        bump(s, "network", -6);
        log(s, `Your siblings take on your ${who}'s care.`, "neutral");
      }
    },
  },
  {
    id: "kid_deposit",
    tag: "money",
    cooldown: 3,
    chance: (s, c) => (adult(s) && grownKidBuying(s) && liquid(s) >= 1.5 * c.w ? 0.15 : 0),
    build: (s, c) => {
      const k = grownKidBuying(s);
      if (!k) return null;
      const amt = Math.min(1.5 * c.w, 0.3 * liquid(s));
      return {
        title: `A deposit for ${k.name}`,
        body: `${k.name} is ${s.year - k.born} and buying a first home, but is short of the deposit.`,
        options: [o("all", `Give ${fmt(s, amt)}`, "A head start you won't see again"), o("half", `Give ${fmt(s, amt / 2)}`), o("no", "They'll manage")],
        payload: { name: k.name, amt },
      };
    },
    resolve: (s, _c, p, opt) => {
      s.flags[`deposit:${p.name}`] = s.year;
      if (opt === "no") return;
      const amt = Number(p.amt) * (opt === "half" ? 0.5 : 1);
      pay(s, amt);
      bump(s, "happiness", 3);
      log(s, `You give ${p.name} ${fmt(s, amt)} towards a first home.`, "money");
    },
  },
  {
    id: "sibling_loan",
    tag: "life",
    cooldown: 7,
    chance: (s, c) => (s.siblings > 0 && adult(s) && liquid(s) >= c.w ? 0.035 : 0),
    build: (s, c) => ({
      title: "Your sibling needs money",
      body: `They need ${fmt(s, 0.5 * c.w)} to save their business. They promise to pay you back.`,
      options: [o("lend", "Lend it"), o("gift", "Give it, no strings"), o("no", "Say no")],
    }),
    resolve: (s, c, _p, opt) => {
      const amt = 0.5 * W(s);
      if (opt === "no") {
        bump(s, "network", -4);
        return;
      }
      pay(s, amt);
      if (opt === "gift") {
        bump(s, "network", 5);
        bump(s, "happiness", 2);
      } else if (c.r.chance(0.4)) {
        s.flags.loanBack = s.year + 3;
        s.flags.loanAmt = amt;
      } else followUp(s, "loan_trouble", c.r.int(2, 3), { who: "sibling", amt: amt / W(s) });
      log(s, `You ${opt === "gift" ? "give" : "lend"} your sibling ${fmt(s, amt)}.`, "money");
    },
  },
  {
    id: "kid_college",
    tag: "life",
    forced: true,
    // 18, or a year or two later if a sibling's decision took this year's turn
    chance: (s) => (s.kids.some((k) => s.year - k.born >= 18 && s.year - k.born <= 20 && s.flags[`college:${k.name}`] == null) ? 1 : 0),
    build: (s, _c, p) => {
      const kid = p.name ? s.kids.find((k) => k.name === p.name) : s.kids.find((k) => s.year - k.born >= 18 && s.year - k.born <= 20 && s.flags[`college:${k.name}`] == null);
      if (!kid) return null;
      const cost = tuitionPerYear(s, "bachelor", false, undefined, 1) * 4 + 0.3 * W(s) * 4;
      // an older child's university sets what this one expects
      const first = s.kids.find((k) => k.name !== kid.name && COLLEGE_DID[String(s.flags[`college:${k.name}`])]);
      const firstOpt = first ? String(s.flags[`college:${first.name}`]) : "";
      return {
        title: p.name ? `${kid.name} is ready for university` : `${kid.name} got into university`,
        body: `Four years of tuition and living costs: about ${fmt(s, cost)}.${first ? ` When ${first.name} went, you ${COLLEGE_DID[firstOpt]}.` : ""}`,
        options: [
          o("pay", "Pay for it", `${fmt(s, cost / 4)} a year for four years`),
          o("half", "Pay half", "They borrow the rest"),
          ...(first ? [o("local", "A cheaper university, living at home", `${fmt(s, (cost * 0.55) / 4)} a year`)] : []),
          o("loans", "Let them take out loans"),
          ...(first && !p.name ? [o("gap", "A year of work first", "They save up, and decide next year")] : []),
          o("no", "Tell them to get a job"),
        ],
        payload: { cost, name: kid.name, first: first?.name ?? null, firstOpt },
      };
    },
    resolve: (s, c, p, opt) => {
      const name = String(p.name);
      s.flags[`college:${name}`] = opt;
      if (opt === "gap") {
        followUp(s, "kid_college", 1, { name });
        log(s, `${name} works for a year first.`, "neutral");
        return;
      }
      const share = ({ pay: 1, local: 0.55, half: 0.5 } as Record<string, number>)[opt] ?? 0;
      if (share > 0) commit(s, { key: `college:${name}`, label: `${name}'s university`, wage: -(Number(p.cost) * share) / 4 / W(s), until: s.year + 3 });
      if (opt === "pay" || opt === "local") bump(s, "happiness", 4);
      else if (opt === "half") bump(s, "happiness", 2);
      else if (opt === "no") bump(s, "network", -3);
      const level: Record<string, number> = { pay: 4, local: 3, half: 2, loans: 1, no: 0 };
      if (p.firstOpt && (level[opt] ?? 0) < (level[String(p.firstOpt)] ?? 0)) {
        bump(s, "happiness", -3);
        bump(s, "network", -2);
        log(s, `${name} notices that ${p.first} got more.`, "bad");
      }
      if (opt !== "no" && c.r.chance(0.2)) followUp(s, "kid_dropout", c.r.int(1, 2), { name, opt });
    },
  },
  {
    id: "migration",
    tag: "life",
    core: true,
    cooldown: 6,
    chance: (s) => {
      if (s.age < 20 || s.age > 45 || dev(s) >= 0.85 || s.counters.moves >= 2 || s.flags.rooted) return 0;
      if (!(eduAtLeast(s.edu, "bachelor") || s.stats.skill >= 55 || s.stats.network >= 60)) return 0;
      return destinations(s).length ? 0.05 + (s.flags.studiedAbroad ? 0.1 : 0) : 0;
    },
    build: (s, c) => {
      const dest = c.r.pick(destinations(s));
      const ratio = econ(dest, s.macroSeed, s.year).wage / econ(dest, s.macroSeed, s.year).fx / (c.w / c.e.fx);
      return {
        title: `A chance to move to ${countryIn(dest)}`,
        body: `A job abroad has come up. Wages there are about ${ratio.toFixed(1)}× what they are here, in dollars — but so is the rent, and you'd start over.`,
        options: [o("go", `Move to ${countryIn(dest)}`), o("stay", "Not now", "Something else may come up"), o("never", "Stay for good", "Home is home")],
        payload: { dest },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "never") s.flags.rooted = true;
      if (opt !== "go") return;
      const dest = String(p.dest);
      const home = s.country;
      loseJob(s);
      moveCountry(s, dest);
      followUp(s, "homesick", 2, { from: home });
      log(s, `You leave ${countryIn(home)} for ${countryIn(dest)}.`, "milestone");
      lookForWork(s, { title: "A new country", body: "Your qualifications don't fully count here yet." });
    },
  },
  {
    id: "war",
    tag: "life",
    forced: true,
    cooldown: 2,
    chance: (s, c) => (s.age >= 16 && c.e.war >= 20 ? clamp(c.e.war / 2500, 0.02, 0.6) : 0),
    build: (s) => {
      const safe = destinations(s).length > 0;
      return {
        title: "War comes to your town",
        body: "Shelling at night. Neighbours are packing what they can carry.",
        options: [
          o("flee", "Flee abroad", "Lose most of what you own", !safe && "There's nowhere to go"),
          o("rural", "Go to relatives in the countryside", "Safer, but you leave your work behind"),
          o("stay", "Stay and endure"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "flee") {
        const dest = c.r.pick(destinations(s));
        loseJob(s);
        moveCountry(s, dest, 0.7);
        s.flags.refugee = true;
        bump(s, "happiness", -15);
        log(s, `You flee to ${countryIn(dest)} with almost nothing.`, "bad");
        lookForWork(s, { title: "Starting over", body: "As a refugee, you take what work you can find." });
      } else if (opt === "rural") {
        if (s.job) loseJob(s);
        bump(s, "health", -5);
        bump(s, "happiness", -8);
        for (const p of s.properties) p.value *= 0.8;
        if (s.business) s.business.scale *= 0.6;
        s.flags.warRisk = c.e.war * 0.4;
        log(s, "You sit out the fighting with relatives in the countryside.", "bad");
      } else {
        bump(s, "health", -12);
        bump(s, "happiness", -10);
        for (const p of s.properties) p.value *= 0.7;
        if (s.business) s.business.scale *= 0.5;
        s.flags.warRisk = c.e.war;
        log(s, "You stay. The war takes a toll.", "bad");
      }
    },
  },
  {
    id: "disaster",
    tag: "life",
    chance: (s) => (s.properties.length ? 0.004 : 0),
    build: (s, c) => {
      const p = s.properties[0];
      const dmg = p.value * c.r.range(0.15, 0.4);
      return {
        title: c.r.pick(["Flood", "Fire", "Earthquake", "Storm"]),
        body: `Your property is badly damaged. Repairs: ${fmt(s, dmg)}.`,
        options: [
          o("fix", "Rebuild properly"),
          o("patch", "Patch it up", `${fmt(s, dmg * 0.4)}, and it's worth less`),
          o("sell", "Sell it as it is", "At a big discount"),
        ],
        payload: { dmg, id: p.id },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "fix") pay(s, Number(p.dmg));
      else if (opt === "patch") {
        pay(s, Number(p.dmg) * 0.4);
        const prop = s.properties.find((x) => x.id === p.id);
        if (prop) prop.value *= 0.88;
      } else sellProperty(s, String(p.id), 0.35);
      bump(s, "happiness", -5);
    },
  },
  {
    id: "midlife",
    tag: "life",
    once: true,
    chance: (s) => (s.age >= 42 && s.age <= 50 ? 0.2 : 0),
    build: (s, c) => ({
      title: "Is this it?",
      body: "You feel time slipping away.",
      options: [o("car", "Buy the car you always wanted", fmt(s, 0.8 * c.w)), o("sabbatical", "Take a year off", "Half a year's income"), o("dream", "Start the business you always talked about"), o("nothing", "Nothing changes")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "car") {
        pay(s, 0.8 * W(s));
        bump(s, "happiness", 4);
      }
      if (opt === "sabbatical") {
        s.flags.incomeCut = 0.5;
        bump(s, "happiness", 6);
        bump(s, "health", 3);
      }
      if (opt === "dream") enqueue(s, "start_business");
    },
  },
  {
    id: "scam_call",
    tag: "money",
    cooldown: 8,
    repeats: 0.5,
    chance: (s, c) => (s.age >= 65 && liquid(s) >= c.w ? 0.03 : 0),
    build: () => ({
      title: "An urgent call",
      body: "A polite man from 'your bank' says your account has been hacked. He needs you to move your savings to a safe account, today.",
      options: [o("follow", "Do what he says"), o("check", "Hang up and ring the number on your card"), o("hang", "Hang up")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "follow") {
        const lost = raiseCash(s, liquid(s) * 0.15);
        s.counters.scams++;
        bump(s, "happiness", -8);
        log(s, `It was a scam. ${fmt(s, lost)} is gone.`, "bad");
      } else if (opt === "check") {
        bump(s, "skill", 1);
        log(s, "Your bank has never heard of him. You report the number.", "good");
      }
    },
  },
  // ------------------------------------------------------------- everyday life: young adults
  {
    id: "moving_out",
    tag: "life",
    once: true,
    chance: (s) => (adult(s) && s.livingWithParents && s.age >= 19 && s.age <= 26 ? 0.3 : 0),
    build: (s, c) => ({
      title: "Moving out",
      body: `You still live with your parents. Rent for a small place here runs to about ${fmt(s, c.e.rentYield * homePrice(s) * 0.6)} a year.`,
      options: [
        o("share", "Share a flat with friends", "About half the rent, never a quiet night"),
        o("own", "A place of your own", "Your own space, the full rent"),
        o("city", "Move to the big city", "Better pay, a third more rent"),
        o("stay", "Stay home and save", "Free, but you're still in your old room"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "stay") {
        bump(s, "happiness", -2);
        return;
      }
      s.livingWithParents = false;
      s.flags.housing = opt === "share" ? "shared" : opt === "city" ? "city" : "own";
      if (opt === "share") bump(s, "network", 3);
      if (opt === "own") bump(s, "happiness", 4);
      if (opt === "city") {
        bump(s, "network", 4);
        if (s.job) s.job.mult *= 1.12;
      }
      log(s, opt === "share" ? "You move into a shared flat." : opt === "city" ? "You move to the big city." : "You move into a place of your own.", "milestone");
    },
  },
  {
    id: "first_car",
    tag: "money",
    once: true,
    chance: (s) => (adult(s) && s.age >= 20 && s.age <= 40 && dev(s) >= 0.25 && (s.job || s.business) ? 0.12 : 0),
    build: (s, c) => {
      const twoWheels = dev(s) < 0.6;
      return {
        title: c.r.pick(["Getting around", "Wheels of your own"]),
        body: `Getting to work takes ${c.r.pick(["over an hour each way", "two buses and a long walk", "most of your mornings"])}.`,
        options: [
          o("new", "A new car on finance", `${fmt(s, 0.2 * c.w)} down, then ${fmt(s, 0.18 * c.w)} a year for five years`),
          o("used", "A used car, paid in cash", `${fmt(s, 0.35 * c.w)}, and repairs`, liquid(s) < 0.35 * c.w && "You don't have the cash"),
          ...(twoWheels ? [o("bike", "A motorbike", fmt(s, 0.12 * c.w), liquid(s) < 0.12 * c.w && "You don't have the cash")] : []),
          o("transit", s.year >= 1975 ? "Public transport and a bicycle" : "Walk and take the bus", "Free, and fitter"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      s.flags.vehicle = opt; // how you get around shapes your accident risk
      if (opt === "new") {
        pay(s, 0.2 * W(s));
        commit(s, { key: "car", label: "Car payments", wage: -0.18, until: s.year + 5, happiness: 1 });
        log(s, `You drive a new car off the lot: ${fmt(s, 0.2 * W(s))} down, then ${fmt(s, 0.18 * W(s))} a year for five years.`, "money");
      } else if (opt === "used") {
        pay(s, 0.35 * W(s));
        commit(s, { key: "car", label: "Car repairs", wage: -0.04, until: s.year + 6 });
        bump(s, "happiness", 3);
      } else if (opt === "bike") {
        pay(s, 0.12 * W(s));
        bump(s, "happiness", 2);
      } else bump(s, "health", 2);
    },
  },
  {
    id: "credit_card",
    tag: "money",
    once: true,
    chance: (s) => (adult(s) && s.age >= 20 && s.age <= 35 && s.access.bank && s.year >= (dev(s) >= 0.6 ? 1970 : 1995) ? 0.15 : 0),
    build: (s, c) => ({
      title: "Pre-approved!",
      body: `A bank offers you a credit card with a ${fmt(s, 0.4 * c.w)} limit, at ${pct(consumerRate(s), 0)} a year on anything you don't pay off.`,
      options: [
        o("full", "Take it, and pay it off every month", "A good credit record: cheaper loans later"),
        o("spend", "Take it and treat yourself", `${fmt(s, 0.25 * c.w)} of things you've wanted`),
        o("no", "Cut it up", "Cash only"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "full") s.flags.goodCredit = true;
      else if (opt === "spend") {
        s.consumerDebt += 0.25 * W(s);
        bump(s, "happiness", 4);
        followUp(s, "card_debt", 2);
        log(s, "You take a credit card and treat yourself. It fills up fast.", "money");
      } else s.flags.prudent = true;
    },
  },
  {
    id: "night_school",
    tag: "career",
    cooldown: 8,
    repeats: 0.5,
    chance: (s) => (s.job && !s.retired && s.age >= 22 && s.age <= 50 ? 0.06 : 0),
    build: (s, c) => {
      const subject = c.r.pick(
        s.year >= 1995
          ? ["coding", "accounting", "a foreign language", "project management", "data analysis", "digital marketing"]
          : ["typing and bookkeeping", "accounting", "a foreign language", "electrical work", "management"],
      );
      const cost = 0.12 * c.w;
      return {
        title: "Night school",
        body: `A college near you runs an evening course in ${subject}: ${fmt(s, cost)} for the year.`,
        options: [
          o("enrol", "Enrol", "Skill, and a better shot at a raise"),
          o("cheap", s.year >= 2010 ? "Take a free online version" : "Teach yourself from library books", "Some of the benefit, none of the cost"),
          o("skip", "Your evenings are full"),
        ],
        payload: { subject, cost },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "enrol") {
        pay(s, Number(p.cost));
        bump(s, "skill", 6);
        bump(s, "network", 2);
        if (s.job && c.r.chance(0.4)) {
          s.job.mult *= 1.06;
          log(s, `Your ${p.subject} course pays off with a raise.`, "good");
        }
      } else if (opt === "cheap") bump(s, "skill", 3);
    },
  },
  {
    id: "big_trip",
    tag: "life",
    cooldown: 6,
    repeats: 0.6,
    chance: (s, c) => (adult(s) && s.age >= 20 && s.age <= 70 && liquid(s) >= 0.3 * c.w ? 0.06 : 0),
    build: (s, c) => {
      const trip = c.r.pick([
        { what: "a month backpacking abroad", cost: 0.2 },
        { what: "a week on a beach abroad", cost: 0.15 },
        { what: "a road trip across the country", cost: 0.08 },
        { what: "a cruise", cost: 0.3 },
        { what: "a visit to relatives on the other side of the world", cost: 0.25 },
      ]);
      return {
        title: c.r.pick(["Pack your bags?", "Time off", "A trip with friends"]),
        body: `Friends are planning ${trip.what}. Your share would be about ${fmt(s, trip.cost * c.w)}.`,
        options: [o("go", "Go", "Memories, and a lighter wallet"), o("cheap", "Go, but on the cheap", fmt(s, trip.cost * 0.5 * c.w)), o("save", "Stay home and save")],
        payload: { cost: trip.cost },
      };
    },
    resolve: (s, _c, p, opt) => {
      const cost = Number(p.cost) * W(s);
      if (opt === "go") {
        pay(s, cost);
        bump(s, "happiness", 6);
        bump(s, "network", 3);
      } else if (opt === "cheap") {
        pay(s, cost / 2);
        bump(s, "happiness", 3);
      }
    },
  },
  {
    id: "pet",
    tag: "life",
    once: true,
    chance: (s) => (adult(s) && s.age >= 22 && s.age <= 65 ? 0.025 : 0),
    build: (s, c) => {
      const pet = c.r.pick(["dog", "cat"]);
      const yearly = pet === "dog" ? 0.04 : 0.025;
      return {
        title: c.r.pick([`A ${pet} needs a home`, "A new friend?"]),
        body: `A shelter near you has a ${pet} that needs a home. Food, vets and care come to about ${fmt(s, yearly * c.w)} a year.`,
        options: [o("adopt", "Adopt", "Years of company"), o("foster", "Foster for a few months", "Free, and you can say goodbye"), o("no", "Not now")],
        payload: { pet, yearly },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "adopt") {
        commit(s, { key: "pet", label: `Your ${p.pet}`, wage: -Number(p.yearly), until: s.year + 12, happiness: 1 });
        followUp(s, "pet_sick", c.r.int(5, 9), { pet: p.pet });
        log(s, `You adopt a ${p.pet}.`, "milestone");
      } else if (opt === "foster") bump(s, "happiness", 2);
    },
  },
  {
    id: "cosign",
    tag: "money",
    once: true,
    chance: (s) => (adult(s) && s.age >= 25 && s.age <= 55 && s.access.bank ? 0.04 : 0),
    build: (s, c) => {
      const amt = 0.8 * c.w;
      const what = c.r.pick(["car loan", "loan to open a café", "mortgage", "loan for a delivery van"]);
      return {
        title: "Will you co-sign?",
        body: `An old friend needs a co-signer for a ${what}: ${fmt(s, amt)}. If they don't pay, you do.`,
        options: [
          o("sign", "Co-sign", "Most people pay. Some don't"),
          o("lend", `Lend ${fmt(s, amt * 0.3)} yourself instead`, "Smaller, and on your terms"),
          o("no", "Say no", "The friendship cools"),
        ],
        payload: { amt, what },
      };
    },
    resolve: (s, c, p, opt) => {
      const amt = Number(p.amt);
      if (opt === "sign") {
        bump(s, "network", 4);
        if (c.r.chance(0.3)) followUp(s, "cosign_default", c.r.int(1, 3), { amt: amt / W(s), what: p.what });
      } else if (opt === "lend") {
        pay(s, amt * 0.3);
        bump(s, "network", 2);
        if (c.r.chance(0.65)) addDue(s, { key: "lent", year: s.year + 2, wage: (amt * 0.3) / W(s), label: "Your friend repays you", text: "Your friend pays you back:" });
        else followUp(s, "loan_trouble", 2, { who: "friend", amt: (amt * 0.3) / W(s) });
      } else bump(s, "network", -4);
    },
  },
  // ------------------------------------------------------------- everyday life: work
  {
    id: "raise_ask",
    tag: "career",
    cooldown: 5,
    repeats: 0.5,
    chance: (s) => (s.job && !s.retired && s.age >= 23 && s.age <= 60 ? 0.05 : 0),
    build: (s, c) => ({
      title: c.r.pick(["Ask for a raise?", "Pay review"]),
      body: `${c.r.pick(["Your annual review is next week.", "A colleague just told you what they earn. It's more than you.", "You've taken on twice the work since last year."])} You earn ${fmt(s, salary(s))} a year.`,
      options: [
        o("big", "Ask for 15%", "Bold. Might sour things"),
        o("small", "Ask for 5%", "Usually works"),
        o("offer", "Get an offer elsewhere first", "Leverage", s.stats.network < 35 && "You don't know anyone hiring"),
        o("no", "Keep your head down"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (!s.job) return;
      if (opt === "big") {
        if (c.r.chance(0.2 + s.stats.skill / 300)) {
          s.job.mult *= 1.13;
          bump(s, "happiness", 4);
          log(s, "You ask for 15% more, and get it.", "good");
        } else {
          bump(s, "happiness", -3);
          log(s, "You ask for 15% more. Your boss says no, and remembers that you asked.", "bad");
        }
      } else if (opt === "small") {
        if (c.r.chance(0.6)) {
          s.job.mult *= 1.045;
          log(s, "You ask for 5% more, and get it.", "good");
        } else log(s, "You ask for a raise. Not this year, says your boss.", "neutral");
      } else if (opt === "offer") {
        if (c.r.chance(0.5)) {
          s.job.mult *= 1.1;
          log(s, "You get an offer elsewhere, and your employer matches it.", "good");
        } else enqueue(s, "job_offer");
      }
    },
  },
  {
    id: "overtime",
    tag: "career",
    cooldown: 4,
    repeats: 0.5,
    chance: (s) => (s.job && !s.retired && s.age >= 20 && s.age <= 60 ? 0.04 : 0),
    build: (s, c) => ({
      title: c.r.pick(["Overtime", "All hands on deck", "Busy season"]),
      body: `${c.r.pick(["A huge order has come in.", "Half your team is off sick.", "The end-of-year rush is here."])} Overtime this year could add up to ${fmt(s, 0.25 * salary(s))}.`,
      options: [o("all", "Take every shift going", "Money now, health later"), o("some", "Take some", "A bit extra"), o("none", "Go home on time")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (!s.job || opt === "none") return;
      const share = opt === "all" ? 0.25 : 0.1;
      commit(s, { key: "overtime", label: "Overtime", wage: share * s.job.mult, until: s.year, needsJob: true });
      bump(s, "health", opt === "all" ? -4 : -1);
    },
  },
  {
    id: "strike",
    tag: "career",
    cooldown: 8,
    chance: (s) => (s.job?.formal && !s.retired && dev(s) >= 0.35 ? (s.year < 1990 ? 0.05 : 0.02) : 0),
    build: (s, c) => ({
      title: "Strike!",
      body: c.r.pick([
        "Your union votes to walk out until pay catches up with prices.",
        "Management wants longer hours for the same pay. The union says no.",
        "The union calls a strike after the company freezes pay.",
      ]),
      options: [
        o("join", "Join the strike", "No pay while it lasts. Might win a raise"),
        o("lead", "Help organise it", "Good for your friends, risky for your career", s.stats.network < 30 && "You don't have the standing"),
        o("cross", "Keep working", "Full pay, and some cold looks"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (!s.job) return;
      if (opt === "cross") {
        bump(s, "network", -6);
        bump(s, "happiness", -2);
        return;
      }
      s.flags.incomeCut = Math.max(Number(s.flags.incomeCut ?? 0), 0.08);
      bump(s, "network", opt === "lead" ? 8 : 4);
      if (c.r.chance(0.55)) {
        s.job.mult *= opt === "lead" ? 1.08 : 1.06;
        log(s, "Your union strikes, and wins a pay rise.", "good");
      } else log(s, "Your union strikes, and gains nothing.", "bad");
      if (opt === "lead" && c.r.chance(0.2)) {
        bump(s, "happiness", -4);
        log(s, "You helped organise the strike, and management doesn't forget your name.", "bad");
      }
    },
  },
  {
    id: "credit_thief",
    tag: "career",
    cooldown: 10,
    chance: (s) => (s.job && !s.retired && s.age >= 22 && s.age <= 60 ? 0.03 : 0),
    build: () => ({
      title: "Your idea, their name",
      body: "Your manager presents your project to the bosses as their own.",
      options: [
        o("confront", "Confront them", "Could clear the air, or poison it"),
        o("above", "Quietly tell their boss", "Risky politics"),
        o("leave", "Start looking for another job"),
        o("let", "Let it go"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (opt === "confront") {
        if (c.r.chance(0.5)) {
          bump(s, "happiness", 3);
          log(s, "Your manager took credit for your project. You confront them, and they back down.", "good");
        } else {
          bump(s, "happiness", -4);
          log(s, "Your manager took credit for your project. You confront them, and things get frosty.", "bad");
        }
      } else if (opt === "above") {
        if (s.job && c.r.chance(0.45)) {
          s.job.mult *= 1.05;
          bump(s, "network", 4);
          log(s, "Your manager took credit for your project. You tell their boss, who notices you: your pay goes up.", "good");
        } else {
          bump(s, "network", -4);
          log(s, "Your manager took credit for your project. You go over their head, and it backfires.", "bad");
        }
      } else if (opt === "leave") enqueue(s, "job_offer");
      else bump(s, "happiness", -3);
    },
  },
  {
    id: "transfer",
    tag: "career",
    once: true,
    chance: (s) => (s.job?.formal && !s.retired && s.age >= 25 && s.age <= 50 ? 0.04 : 0),
    build: (s, c) => ({
      title: "A transfer",
      body: `Your employer offers you a move to ${c.r.pick(["the capital", "a new branch in another city", "head office", "a new plant across the country"])}, with 15% more pay.${s.partner ? ` ${s.partner.name} would have to move too.` : ""}`,
      options: [o("move", "Move", "More pay, a fresh start"), o("commute", "Take it, but come home at weekends", "More pay, lonely weeks"), o("stay", "Stay where you are")],
    }),
    resolve: (s, c, _p, opt) => {
      if (!s.job || opt === "stay") return;
      if (opt === "move") {
        s.job.mult *= 1.15;
        bump(s, "network", -5);
        bump(s, "happiness", -2);
        if (s.partner?.working && c.r.chance(0.5)) {
          s.partner.working = false;
          log(s, `${s.partner.name} has to give up their job for the move.`, "neutral");
        }
        log(s, "You take a transfer, with 15% more pay, and move for work.", "milestone");
      } else {
        s.job.mult *= 1.12;
        commit(s, { key: "commute", label: "Weekly commuting", wage: -0.04, until: s.year + 3, needsJob: true, happiness: -2 });
        followUp(s, "commute_strain", 2);
      }
    },
  },
  {
    id: "pension_match",
    tag: "money",
    once: true,
    chance: (s) => (s.job?.formal && !s.retired && s.age >= 22 && s.age <= 45 && dev(s) >= 0.6 && s.year >= 1980 ? 0.12 : 0),
    build: () => ({
      title: "Free money?",
      body: "Your employer will match whatever you put into the company pension, up to 5% of your pay.",
      options: [o("max", "Put in 5%", "They add another 5%"), o("some", "Put in 2%", "They add 2%"), o("none", "Not now", "Keep all your pay to spend")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (!s.job || opt === "none") return;
      const rate = opt === "max" ? 0.05 : 0.02;
      commit(s, { key: "match", label: "Your employer's pension match", wage: rate * s.job.mult, until: s.year + 40, needsJob: true });
      log(s, `You join the pension plan. Your employer adds ${pct(rate, 0)} of your pay.`, "money");
    },
  },
  {
    id: "retrain",
    tag: "career",
    once: true,
    chance: (s) => (s.job && !s.retired && s.age >= 30 && s.age <= 50 && s.job.years >= 5 ? 0.04 : 0),
    build: (s) => ({
      title: "A new direction?",
      body: `You've been ${aTitle(s.job!.title)} for ${s.job!.years} years. A year of full-time training could open a different career.`,
      options: [o("course", "Quit and retrain for a year", "No pay for a year, better jobs after"), o("night", "Study at night while you work", "Slower, and tiring"), o("stay", "Stick with what you know")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "course") {
        loseJob(s);
        bump(s, "skill", 10);
        bump(s, "happiness", 2);
        log(s, "You leave your job to retrain.", "milestone");
      } else if (opt === "night") {
        bump(s, "skill", 6);
        bump(s, "health", -2);
        followUp(s, "new_field", 2);
      }
    },
  },
  {
    id: "startup_offer",
    tag: "career",
    once: true,
    chance: (s) => (s.job && !s.retired && s.age >= 24 && s.age <= 42 && s.stats.skill >= 50 && s.year >= 1995 && dev(s) >= 0.5 ? 0.04 : 0),
    build: (s, c) => {
      const name = `${c.r.pick(["Loop", "Kite", "Grid", "Nim", "Quant", "Orb", "Tide"])}${c.r.pick(["ly", "wise", "io", "stack", "labs"])}`;
      const boom = s.year >= 1997 && s.year <= 2000;
      return {
        title: `${name} wants you`,
        body: `${boom ? "A dot-com" : "A young startup"} offers you a job at a quarter less pay, plus shares that could be worth a fortune, or nothing.`,
        options: [
          o("join", "Join", "Less pay now, a lottery ticket"),
          o("advise", "Advise them on the side", "Your evenings, for a sliver of shares"),
          o("stay", "Stay where it's safe"),
        ],
        payload: { name },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "advise") {
        const st = makeStock(s, c.r, true);
        st.name = String(p.name);
        st.value = 0.04 * W(s);
        st.cost = st.value;
        s.stocks.push(st);
        bump(s, "network", 3);
        bump(s, "happiness", -1);
        log(s, `You advise ${st.name} in your evenings, for a sliver of its shares.`, "neutral");
        return;
      }
      if (opt !== "join" || !s.job) return;
      s.job.mult *= 0.75;
      const st = makeStock(s, c.r, true);
      st.name = String(p.name);
      st.value = 0.3 * W(s);
      st.cost = st.value;
      s.stocks.push(st);
      bump(s, "happiness", 3);
      log(s, `You join ${st.name}, for shares and a smaller salary.`, "milestone");
    },
  },
  {
    id: "gig_work",
    tag: "career",
    cooldown: 6,
    repeats: 0.6,
    chance: (s) => (adult(s) && s.year >= 2012 && !s.retired && !s.school && (!s.job || s.job.mult < 0.9) ? 0.06 : 0),
    build: (s, c) => ({
      title: "The apps are hiring",
      body: `Delivery and ride apps sign up anyone with a phone. People say you can make ${fmt(s, 0.2 * c.w)} a year in the evenings.`,
      options: [o("evenings", "Every evening", "More money, less sleep"), o("weekends", "Weekends only"), o("no", "Not for you")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "evenings") commit(s, { key: "gig", label: "App work", wage: 0.2, until: s.year + 2, health: -2, happiness: -1 });
      else if (opt === "weekends") commit(s, { key: "gig", label: "App work", wage: 0.08, until: s.year + 2 });
    },
  },
  {
    id: "industry_trouble",
    tag: "career",
    cooldown: 4,
    chance: (s) => (s.job?.formal && !s.retired && industryGrowth(s.country, s.year, jobIndustry(s), s.macroSeed) <= -0.04 ? 0.6 : 0),
    build: (s, c) => {
      const ind = jobIndustry(s);
      const g = industryGrowth(s.country, s.year, ind, s.macroSeed);
      return {
        title: c.r.pick(["A hiring freeze", "Cuts are coming", `${upperFirst(INDUSTRY_NAMES[ind])} is shedding jobs`]),
        body: `Jobs in ${INDUSTRY_NAMES[ind]} here are down ${pct(-g, 0)} this year. Your employer has frozen hiring, and people are being let go.`,
        options: [
          o("stay", "Keep your head down", "And hope"),
          o("steady", "Move to a steadier employer", "A little less pay, a safer seat for a few years"),
          o("package", "Take the voluntary redundancy package", `${fmt(s, 0.5 * salary(s))}, and you're out`),
          o("retrain", "Start retraining at night", "Another field, in two years"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (!s.job) return;
      if (opt === "steady") {
        s.job.mult *= 0.92;
        s.flags.steadyUntil = s.year + 4;
        log(s, "You move to a steadier employer, for a little less.", "neutral");
      } else if (opt === "package") {
        const pkg = 0.5 * salary(s);
        loseJob(s);
        invest(s, pkg);
        s.flags.searching = s.year + 1;
        log(s, `You take the redundancy package: ${fmt(s, pkg)}.`, "money");
      } else if (opt === "retrain") {
        bump(s, "skill", 3);
        bump(s, "health", -1);
        followUp(s, "new_field", 2);
      } else bump(s, "happiness", -2);
    },
  },
  {
    id: "bidding_war",
    tag: "career",
    cooldown: 3,
    chance: (s) => (s.job?.formal && !s.retired && s.job.years >= 2 && industryGrowth(s.country, s.year, jobIndustry(s), s.macroSeed) >= 0.07 ? 0.3 : 0),
    build: (s, c) => {
      const ind = jobIndustry(s);
      return {
        title: c.r.pick(["Everyone is hiring", "Recruiters keep calling", "A bidding war for you"]),
        body: `Jobs in ${INDUSTRY_NAMES[ind]} here grew ${pct(industryGrowth(s.country, s.year, ind, s.macroSeed), 0)} this year. Three companies want you, and they're competing.`,
        options: [
          o("jump", "Take the best offer", "A quarter more pay, and you're the new hire again"),
          o("raise", "Use it to get a raise where you are", "About an eighth more"),
          o("startup", "Join a startup for shares", "Less pay, a slice of something"),
          o("loyal", "Stay loyal", "Your boss will remember"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (!s.job) return;
      if (opt === "jump") {
        s.job.mult *= 1.25;
        s.job.years = 0; // the last in, the first out if it turns
        s.counters.jobChanges++;
        log(s, `Three companies want you. You jump to the best offer: ${fmt(s, s.job.mult * W(s))} a year.`, "good");
      } else if (opt === "raise") {
        s.job.mult *= 1.12;
        log(s, "Three companies want you. Your employer matches most of it to keep you.", "good");
      } else if (opt === "startup") {
        s.job.mult *= 0.85;
        s.job.years = 0;
        const st = makeStock(s, c.r, true);
        st.value = 0.4 * W(s);
        st.cost = st.value;
        s.stocks.push(st);
        log(s, `You join ${st.name}, for shares and a little less pay.`, "milestone");
      } else {
        bump(s, "network", 4);
        s.flags.steadyUntil = s.year + 3;
        log(s, "Three companies want you. You stay loyal, and your boss notices.", "good");
      }
    },
  },
  {
    id: "dying_trade",
    tag: "career",
    cooldown: 6,
    chance: (s) => {
      const occ = s.job ? OCC[s.job.occ] : null;
      return occ?.fades && !s.retired && s.year >= occ.fades + 2 ? 0.25 : 0;
    },
    build: (s) => {
      const occ = OCC[s.job!.occ];
      const related = occ.related ? OCC[occ.related] : null;
      return {
        title: `Fewer people need ${lc(occ.title)}s`,
        body: `${occ.fadeWhy} Every year there are fewer jobs like yours.`,
        options: [
          o("retrain", "Retrain for something new", "Two years of training", s.age > 50 && "Too late for that"),
          ...(related ? [o("move", `Move into work as ${aTitle(related.title)}`, "Less pay at first, a future")] : []),
          o("hang", "Hang on as long as you can", "The cuts will come"),
          ...(s.age >= 55 ? [o("early", "Retire early", "A smaller pension, starting now")] : []),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (!s.job) return;
      const occ = OCC[s.job.occ];
      if (opt === "retrain") {
        loseJob(s);
        log(s, "You go back to school to learn a new trade.", "milestone");
        enqueue(s, "choose_trade", { retrain: true });
      } else if (opt === "move" && occ.related) {
        const to = OCC[occ.related];
        takeJob(s, { occ: to.id, title: titleAt(to, 0), mult: Math.min(s.job.mult * 0.9, payMultiple(s, to, c.r)), employer: "a new employer", level: 0 });
        log(s, `You move into work as ${aTitle(to.title)}.`, "neutral");
      } else if (opt === "early") {
        s.pension = pensionFor(s) * 0.8;
        loseJob(s);
        s.retired = true;
        log(s, `You retire early, at ${s.age}.`, "milestone");
      }
    },
  },
  // ------------------------------------------------------------- everyday life: money
  {
    id: "windfall",
    tag: "money",
    cooldown: 8,
    repeats: 0.4,
    chance: (s) => (adult(s) ? 0.03 : 0),
    build: (s, c) => {
      const kinds = [
        { title: "A tax refund", body: "You overpaid tax for years. The refund arrives", wage: 0.15 },
        { title: "A bonus", body: "Your team had a record year. Your bonus is", wage: 0.3, job: true },
        { title: "A prize draw", body: "You win a prize draw you'd forgotten you entered", wage: 0.2 },
        { title: "An old debt repaid", body: "Someone who owed you money for years finally pays it back", wage: 0.1 },
      ].filter((k) => !k.job || s.job);
      const k = c.r.pick(kinds);
      const amt = k.wage * c.w;
      return {
        title: k.title,
        body: `${k.body}: ${fmt(s, amt)}.`,
        options: [
          o("invest", "Invest it"),
          o("debt", "Pay down debt", undefined, s.consumerDebt + s.studentDebt <= 0 && "You don't owe anything"),
          o("treat", "Treat yourself"),
          o("share", "Share it with family"),
        ],
        payload: { amt },
      };
    },
    resolve: (s, _c, p, opt) => {
      const amt = Number(p.amt);
      if (opt === "invest") invest(s, amt);
      else if (opt === "debt") {
        const a = Math.min(s.consumerDebt, amt);
        s.consumerDebt -= a;
        const b = Math.min(s.studentDebt, amt - a);
        s.studentDebt -= b;
        if (amt - a - b > 0) invest(s, amt - a - b);
      } else if (opt === "treat") bump(s, "happiness", 5);
      else {
        bump(s, "network", 4);
        bump(s, "happiness", 2);
      }
    },
  },
  {
    id: "refinance",
    tag: "money",
    cooldown: 4,
    chance: (s) => (s.properties.some((p) => p.mortgage > 0 && p.rate - mortgageRate(s) >= 0.01) ? 0.4 : 0),
    build: (s) => {
      const p = s.properties.filter((x) => x.mortgage > 0).sort((a, b) => b.rate - a.rate)[0];
      if (!p) return null;
      const now = mortgageRate(s);
      return {
        title: "Rates have fallen",
        body: `Your mortgage costs ${pct(p.rate, 1)} a year. New loans cost ${pct(now, 1)}. Switching would cut your payments from ${fmt(s, p.payment)} to about ${fmt(s, annuity(p.mortgage, now, 20))} a year, for a fee of ${fmt(s, 0.01 * p.mortgage)}.`,
        options: [
          o("refi", "Refinance"),
          o("cashout", "Refinance and borrow 20% more", `${fmt(s, 0.2 * p.mortgage)} to spend or invest`),
          o("keep", "Keep the loan you have"),
        ],
        payload: { id: p.id },
      };
    },
    resolve: (s, _c, payload, opt) => {
      const p = s.properties.find((x) => x.id === payload.id);
      if (!p || opt === "keep") return;
      const now = mortgageRate(s);
      pay(s, 0.01 * p.mortgage);
      if (opt === "cashout") {
        const extra = 0.2 * p.mortgage;
        p.mortgage += extra;
        invest(s, extra);
      }
      p.rate = now;
      p.payment = annuity(p.mortgage, now, 20);
      log(s, `You refinance at ${pct(now, 1)}.`, "money");
    },
  },
  {
    id: "adviser",
    tag: "money",
    once: true,
    chance: (s, c) => (adult(s) && s.age >= 35 && s.age <= 75 && dev(s) >= 0.5 && liquid(s) >= 4 * c.w ? 0.06 : 0),
    build: (s) => ({
      title: "A financial adviser calls",
      body: `A polished adviser offers to manage your ${fmt(s, liquid(s))} for 1.5% a year. "You can't time the market. I can."`,
      options: [
        o("hand", "Hand it over", "1.5% a year, every year"),
        o("index", "Buy a cheap index fund yourself", "A tenth of the cost", !s.access.localEq && !s.access.globalEq && "You can't reach the stock market"),
        o("no", "Keep doing what you're doing"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "hand") {
        s.flags.adviser = true;
        move(s, ["cash", "usd", "gold"], s.access.localEq ? "localEq" : "bonds", 0.5);
        log(s, "An adviser now manages your savings.", "money");
      } else if (opt === "index") move(s, ["cash", "bonds"], s.access.globalEq ? "globalEq" : "localEq", 0.5);
    },
  },
  {
    id: "fixer_upper",
    tag: "money",
    cooldown: 10,
    repeats: 0.5,
    chance: (s, c) => (adult(s) && s.age >= 28 && s.age <= 62 && liquid(s) >= 1.2 * c.w ? 0.03 : 0),
    build: (s, c) => {
      const price = homePrice(s) * c.r.range(0.35, 0.55);
      const reno = 0.25 * price;
      const rent = mortgageQuote(s, price);
      return {
        title: "A fixer-upper",
        body: `A run-down flat nearby is for sale for ${fmt(s, price)}. It needs about ${fmt(s, reno)} of work.`,
        options: [
          o("flip", "Buy it, fix it, sell it", "Most flips make money. Some don't", liquid(s) < price + reno && "You don't have the cash"),
          o("rent", "Buy it, fix it, rent it out", "Steady rent", (!rent.ok || liquid(s) < rent.down + reno) && (rent.reason ?? "You don't have the cash")),
          o("pass", "Pass"),
        ],
        payload: { price, reno },
      };
    },
    resolve: (s, c, p, opt) => {
      const price = Number(p.price);
      const reno = Number(p.reno);
      if (opt === "flip") {
        pay(s, price + reno);
        const mult = c.r.chance(0.7) ? c.r.range(1.1, 1.35) : c.r.range(0.75, 0.95);
        addDue(s, { key: `flip${s.year}`, year: s.year + 2, wage: ((price + reno) * mult) / W(s), label: "Your renovation project", text: "You sell the renovated flat for" });
        if (c.r.chance(0.5)) followUp(s, "reno_surprise", 1, { key: `flip${s.year}`, price, reno });
        log(s, "You buy a wreck and start knocking down walls.", "money");
      } else if (opt === "rent" && buyProperty(s, "rental", price)) {
        pay(s, reno);
        const flat = s.properties[s.properties.length - 1];
        flat.value *= 1.15;
        if (c.r.chance(0.5)) followUp(s, "reno_surprise", 1, { id: flat.id, price, reno });
        else watchRental(s, c.r);
        log(s, "You renovate a flat and rent it out.", "money");
      }
    },
  },
  {
    id: "savings_circle",
    tag: "money",
    cooldown: 8,
    repeats: 0.6,
    chance: (s, c) => (adult(s) && s.age >= 20 && s.age <= 65 && dev(s) < 0.7 && liquid(s) + s.cashHome >= 0.3 * c.w ? 0.06 : 0),
    build: (s, c) => {
      const name = SAVINGS_CIRCLES[s.country];
      const pot = 0.3 * c.w;
      return {
        title: name ? `Join the ${name}?` : "A savings circle",
        body: `${name ? `Your neighbours' ${name}` : "A savings circle at the market"}: ten members each put in ${fmt(s, pot / 10)} a month, and every month one member takes the whole pot.`,
        options: [
          o("join", "Join and wait your turn", "Forced saving. Now and then an organiser runs off"),
          o("first", "Join and ask for the first pot", "Money now, paid back over the year", s.stats.network < 40 && "They don't know you well enough yet"),
          o("no", "Keep your money where you can see it"),
        ],
        payload: { pot },
      };
    },
    resolve: (s, c, p, opt) => {
      const pot = Number(p.pot);
      if (opt === "join") {
        pay(s, pot);
        bump(s, "network", 3);
        s.flags.saver = true;
        const ok = c.r.chance(0.92);
        addDue(s, { key: `circle${s.year}`, year: s.year + 1, wage: (ok ? pot : pot * 0.3) / W(s), label: "Your savings circle", text: ok ? "Your turn comes. The pot pays out" : "The organiser vanishes. You get back only" });
      } else if (opt === "first") {
        invest(s, pot);
        bump(s, "network", 2);
        addDue(s, { key: `circle${s.year}`, year: s.year + 1, wage: -(pot * 1.02) / W(s), label: "Your savings circle", text: "You pay your share back into the circle:" });
      }
    },
  },
  {
    id: "microloan",
    tag: "money",
    cooldown: 8,
    chance: (s) => (adult(s) && s.age >= 20 && s.age <= 55 && dev(s) < 0.5 && !s.business && (!s.job || s.job.mult < 1) ? 0.05 : 0),
    build: (s, c) => {
      const amt = 0.3 * c.w;
      const farm = (nearest(s.country, "agr", s.year) ?? 30) > 35;
      const what = farm ? c.r.pick(["a cow", "seed and fertiliser for a bigger harvest", "a water pump"]) : c.r.pick(["a sewing machine", "stock for a small kiosk", "a second-hand motorbike to carry passengers"]);
      return {
        title: "A microloan",
        body: `A microfinance group offers you ${fmt(s, amt)} at 30% a year, to buy ${what}.`,
        options: [o("invest", `Borrow and buy ${what}`, "Could lift your income for years"), o("family", "Borrow for the family's needs", "Easier months, then the debt"), o("no", "Don't borrow")],
        payload: { amt },
      };
    },
    resolve: (s, c, p, opt) => {
      const amt = Number(p.amt);
      if (opt === "no") return;
      s.consumerDebt += amt;
      if (opt === "family") {
        bump(s, "happiness", 3);
        return;
      }
      const works = c.r.chance(0.65);
      commit(s, { key: "microloan", label: "Your microloan's investment", wage: works ? 0.15 : 0.03, until: s.year + 6 });
      bump(s, "skill", 2);
      log(s, works ? "The loan pays for itself, and more." : "The investment barely covers the loan.", works ? "good" : "bad");
    },
  },
  {
    id: "farmland",
    tag: "money",
    once: true,
    chance: (s, c) => (adult(s) && s.age >= 25 && s.age <= 60 && dev(s) < 0.6 && (nearest(s.country, "agr", s.year) ?? 30) > 25 && liquid(s) + s.cashHome >= 0.4 * c.w ? 0.08 : 0),
    build: (s, c) => {
      const price = 2 * c.w;
      const q = mortgageQuote(s, price);
      return {
        title: "Land for sale",
        body: `A plot of farmland near your village is for sale for ${fmt(s, price)}. Farmers would rent it from you.`,
        options: [
          o("land", "Buy the land", "Land rarely loses its value", !q.ok && (q.reason ?? "You can't afford it")),
          o("animals", "Buy cattle instead", `${fmt(s, 0.4 * c.w)}: milk and calves to sell`, liquid(s) + s.cashHome < 0.4 * c.w && "You don't have the cash"),
          o("no", "Keep your savings"),
        ],
        payload: { price },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "land") {
        if (buyProperty(s, "rental", Number(p.price))) {
          s.properties[s.properties.length - 1].use = "farm";
          log(s, "You buy a plot of farmland.", "milestone");
        }
      } else if (opt === "animals") {
        if (s.cashHome > 0) {
          s.holdings.cash += s.cashHome;
          s.cashHome = 0;
        }
        pay(s, 0.4 * W(s));
        commit(s, { key: "livestock", label: "Your cattle", wage: 0.12, until: s.year + c.r.int(4, 9) });
        log(s, "You buy cattle.", "money");
      }
    },
  },
  {
    id: "remit",
    tag: "life",
    cooldown: 6,
    repeats: 0.6,
    chance: (s) => (adult(s) && s.counters.moves > 0 && s.country !== s.birthCountry && devLevel(s.birthCountry, s.year) < dev(s) ? 0.12 : 0),
    build: (s) => ({
      title: "Money for home",
      body: `Your family back in ${countryIn(s.birthCountry)} is struggling. Everyone there assumes you're rich now.`,
      options: [o("monthly", "Send a tenth of your pay every month", "For the next five years"), o("lump", `Send ${fmt(s, 0.2 * W(s))} once`), o("no", "You can't right now")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "monthly") commit(s, { key: "remit", label: "Money sent home", wage: -0.1 * (s.job?.mult ?? 0.5), until: s.year + 5, happiness: 1 });
      else if (opt === "lump") {
        pay(s, 0.2 * W(s));
        bump(s, "network", 3);
      } else bump(s, "happiness", -3);
    },
  },
  {
    id: "charity",
    tag: "money",
    cooldown: 10,
    repeats: 0.6,
    chance: (s, c) => (adult(s) && s.age >= 40 && liquid(s) >= 3 * c.w ? 0.05 : 0),
    build: (s, c) => {
      const cause = c.r.pick(["The hospital where you were born", "The school you went to", "Relief for an earthquake abroad", "A shelter in your town", "Research into the illness that took a friend"]);
      return {
        title: "A cause close to your heart",
        body: `${cause} is raising money.`,
        options: [o("big", `Give ${fmt(s, 0.05 * liquid(s))}`, "A twentieth of your savings"), o("small", `Give ${fmt(s, 0.01 * liquid(s))}`), o("time", "Give your time instead"), o("no", "Not this time")],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (opt === "big") {
        pay(s, 0.05 * liquid(s));
        bump(s, "happiness", 5);
        bump(s, "network", 3);
      } else if (opt === "small") {
        pay(s, 0.01 * liquid(s));
        bump(s, "happiness", 2);
      } else if (opt === "time") {
        bump(s, "happiness", 3);
        bump(s, "network", 4);
      }
    },
  },
  {
    id: "holiday_home",
    tag: "money",
    once: true,
    chance: (s, c) => (adult(s) && s.age >= 45 && s.age <= 70 && dev(s) >= 0.55 && liquid(s) >= 6 * c.w ? 0.06 : 0),
    build: (s, c) => {
      const where = c.r.pick(["by the sea", "on a lake", "in the mountains", "in the countryside"]);
      const price = homePrice(s) * c.r.range(0.5, 0.8);
      return {
        title: "A place to escape to",
        body: `A cottage ${where} is for sale for ${fmt(s, price)}.`,
        options: [o("keep", "Buy it for yourself", "Holidays for life, upkeep every year"), o("let", "Buy it and rent it to holidaymakers", "Some income, some hassle"), o("no", "Keep renting your holidays")],
        payload: { price },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "no" || !buyProperty(s, "rental", Number(p.price))) return;
      if (opt === "keep") {
        s.properties[s.properties.length - 1].personal = true;
        s.properties[s.properties.length - 1].use = "holiday";
        commit(s, { key: "cottage", label: "Upkeep on the cottage", wage: -0.04, until: s.year + 30, happiness: 1 });
      } else watchRental(s, c.r);
      log(s, opt === "keep" ? "You buy a holiday cottage." : "You buy a cottage to let.", "milestone");
    },
  },
  {
    id: "annuity_offer",
    tag: "money",
    once: true,
    chance: (s, c) => (adult(s) && dev(s) >= 0.6 && Math.abs(s.age - retirementAge(s)) <= 1 && liquid(s) >= 4 * c.w ? 0.5 : 0),
    build: (s) => {
      const rate = annuityRate(s);
      const part = liquid(s) / 3;
      return {
        title: "Income for life?",
        body: `An insurer will turn a third of your savings, ${fmt(s, part)}, into ${fmt(s, part * rate)} a year for as long as you live.`,
        options: [
          o("buy", "Buy the annuity", "You can't run out, but it's gone when you are"),
          o("some", "Buy a smaller one", `A sixth of your savings, for ${fmt(s, (part / 2) * rate)} a year`),
          o("keep", "Keep it invested"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (opt !== "buy" && opt !== "some") return;
      const got = raiseCash(s, liquid(s) / (opt === "buy" ? 3 : 6));
      s.pension += (got * annuityRate(s)) / W(s);
      log(s, `You buy an annuity paying ${fmt(s, got * annuityRate(s))} a year.`, "money");
    },
  },
  {
    id: "downsize",
    tag: "money",
    once: true,
    chance: (s) => (adult(s) && s.age >= 60 && s.age <= 82 && s.properties.some((p) => p.kind === "home") && !s.kids.some((k) => s.year - k.born < 22) ? 0.1 : 0),
    build: (s) => {
      const home = s.properties.find((p) => p.kind === "home")!;
      return {
        title: "The house feels big now",
        body: `Your home is worth about ${fmt(s, home.value)}. A smaller place would cost about half that.`,
        options: [o("down", "Sell and move somewhere smaller", "Free up the difference"), o("room", "Rent out a spare room", "A lodger, and some income"), o("stay", "Stay put", "Memories in every room")],
      };
    },
    resolve: (s, _c, _p, opt) => {
      const home = s.properties.find((p) => p.kind === "home");
      if (!home || opt === "stay") return;
      if (opt === "room") {
        commit(s, { key: "lodger", label: "Rent from a lodger", wage: 0.06, until: s.year + 10 });
        return;
      }
      const value = home.value;
      sellProperty(s, home.id);
      if (buyProperty(s, "home", value * 0.5)) log(s, "You sell up and move somewhere smaller.", "milestone");
      else log(s, "You sell the house and rent instead.", "milestone");
    },
  },
  // ------------------------------------------------------------- everyday life: family and health
  {
    id: "school_choice",
    tag: "life",
    forced: true,
    once: true,
    chance: (s) => (adult(s) && dev(s) >= 0.3 && s.kids.some((k) => s.year - k.born === 5) ? 1 : 0),
    build: (s, c) => {
      const kid = s.kids.find((k) => s.year - k.born === 5)!;
      return {
        title: `${kid.name} starts school`,
        body: "Where should they go?",
        options: [
          o("private", "A private school", `About ${fmt(s, 0.25 * c.w)} a year until they're eighteen`),
          o("area", "Move near the best state school", `About ${fmt(s, 0.06 * c.w)} a year more in rent or mortgage`),
          o("local", "The school down the road", "Free"),
        ],
        payload: { name: kid.name },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "private") commit(s, { key: `school:${p.name}`, label: `${p.name}'s school fees`, wage: -0.25, until: s.year + 12 });
      else if (opt === "area") commit(s, { key: `school:${p.name}`, label: "Living near a good school", wage: -0.06, until: s.year + 12 });
    },
  },
  {
    id: "kid_hobby",
    tag: "life",
    once: true,
    chance: (s) => (adult(s) && s.kids.some((k) => s.year - k.born >= 8 && s.year - k.born <= 12) ? 0.3 : 0),
    build: (s, c) => {
      const kid = c.r.pick(s.kids.filter((k) => s.year - k.born >= 8 && s.year - k.born <= 12));
      const what = c.r.pick(["piano lessons", "to join a football club", "swimming lessons", "ballet classes", s.year >= 2005 ? "a coding camp" : "a chess club", "a drum kit"]);
      return {
        title: c.r.pick([`${kid.name} has a request`, `Something ${kid.name} really wants`]),
        body: `${kid.name} wants ${what}. It would cost about ${fmt(s, 0.04 * c.w)} a year.`,
        options: [o("pay", "Pay for it"), o("cheap", "Find something cheaper", `About ${fmt(s, 0.015 * c.w)} a year`), o("no", "Not this year")],
        payload: { name: kid.name },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "pay") commit(s, { key: `hobby:${p.name}`, label: `${p.name}'s lessons`, wage: -0.04, until: s.year + 6, happiness: 1 });
      else if (opt === "cheap") commit(s, { key: `hobby:${p.name}`, label: `${p.name}'s club`, wage: -0.015, until: s.year + 6 });
      else bump(s, "happiness", -1);
    },
  },
  {
    id: "boomerang",
    tag: "life",
    cooldown: 10,
    chance: (s) => (adult(s) && s.age >= 48 && s.kids.some((k) => s.year - k.born >= 22 && s.year - k.born <= 34) ? 0.04 : 0),
    build: (s, c) => {
      const kid = c.r.pick(s.kids.filter((k) => s.year - k.born >= 22 && s.year - k.born <= 34));
      return {
        title: `${kid.name} wants to come home`,
        body: `${kid.name} has lost their job and wants to move back in for a while.`,
        options: [o("yes", "Of course", `About ${fmt(s, 0.08 * c.w)} a year in extra costs`), o("rent", `Help with their rent instead`, fmt(s, 0.3 * c.w)), o("no", "They need to stand on their own feet")],
        payload: { name: kid.name },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "yes") commit(s, { key: "boomerang", label: `${p.name} back home`, wage: -0.08, until: s.year + 2, happiness: 1 });
      else if (opt === "rent") pay(s, 0.3 * W(s));
      else bump(s, "happiness", -3);
    },
  },
  {
    id: "fitness",
    tag: "life",
    cooldown: 10,
    repeats: 0.4,
    chance: (s) => (adult(s) && s.age >= 25 && s.age <= 70 ? 0.035 : 0),
    build: (s, c) => ({
      title: c.r.pick(["New Year's resolution", "Getting out of shape", "Your doctor's advice"]),
      body: "Climbing the stairs leaves you out of breath.",
      options: [
        o("gym", "Join a gym", `${fmt(s, 0.025 * c.w)} a year`),
        o("trainer", "Hire a personal trainer for a year", fmt(s, 0.08 * c.w)),
        o("run", "Start running in the park", "Free"),
        o("later", "Maybe next year"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (opt === "gym") commit(s, { key: "gym", label: "Gym membership", wage: -0.025, until: s.year + 2, health: c.r.chance(0.5) ? 2 : 0.5 });
      else if (opt === "trainer") {
        pay(s, 0.08 * W(s));
        bump(s, "health", 6);
      } else if (opt === "run") bump(s, "health", c.r.chance(0.6) ? 4 : 1);
    },
  },
  {
    id: "smoking",
    tag: "life",
    once: true,
    chance: (s) => (s.age >= 16 && s.age <= 22 ? (s.year < 1990 ? 0.12 : 0.06) : 0),
    build: () => ({
      title: "Want one?",
      body: "Your friends are passing round cigarettes.",
      options: [o("start", "Take one, and keep taking them", "Everyone does"), o("parties", "Only at parties"), o("no", "No thanks")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "start") {
        s.flags.smoker = true;
        commit(s, { key: "smoking", label: "Cigarettes", wage: -0.02, until: s.year + 60, health: -1 });
      } else if (opt === "parties") bump(s, "network", 1);
    },
  },
  {
    id: "quit_smoking",
    tag: "life",
    cooldown: 5,
    chance: (s) => (s.flags.smoker && s.age >= 30 ? 0.12 : 0),
    build: () => ({
      title: "Time to quit?",
      body: "Your doctor listens to your chest and frowns.",
      options: [o("quit", "Quit cold turkey", "A miserable few months"), o("patches", "Quit with nicotine patches", "Easier, costs a little"), o("keep", "Keep smoking")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "keep") {
        bump(s, "health", -2);
        return;
      }
      if (opt === "patches") pay(s, 0.02 * W(s));
      else bump(s, "happiness", -3);
      s.flags.smoker = false;
      s.recurring = (s.recurring ?? []).filter((x) => x.key !== "smoking");
      log(s, "You stop smoking.", "good");
    },
  },
  {
    id: "checkup",
    tag: "life",
    cooldown: 8,
    repeats: 0.4,
    chance: (s) => (adult(s) && s.age >= 45 && s.age <= 80 && dev(s) >= 0.4 ? 0.04 : 0),
    build: (s, c) => ({
      title: "A health check",
      body: `A clinic offers a full check-up, scans and all, for ${fmt(s, 0.04 * c.w)}.`,
      options: [o("full", "Get the full check", "Catch things early"), o("basic", "Just the basic tests", fmt(s, 0.01 * c.w)), o("skip", "You feel fine")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "full") {
        pay(s, 0.04 * W(s));
        bump(s, "health", 3);
      } else if (opt === "basic") {
        pay(s, 0.01 * W(s));
        bump(s, "health", 1);
      }
    },
  },
  {
    id: "romance_scam",
    tag: "money",
    cooldown: 10,
    chance: (s, c) => (adult(s) && s.age >= 55 && !s.partner && s.year >= 2005 && liquid(s) >= c.w ? 0.03 : 0),
    build: (s) => ({
      title: "Someone lovely online",
      body: `For months you've been writing to someone kind and funny abroad. Now they need ${fmt(s, 0.3 * liquid(s))} for a flight to come and meet you.`,
      options: [o("send", "Send the money"), o("video", "Ask for a video call first"), o("block", "Block them")],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "send") {
        const lost = raiseCash(s, 0.3 * liquid(s));
        s.counters.scams++;
        bump(s, "happiness", -10);
        log(s, `They never come. ${fmt(s, lost)} is gone.`, "bad");
      } else if (opt === "video") log(s, "Your online love's camera never works. You stop writing.", "neutral");
    },
  },
  // ------------------------------------------------------------- moments in history
  {
    id: "british_gas",
    tag: "market",
    once: true,
    chance: (s, c) => (s.country === "GBR" && s.year === 1986 && adult(s) && liquid(s) >= 0.2 * c.w ? 0.7 : 0),
    build: (s, c) => ({
      title: "Tell Sid",
      body: "Adverts everywhere: British Gas is selling its shares to the public. 'If you see Sid, tell him.'",
      options: [
        o("big", "Apply for as many as they'll give you", fmt(s, 0.15 * c.w)),
        o("small", "Apply for a few", fmt(s, 0.05 * c.w)),
        o("pass", "Shares aren't for people like you"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (opt === "pass") return;
      const st = makeStock(s, c.r);
      Object.assign(st, { name: "British Gas", sector: "Gas", pitch: "Privatised", beta: 0.8, drift: 0.02, vol: 0.2, hazard: 0, boost: undefined, boostUntil: undefined });
      if (buyStock(s, st, (opt === "big" ? 0.15 : 0.05) * W(s))) {
        st.value *= 1.2; // the first day's jump
        log(s, "You get your British Gas shares. They jump on the first day.", "good");
      }
    },
  },
  {
    id: "vouchers",
    tag: "market",
    once: true,
    chance: (s) => (s.country === "RUS" && (s.year === 1992 || s.year === 1993) && adult(s) ? 0.9 : 0),
    build: () => ({
      title: "Your share of the country",
      body: "Every citizen gets a privatisation voucher with a face value of 10,000 rubles, to swap for shares in the companies the state is selling.",
      options: [
        o("sell", "Sell it for cash", "A few bottles of vodka's worth"),
        o("fund", "Put it in a voucher fund", "Funds promise big returns"),
        o("shares", "Swap it for shares in a big energy company", "If it survives, who knows"),
      ],
    }),
    resolve: (s, c, _p, opt) => {
      if (opt === "sell") {
        invest(s, 0.02 * W(s));
        return;
      }
      if (opt === "fund") {
        if (c.r.chance(0.3)) addDue(s, { key: "voucherfund", year: s.year + 3, wage: 0.06, label: "Your voucher fund", text: "Your voucher fund pays out" });
        else log(s, "Your voucher fund quietly disappears.", "bad");
        return;
      }
      const st = makeStock(s, c.r);
      Object.assign(st, { name: "An energy giant", sector: "Oil and gas", pitch: "Voucher privatisation", beta: 1.3, drift: 0.12, vol: 0.5, hazard: 0.03, value: 0.02 * W(s), cost: 0, boost: undefined, boostUntil: undefined });
      s.stocks.push(st);
      log(s, "You swap your voucher for shares in an energy company.", "money");
    },
  },
  {
    id: "house_boom",
    tag: "market",
    once: true,
    chance: (s, c) => (["USA", "ESP", "IRL", "GBR"].includes(s.country) && s.year >= 2004 && s.year <= 2006 && adult(s) && s.age >= 25 && liquid(s) >= c.w ? 0.25 : 0),
    build: (s) => {
      const price = homePrice(s) * 0.8;
      const q = mortgageQuote(s, price);
      return {
        title: "Everyone is buying",
        body: `House prices have soared for years. Your neighbour owns three flats bought off-plan. A new flat would cost ${fmt(s, price)}.`,
        options: [
          o("buy", "Buy one to let, with a big mortgage", "Prices only go up, they say", !q.ok && (q.reason ?? "The bank says no")),
          o("sell", "Sell your own home and rent", "Cash in near the top, if this is the top", !s.properties.some((x) => x.kind === "home") && "You don't own a home"),
          o("stay", "Stay out of it"),
        ],
        payload: { price },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "buy" && buyProperty(s, "rental", Number(p.price))) {
        watchRental(s, c.r, true);
        log(s, "You buy a flat to let at the top of the boom.", "money");
      }
      const home = s.properties.find((x) => x.kind === "home");
      if (opt === "sell" && home) {
        sellProperty(s, home.id);
        log(s, "You sell your home at the height of the boom and rent instead.", "money");
      }
    },
  },
  {
    id: "lockdown",
    tag: "life",
    forced: true,
    once: true,
    chance: (s) => (s.year === 2020 && adult(s) && (s.job || s.business) && !s.retired ? 0.8 : 0),
    build: () => ({
      title: "Lockdown",
      body: "The pandemic shuts offices, shops and restaurants. Nobody knows for how long.",
      options: [
        o("home", "Work from home and save", "Nowhere to spend money anyway"),
        o("deliver", "Pick up delivery work", "Busy, and risky"),
        o("learn", "Use the time to learn something", "Skill"),
        o("wait", "Wait it out"),
      ],
    }),
    resolve: (s, _c, _p, opt) => {
      if (opt === "home") {
        commit(s, { key: "lockdown", label: "Lockdown savings", wage: 0.06, until: s.year });
        bump(s, "happiness", -3);
      } else if (opt === "deliver") {
        commit(s, { key: "lockdown", label: "Delivery work", wage: 0.1, until: s.year });
        bump(s, "health", -2);
      } else if (opt === "learn") bump(s, "skill", 5);
      else bump(s, "happiness", -2);
    },
  },
  // ------------------------------------------------------------- choices that come back
  {
    id: "cosign_default",
    tag: "money",
    followUp: true,
    build: (s, c, p) => {
      const owed = Number(p.amt) * c.w * c.r.range(0.6, 0.9);
      return {
        title: "Your friend stopped paying",
        body: `Your friend has stopped paying the ${String(p.what ?? "loan")} you co-signed. The bank wants the ${fmt(s, owed)} still owed, from you.`,
        options: [
          o("pay", "Pay it off now", "Clean, and expensive"),
          o("spread", "Take over the payments", `${fmt(s, (owed * 1.12) / 3)} a year for three years`),
          o("rescue", "Help them get back on their feet", `${fmt(s, owed / 3)} now. They may manage the rest`),
          o("refuse", "Refuse, and let the bank chase you", "The debt stays, and your credit is ruined for years"),
        ],
        payload: { owed },
      };
    },
    resolve: (s, c, p, opt) => {
      const owed = Number(p.owed);
      if (opt === "pay") {
        pay(s, owed);
        bump(s, "network", -2);
        log(s, `You pay off your friend's loan: ${fmt(s, owed)}.`, "money");
      } else if (opt === "spread") {
        commit(s, { key: "cosigned", label: "Your friend's loan", wage: -(owed * 1.12) / 3 / W(s), until: s.year + 2 });
        log(s, "Your friend stops paying the loan you co-signed. You take over the payments.", "money");
      } else if (opt === "rescue") {
        pay(s, owed / 3);
        if (c.r.chance(0.55)) {
          bump(s, "network", 6);
          log(s, "With your help, your friend gets back on their feet and pays the rest.", "good");
        } else {
          addDue(s, { key: "cosign", year: s.year + 1, wage: -((owed * 2) / 3) / W(s), label: "Your friend's loan", text: "Your friend falls behind again. The bank collects" });
          log(s, "Your friend stops paying the loan you co-signed. You pay a third and hope for the best.", "neutral");
        }
      } else {
        s.consumerDebt += owed * 1.15;
        s.creditLockUntil = Math.max(s.creditLockUntil, s.year + 5);
        delete s.flags.goodCredit;
        bump(s, "network", -6);
        log(s, "Your friend stops paying the loan you co-signed. You refuse, and the debt goes to collectors, your credit with it.", "bad");
      }
    },
  },
  {
    id: "loan_trouble",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      const amt = Number(p.amt) * c.w;
      const sib = p.who === "sibling";
      const goods = c.r.pick(dev(s) >= 0.5 ? ["car", "motorbike", "boat"] : ["motorbike", "goats", "sewing machine"]);
      return {
        title: sib ? "Your sibling can't pay you back" : "Your friend can't pay you back",
        body: `You lent ${sib ? "your sibling" : "your friend"} ${fmt(s, amt)}. ${c.r.pick(["The business didn't make it.", "They lost their job.", "Things have been hard since their divorce.", "They say next year will be better."])} The money isn't there.`,
        options: [
          o("forgive", "Write it off", "Keep the peace"),
          o("wait", "Give them two more years", "They might manage"),
          o("goods", `Take their ${goods} instead`, "Worth about half, and hard feelings"),
          o("press", "Insist on it", sib ? "Even if it splits the family" : "Even if it ends the friendship"),
        ],
        payload: { amt, sib },
      };
    },
    resolve: (s, c, p, opt) => {
      const amt = Number(p.amt);
      if (opt === "forgive") {
        bump(s, "network", 4);
        log(s, `${p.sib ? "Your sibling" : "Your friend"} can't pay you back. You let the debt go.`, "neutral");
      } else if (opt === "wait") {
        if (c.r.chance(0.5)) addDue(s, { key: `repaid${s.year}`, year: s.year + 2, wage: amt / W(s), label: "A loan repaid at last", text: "They pay you back at last:" });
        log(s, `${p.sib ? "Your sibling" : "Your friend"} can't pay you back. You give them more time.`, "neutral");
      } else if (opt === "goods") {
        invest(s, amt * 0.5);
        bump(s, "network", -5);
        bump(s, "happiness", -2);
        log(s, `${p.sib ? "Your sibling" : "Your friend"} can't pay you back. You take what they have instead of the money.`, "money");
      } else {
        const got = c.r.chance(0.5);
        if (got) invest(s, amt * 0.7);
        bump(s, "network", p.sib ? -10 : -7);
        bump(s, "happiness", -4);
        log(s, `${got ? "You get most of it back" : "You get nothing back"}, and ${p.sib ? "family dinners are never the same" : "lose a friend"}.`, "bad");
      }
    },
  },
  {
    id: "startup_exit",
    tag: "market",
    followUp: true,
    build: (s, c, p) => {
      const st = s.stocks.find((x) => x.id === p.id && x.alive);
      if (!st) return null;
      const buyer = makeStock(s, c.r);
      const mult = st.cost > 0 ? st.value / st.cost : 0;
      const yours = st.sector === "Your employer";
      return {
        title: yours ? "Your company is being bought" : `${st.name} is being bought`,
        body: `${buyer.name}, a listed ${buyer.sector.toLowerCase()} company, is buying ${yours ? "the company you work for" : st.name}. Your ${yours ? "shares are" : "stake is"} worth ${fmt(s, st.value)}${mult >= 2 ? `, ${mult.toFixed(0)} times what ${yours ? "they were" : "it was"}` : ""}.`,
        options: [
          o("cash", "Take the cash", "Safe"),
          o("shares", `Take ${buyer.name} shares instead`, "A fifth more, if their shares hold up"),
          yours ? o("quit", "Cash out and walk away from the job", "The money, and your time back") : o("roll", "Put half into the founders' next startup", "Lightning might strike twice"),
        ],
        payload: { id: st.id, buyer },
      };
    },
    resolve: (s, c, p, opt) => {
      const st = s.stocks.find((x) => x.id === p.id && x.alive);
      if (!st) return;
      const value = st.value;
      s.stocks = s.stocks.filter((x) => x !== st);
      if (opt === "shares") {
        const b = { ...(p.buyer as Record<string, unknown>) } as unknown as Stock;
        Object.assign(b, { value: value * 1.2, cost: value, bought: s.year, beta: 1, drift: 0, vol: 0.3, hazard: 0.01, boost: undefined, boostUntil: undefined });
        s.stocks.push(b);
        log(s, `You swap your stake for ${fmt(s, b.value)} of ${b.name} shares.`, "money");
      } else if (opt === "roll") {
        invest(s, value / 2);
        const next = makeStock(s, c.r, true);
        Object.assign(next, { value: value / 2, cost: value / 2 });
        s.stocks.push(next);
        log(s, `You cash out half and back the founders' next company, ${next.name}.`, "money");
      } else {
        invest(s, value);
        if (opt === "quit" && s.job) {
          loseJob(s);
          bump(s, "happiness", 4);
        }
        log(s, opt === "quit" ? `You cash out ${fmt(s, value)} and walk away from the job.` : `You cash out ${fmt(s, value)}.`, "good");
      }
    },
  },
  {
    id: "rental_trouble",
    tag: "money",
    followUp: true,
    build: (s, c, p) => {
      const prop = s.properties.find((x) => x.id === p.id);
      if (!prop) return null;
      const rent = prop.value * c.e.rentYield * 0.7;
      if (p.boom && prop.value < prop.price * 0.92) {
        const left = prop.value * 0.95 - prop.mortgage;
        return {
          title: "The boom is over",
          body: `The flat you bought for ${fmt(s, prop.price)} is worth about ${fmt(s, prop.value)} now, and you still owe ${fmt(s, prop.mortgage)} on it.`,
          options: [
            o("hold", "Hold on and keep letting it", "Prices came back last time. Eventually"),
            o("sell", "Sell now and take the loss", left >= 0 ? `You'd walk away with ${fmt(s, left)}` : `You'd still owe ${fmt(s, -left)}`),
            o("keys", "Hand the keys back to the bank", "The debt goes, and your credit with it", (s.country !== "USA" && "Banks here can chase you for the rest") || (prop.mortgage <= prop.value && "You owe less than it's worth")),
          ],
          payload: { id: prop.id, kind: "bust" },
        };
      }
      if (p.again || c.r.chance(0.45)) {
        const thing = String(p.again ?? c.r.pick(["roof", "boiler", "wiring", "plumbing", "damp"]));
        const cost = prop.value * c.r.range(0.03, 0.05) * (p.again ? 1.4 : 1);
        const need = thing === "roof" || thing === "boiler" ? `a new ${thing}` : thing === "damp" ? "the damp sorted out" : `new ${thing}`;
        return {
          title: p.again ? `The ${thing} again` : `Trouble with the ${thing}`,
          body: p.again ? `The ${thing} you patched has failed again. Doing it properly now costs ${fmt(s, cost)}.` : `Your rental needs ${need}: about ${fmt(s, cost)}.`,
          options: [
            o("fix", "Do it properly", fmt(s, cost)),
            o("patch", "Patch it up", `${fmt(s, cost * 0.3)}. It may go again`),
            o("sell", "Sell the flat as it is", "The buyer will want a discount"),
          ],
          payload: { id: prop.id, kind: "repair", cost, thing },
        };
      }
      return {
        title: c.r.pick(["Your tenant stopped paying", "Rent arrears"]),
        body: `Your tenant is six months behind: ${fmt(s, rent * 0.5)}. ${c.r.pick(["They say they lost their job.", "They've stopped answering the phone.", "They say the flat is too cold to pay for."])}`,
        options: [
          o("evict", "Go to court to evict them", `Lawyers and empty months: about ${fmt(s, rent * 0.3)} more`),
          o("plan", "Agree a payment plan", "Usually works. Not always"),
          o("cash", "Pay them to leave", `${fmt(s, rent * 0.15)}, and the flat is yours again next month`),
          o("sell", "Sell the flat, tenant and all", "A discount for whoever takes on the problem"),
        ],
        payload: { id: prop.id, kind: "arrears", arrears: rent * 0.5, rent },
      };
    },
    resolve: (s, c, p, opt) => {
      const prop = s.properties.find((x) => x.id === p.id);
      if (!prop) return;
      if (p.kind === "bust") {
        if (opt === "sell") {
          sellProperty(s, prop.id);
          log(s, "Your rental is worth less than you paid. You sell at a loss.", "money");
        } else if (opt === "keys") {
          s.properties = s.properties.filter((x) => x !== prop);
          s.creditLockUntil = Math.max(s.creditLockUntil, s.year + 6);
          delete s.flags.goodCredit;
          log(s, "You hand the keys back. The debt is gone, and so is your credit.", "bad");
        } else log(s, "Your rental is worth less than you paid. You hold on and wait for prices to come back.", "neutral");
        return;
      }
      if (p.kind === "repair") {
        const cost = Number(p.cost);
        if (opt === "fix") {
          pay(s, cost);
          prop.value *= 1.02;
          log(s, `The ${p.thing} in your rental needs work. You have it done properly.`, "money");
        } else if (opt === "patch") {
          pay(s, cost * 0.3);
          if (c.r.chance(0.5)) followUp(s, "rental_trouble", c.r.int(1, 3), { id: prop.id, again: p.thing });
          log(s, `The ${p.thing} in your rental needs work. You patch it up.`, "money");
        } else {
          sellProperty(s, prop.id, 0.06);
          log(s, "You sell the flat as it is.", "money");
        }
        return;
      }
      const arrears = Number(p.arrears);
      const rent = Number(p.rent);
      if (opt === "evict") {
        pay(s, arrears + rent * 0.3);
        log(s, "Your tenant stops paying. After months in court, the flat is empty again.", "money");
      } else if (opt === "plan") {
        if (c.r.chance(0.65)) {
          bump(s, "network", 2);
          log(s, "Your tenant pays it all back over the year.", "good");
        } else {
          pay(s, arrears + rent * 0.25);
          log(s, "Your tenant's payment plan falls apart, and they leave owing you.", "bad");
        }
      } else if (opt === "cash") {
        pay(s, arrears + rent * 0.15);
        log(s, "You pay your tenant to leave.", "money");
      } else {
        pay(s, arrears);
        sellProperty(s, prop.id, 0.1);
        log(s, "You sell the flat, tenant and all.", "money");
      }
    },
  },
  {
    id: "hustle_grows",
    tag: "career",
    followUp: true,
    build: (s, c, p) => {
      const h = HUSTLES.find((x) => x.id === p.id);
      if (!h || !commitments(s).some((x) => x.key === "hustle")) return null;
      const type = HUSTLE_BIZ[h.id];
      const chk = canStartBusiness(s, type);
      const now = h.wage * 2 * c.w;
      return {
        title: `${h.label(s)} is taking off`,
        body: `It brings in about ${fmt(s, now)} a year now${s.job ? `, ${pct(now / salary(s), 0)} of your pay` : ""}. People want more of your time than your evenings can give.`,
        options: [
          o("full", "Quit your job and make it your business", `${BIZ[type].title}, with customers from day one`, !chk.ok && chk.reason),
          o("grow", "Grow it on the side", "Twice the money, no evenings left"),
          o("sell", "Hand your customers to someone else", `About ${fmt(s, now)} for the lot`),
          o("stop", "Wind it down", "Your evenings back"),
        ],
        payload: { id: h.id, type },
      };
    },
    resolve: (s, c, p, opt) => {
      const h = HUSTLES.find((x) => x.id === p.id)!;
      if (opt === "grow") {
        commit(s, { key: "hustle", label: h.label(s), wage: h.wage * 2, until: s.year + 4, health: (h.health ?? 0) - 1, happiness: (h.happiness ?? 0) - 1 });
        log(s, `${h.label(s)} takes over your evenings.`, "money");
        return;
      }
      if (opt === "full") {
        if (!startBusiness(s, p.type as BizType, c.r)) return;
        const b = s.business!;
        invest(s, 0.4 * BIZ[b.type].cost * W(s)); // the customers and the tools are already there
        b.scale *= 1.2;
        log(s, `You go full time. ${h.label(s)} becomes ${b.name}.`, "milestone");
      } else if (opt === "sell") {
        invest(s, h.wage * 2 * W(s));
        log(s, "You hand your customers over for a lump sum.", "money");
      } else {
        bump(s, "health", 2);
        bump(s, "happiness", 2);
      }
      endCommitment(s, "hustle");
    },
  },
  {
    id: "care_change",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      const i = Number(p.i) as 0 | 1;
      if (!s.parents.alive[i]) return null;
      const who = i === 0 ? "mother" : "father";
      const mode = String(s.flags[`care${i}`] ?? "");
      const cost = careCost(s);
      const home = dev(s) >= 0.45;
      const n = Number(p.n ?? 0);
      if (mode === "self" || mode === "together" || mode === "shared") {
        return {
          title: `Your ${who} is getting worse`,
          body: `Your ${who} needs help through the night now, and doesn't always know where ${i === 0 ? "she" : "he"} is.`,
          options: [
            o("home", home ? "Move them into a care home" : "Pay for a full-time carer", `About ${fmt(s, cost)} a year, their savings first`),
            o("livein", "Hire a live-in carer", `About ${fmt(s, cost * 0.6)} a year, and you work full time again`),
            o("keep", "Keep caring for them yourself", "It will take more out of you"),
            ...(s.siblings && mode !== "shared" ? [o("turns", "Ask your siblings to take turns", "Half the load, if they agree")] : []),
          ],
          payload: { i, n },
        };
      }
      if (mode === "home" || mode === "livein") {
        const now = cost * (mode === "home" ? 1 : 0.6) * Number(s.flags[`careFee${i}`] ?? 1);
        return {
          title: mode === "home" ? (home ? "The care home raises its fees" : "The carer wants more") : "The carer wants a raise",
          body: `Your ${who}'s care goes up by a fifth, to about ${fmt(s, now * 1.2)} a year before their savings and any help from the state.`,
          options: [
            o("payfee", "Pay it", "Nothing changes for them"),
            o("cheaper", mode === "home" && home ? "Move them somewhere cheaper" : "Find a cheaper carer", "A fifth less, and an unsettling change"),
            o("bring", "Bring them to live with you", "A quarter of the cost and about 15% less pay"),
          ],
          payload: { i, n },
        };
      }
      if (mode === "siblings") {
        const one = s.siblings === 1;
        return {
          title: one ? "Your sibling can't cope" : "Your siblings can't cope",
          body: `${one ? "Your sibling has" : "Your siblings have"} looked after your ${who} for years without you, and ${one ? "is" : "are"} worn out.`,
          options: [
            o("take", "Take your turn", `Your ${who} moves in with you`),
            o("carehome", home ? "Pay for a care home" : "Pay for a carer", `Your share: about ${fmt(s, cost / (s.siblings + 1))} a year`),
            o("send", "Send money every year", fmt(s, 0.08 * c.w)),
            o("leave", "Leave it with them", "They won't forget"),
          ],
          payload: { i, n },
        };
      }
      return null;
    },
    resolve: (s, c, p, opt) => {
      const i = Number(p.i);
      const key = `care${i}`;
      const fee = `careFee${i}`;
      const who = i === 0 ? "mother" : "father";
      if (opt !== "keep") delete s.flags[`careHard${i}`];
      if (opt === "home" || opt === "carehome") {
        s.flags[key] = "home";
        delete s.flags[fee];
        if (opt === "carehome") delete s.flags.careLeft;
        log(s, dev(s) >= 0.45 ? `Your ${who} moves into a care home.` : `You pay a carer to look after your ${who}.`, "neutral");
      } else if (opt === "livein") {
        s.flags[key] = "livein";
        delete s.flags[fee];
        log(s, `A carer moves in with your ${who}.`, "neutral");
      } else if (opt === "keep") {
        s.flags[`careHard${i}`] = true;
        log(s, `You keep caring for your ${who}, nights included.`, "neutral");
      } else if (opt === "turns") {
        if (c.r.chance(0.7)) {
          s.flags[key] = "shared";
          bump(s, "network", 3);
          log(s, `Your siblings agree to take turns caring for your ${who}.`, "good");
        } else {
          bump(s, "happiness", -2);
          log(s, `You ask your siblings to share your ${who}'s care. They say they can't.`, "bad");
        }
      } else if (opt === "payfee") s.flags[fee] = Number(s.flags[fee] ?? 1) * 1.2;
      else if (opt === "cheaper") {
        s.flags[fee] = Number(s.flags[fee] ?? 1) * 0.8;
        bump(s, "happiness", -3);
      } else if (opt === "bring" || opt === "take") {
        s.flags[key] = "together";
        delete s.flags[fee];
        if (opt === "take") {
          delete s.flags.careLeft;
          bump(s, "network", 4);
        }
        log(s, `Your ${who} moves in with you.`, "neutral");
      } else if (opt === "send") {
        commit(s, { key: `careHelp${i}`, label: `Help with your ${who}'s care`, wage: -0.08, until: s.year + 6 });
        s.flags.careLeft = "helped";
        bump(s, "network", 2);
      } else {
        bump(s, "network", -6);
        bump(s, "happiness", -3);
      }
      // while they live, the story isn't over
      if (Number(p.n) < 1 && c.r.chance(0.5)) followUp(s, "care_change", c.r.int(2, 4), { i, n: Number(p.n) + 1 });
    },
  },
  {
    id: "kid_dropout",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      const kid = s.kids.find((k) => k.name === p.name);
      if (!kid) return null;
      const paying = commitments(s).find((x) => x.key === `college:${kid.name}`);
      const plan = c.r.pick([
        { why: "to start a business with a friend", seed: 0.4 },
        { why: "for a job that won't wait", seed: 0 },
        { why: "because they hate the course", seed: 0 },
      ]);
      const saved = paying ? -paying.wage * c.w * (paying.until - s.year + 1) : 0;
      return {
        title: `${kid.name} wants to drop out`,
        body: `${kid.name} wants to leave university ${plan.why}.${p.opt === "loans" ? " They already owe a year's worth of student loans." : ""}`,
        options: [
          o("back", plan.seed ? `Back their plan with ${fmt(s, plan.seed * c.w)}` : "Back their decision", plan.seed ? "Most new businesses fail. Some don't" : "It's their life"),
          o("finish", "Insist they finish first", "They might resent it"),
          o("switch", "Pay for a fresh start on a course they like", `${fmt(s, 0.35 * c.w)} for an extra year`),
          o("cut", paying ? "Let them go, and stop paying" : "Let them go, and stay out of it", paying ? `You keep about ${fmt(s, saved)}` : undefined),
        ],
        payload: { name: kid.name, seed: plan.seed },
      };
    },
    resolve: (s, c, p, opt) => {
      const name = String(p.name);
      if (opt === "back") {
        endCommitment(s, `college:${name}`);
        if (Number(p.seed) > 0) {
          pay(s, Number(p.seed) * W(s));
          if (c.r.chance(0.25)) addDue(s, { key: `kidwin:${name}`, year: s.year + c.r.int(6, 10), wage: 1, label: `A gift from ${name}`, text: `${name}'s business has taken off. They insist on paying you back, and then some:` });
        }
        bump(s, "happiness", 2);
        log(s, `${name} leaves university with your blessing.`, "neutral");
      } else if (opt === "finish") {
        bump(s, "happiness", -2);
        log(s, `${name} stays on, unhappily.`, "neutral");
      } else if (opt === "switch") {
        pay(s, 0.35 * W(s));
        bump(s, "happiness", 2);
        log(s, `${name} switches to a course they love.`, "good");
      } else {
        endCommitment(s, `college:${name}`);
        bump(s, "happiness", -2);
        bump(s, "network", -2);
        log(s, `${name} leaves university.`, "neutral");
      }
    },
  },
  {
    id: "pet_sick",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      if (!commitments(s).some((x) => x.key === "pet")) return null;
      const pet = String(p.pet);
      const cost = (pet === "dog" ? 0.2 : 0.14) * c.w;
      return {
        title: `Your ${pet} is sick`,
        body: `The vet finds ${c.r.pick(["a tumour", "a failing kidney", "a blocked gut", "a heart problem"])}. An operation would cost ${fmt(s, cost)}. Without it, your ${pet} has months, not years.`,
        options: [
          o("operate", "Pay for the operation", fmt(s, cost)),
          ...(s.year >= 2012 ? [o("fund", "Ask friends to chip in online", "Most of it, and a little awkward")] : []),
          o("comfort", "Keep them comfortable", `${fmt(s, 0.02 * c.w)} of medicine`),
          o("goodbye", "Say goodbye now", "The kindest thing, the vet says"),
        ],
        payload: { pet, cost },
      };
    },
    resolve: (s, c, p, opt) => {
      const pet = String(p.pet);
      const until = (y: number) => {
        s.recurring = (s.recurring ?? []).map((x) => (x.key === "pet" ? { ...x, until: y } : x));
      };
      if (opt === "operate" || opt === "fund") {
        pay(s, Number(p.cost) * (opt === "fund" ? 0.35 : 1));
        if (opt === "fund") bump(s, "network", 2);
        if (c.r.chance(0.75)) {
          log(s, `Your ${pet} pulls through.`, "good");
          return;
        }
        log(s, `Your ${pet} dies on the operating table.`, "bad");
      } else if (opt === "comfort") {
        pay(s, 0.02 * W(s));
        until(s.year);
        bump(s, "happiness", -3);
        log(s, `Your ${pet} falls ill. You keep them comfortable to the end.`, "neutral");
        return;
      } else log(s, `You say goodbye to your ${pet}.`, "bad");
      until(s.year - 1);
      bump(s, "happiness", -5);
    },
  },
  {
    id: "ponzi_more",
    tag: "market",
    followUp: true,
    build: (s) => {
      if (!s.flags.ponziEnd) return null;
      const amt = Number(s.flags.ponziAmt);
      return {
        title: "The fund wants more",
        body: `Your "guaranteed" fund has paid you ${fmt(s, amt * 0.3)} so far. Now it offers a bonus on new money, and 10% of whatever your friends put in.`,
        options: [
          o("out", "Take your money out", "While they're still paying"),
          o("stay", "Leave it in", "It's working, isn't it?"),
          o("more", "Put more in", fmt(s, liquid(s) * 0.2)),
          o("recruit", "Bring in friends and family", "Money now. They'll know who brought them in"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      const amt = Number(s.flags.ponziAmt ?? 0);
      if (opt === "out") {
        if (c.r.chance(0.6)) {
          invest(s, amt * 0.9);
          delete s.flags.ponziEnd;
          delete s.flags.ponziAmt;
          log(s, "You get most of your money out. Others won't be so lucky.", "good");
        } else log(s, "'Withdrawals are paused for an audit.' Your money stays in.", "bad");
      } else if (opt === "more") {
        const add = raiseCash(s, liquid(s) * 0.2);
        s.flags.ponziAmt = amt + add;
        log(s, `You put in another ${fmt(s, add)}.`, "money");
      } else if (opt === "recruit") {
        const fee = 0.2 * W(s);
        invest(s, fee);
        s.flags.ponziRecruited = true;
        log(s, `Friends and family sign up. Your commission: ${fmt(s, fee)}.`, "money");
      }
    },
  },
  {
    id: "card_debt",
    tag: "money",
    followUp: true,
    build: (s, c) => {
      const debt = s.consumerDebt;
      if (debt < 0.1 * c.w) return null;
      const parents = (s.parents.alive[0] || s.parents.alive[1]) && s.parents.wealthMult * c.w >= debt;
      return {
        title: "The card is still full",
        body: `Two years after you took that card and treated yourself, you owe ${fmt(s, debt)} at ${pct(consumerRate(s), 0)} a year. The minimum payment barely covers the interest.`,
        options: [
          o("clear", "Clear it from your savings", "The best return you'll ever get", liquid(s) < debt * 0.5 && "Your savings won't cover it"),
          o("loan", "Swap it for a cheaper loan", "Half the rate, paid off in three years", (!s.access.bank || s.year < s.creditLockUntil) && "No bank will lend to you"),
          o("min", "Keep paying the minimum", "Nothing changes"),
          o("family", "Ask your parents to bail you out", "They'll help. They'll remember", !parents && "They can't"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (opt === "clear") {
        s.consumerDebt -= raiseCash(s, s.consumerDebt);
        bump(s, "happiness", 2);
        log(s, "You clear the card from your savings.", "money");
      } else if (opt === "loan") {
        s.flags.cheapDebtUntil = s.year + 3;
        log(s, "You swap the card for a cheaper loan.", "money");
      } else if (opt === "family") {
        s.parents.wealthMult -= s.consumerDebt / W(s);
        s.consumerDebt = 0;
        bump(s, "happiness", -2);
        bump(s, "network", -2);
        log(s, "Your parents pay off your card.", "money");
      } else bump(s, "happiness", -1);
    },
  },
  {
    id: "reno_surprise",
    tag: "money",
    followUp: true,
    build: (s, c, p) => {
      const flip = typeof p.key === "string";
      if (flip ? !s.dues?.some((d) => d.key === p.key) : !s.properties.some((x) => x.id === p.id)) return null;
      const extra = Number(p.reno) * c.r.range(0.5, 0.9);
      return {
        title: "Trouble behind the walls",
        body: `The builders found ${c.r.pick(["rot in the floor joists", "asbestos in the ceilings", "wiring that would never pass an inspection", "cracks from subsidence"])}. Putting it right will cost another ${fmt(s, extra)}.`,
        options: [
          o("fix", "Put it right", fmt(s, extra)),
          o("hide", "Cover it up and carry on", "Free now. If it comes out, it costs more"),
          o("sell", flip ? "Sell it now, unfinished" : "Sell the flat as it is", "Cut your losses"),
        ],
        payload: { ...p, extra },
      };
    },
    resolve: (s, c, p, opt) => {
      const extra = Number(p.extra);
      const flip = typeof p.key === "string";
      if (opt === "fix") {
        pay(s, extra);
        const prop = flip ? null : s.properties.find((x) => x.id === p.id);
        if (prop) prop.value *= 1.03;
        log(s, "Builders find rot in the flat you're renovating. You put it right, properly.", "money");
      } else if (opt === "hide") {
        if (c.r.chance(0.35)) {
          addDue(s, {
            key: `hidden${s.year}`,
            year: s.year + c.r.int(1, 3),
            wage: -(extra * 1.8) / W(s),
            label: "What you covered up",
            text: flip ? "The buyer finds what you hid, and sues. It costs you" : "An inspector finds what you hid. Fines and repairs cost you",
          });
        }
        log(s, "Builders find rot in the flat you're renovating. You plaster over it.", "neutral");
      } else if (flip) {
        s.dues = (s.dues ?? []).filter((d) => d.key !== p.key);
        invest(s, (Number(p.price) + Number(p.reno) * 0.5) * 0.85);
        log(s, "You sell the half-finished flat.", "money");
      } else {
        sellProperty(s, String(p.id), 0.12);
        log(s, "You sell the flat as it is.", "money");
      }
    },
  },
  {
    id: "homesick",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      const from = String(p.from);
      if (s.country === from) return null;
      const parents = s.parents.alive[0] || s.parents.alive[1];
      return {
        title: "Homesick",
        body: `Two years in ${countryIn(s.country)}. ${parents ? `Your parents are getting older in ${countryIn(from)}.` : `You miss ${countryIn(from)}.`} ${c.r.pick(["You still dream in your own language.", "Your friends back home have children now.", "The food here still tastes wrong."])}`,
        options: [
          o("stay", "Stay and put down roots", "Make this home"),
          o("back", `Go back to ${countryIn(from)}`, "Start over where you started"),
          o("bring", "Bring your parents over", `${fmt(s, 0.3 * c.w)} for visas and flights, and they live with you`, !parents && "Your parents are gone"),
          o("send", "Stay, and send money home", `${fmt(s, 0.08 * c.w)} a year`),
        ],
        payload: { from },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (opt === "stay") {
        s.flags.rooted = true;
        bump(s, "network", 3);
        bump(s, "happiness", 2);
      } else if (opt === "back") {
        const was = countryIn(s.country);
        loseJob(s);
        moveCountry(s, String(p.from));
        log(s, `You leave ${was} and go home to ${countryIn(s.country)}.`, "milestone");
        lookForWork(s, { title: "Back home", body: "You're back, with new skills and old friends." });
      } else if (opt === "bring") {
        pay(s, 0.3 * W(s));
        commit(s, { key: "parentsHere", label: "Your parents, living with you", wage: -0.06, until: s.year + 10, happiness: 1 });
        bump(s, "happiness", 4);
        log(s, "Your parents come to live with you.", "milestone");
      } else {
        commit(s, { key: "remit", label: "Money sent home", wage: -0.08, until: s.year + 10 });
        bump(s, "network", 2);
        bump(s, "happiness", 2);
      }
    },
  },
  {
    id: "commute_strain",
    tag: "career",
    followUp: true,
    build: (s) => {
      if (!s.job || !commitments(s).some((x) => x.key === "commute")) return null;
      const p = s.partner;
      return {
        title: "Living out of a suitcase",
        body: `Two years of Monday-morning trains and Friday-night returns. ${p ? (s.kids.length ? `${p.name} says the children barely know you.` : `${p.name} says it feels like living alone.`) : "Your friends have stopped calling."}`,
        options: [
          o("move", p ? "Move the family there" : "Move there for good", "One home again"),
          o("back", "Ask to go back to your old office", "Home every night, without the raise"),
          o("remote", "Ask to work from home some days", "If they agree", s.year < 2005 && "Nobody works from home yet"),
          o("keep", "Keep going", "The money's good"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (!s.job) return;
      if (opt === "move") {
        endCommitment(s, "commute");
        bump(s, "network", -5);
        bump(s, "happiness", 2);
        if (s.partner?.working && c.r.chance(0.5)) {
          s.partner.working = false;
          log(s, `${s.partner.name} gives up their job for the move.`, "neutral");
        }
        log(s, "You move for good.", "milestone");
      } else if (opt === "back") {
        endCommitment(s, "commute");
        s.job.mult /= 1.12;
        bump(s, "happiness", 4);
        log(s, "You go back to your old office, and your old pay.", "neutral");
      } else if (opt === "remote") {
        if (c.r.chance(0.6)) {
          commit(s, { key: "commute", label: "Commuting, now and then", wage: -0.02, until: s.year + 5, needsJob: true });
          bump(s, "happiness", 3);
          log(s, "You ask to work from home, and your employer agrees: you're home most of the week.", "good");
        } else {
          bump(s, "happiness", -1);
          log(s, "You ask to work from home. Your employer says no.", "bad");
        }
      } else commit(s, { key: "commute", label: "Weekly commuting", wage: -0.04, until: s.year + 3, needsJob: true, health: -1, happiness: -3 });
    },
  },
  {
    id: "new_field",
    tag: "career",
    followUp: true,
    build: (s, c) => {
      const j = s.job;
      if (!j) return null;
      const reach = (occ: string) => OCC[occ].pay * (1 + OCC[occ].growth) ** OCC[occ].peak;
      const of = makeOffers(s, c.r, 5).find((x) => x.occ !== j.occ && reach(x.occ) > reach(j.occ) * 1.1);
      if (!of) return null;
      const start = Math.min(of.mult, j.mult * 0.85);
      return {
        title: "Your course is done",
        body: `Two years of evenings, and you have the certificate. ${upperFirst(of.employer)} offers you a junior job as ${aTitle(of.title)}: ${fmt(s, start * c.w)} a year, ${pct(1 - start / j.mult, 0)} less than you earn now.`,
        options: [
          o("switch", "Start again in the new field", "Less now, more room to grow"),
          o("inside", "Ask your employer for a role that uses it", "A raise, if they have one"),
          o("side", "Use it on the side", `About ${fmt(s, 0.1 * c.w)} a year in freelance work`),
          o("stay", "Stay where you are", "The certificate goes in a drawer"),
        ],
        payload: { of: { ...of, mult: start } },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "switch") {
        const of = p.of as Offer;
        takeJob(s, of);
        log(s, `You start again as ${aTitle(of.title)} at ${of.employer}.`, "milestone");
      } else if (opt === "inside" && s.job) {
        if (c.r.chance(0.5)) {
          s.job.mult *= 1.08;
          bump(s, "skill", 3);
          log(s, "Your employer finds you a role that uses your new skills, with a raise.", "good");
        } else log(s, "You ask for a role that uses your new certificate. Your employer has nothing for you.", "neutral");
      } else if (opt === "side") commit(s, { key: "certside", label: "Freelance work on the side", wage: 0.1, until: s.year + 4, happiness: -1 });
    },
  },
  {
    id: "childcare",
    tag: "life",
    followUp: true,
    build: (s, c, p) => {
      const partner = s.partner;
      if (!partner) return null;
      const grand = (s.parents.alive[0] || s.parents.alive[1]) && s.country === s.birthCountry;
      return {
        title: "Two children under five",
        body: `With ${String(p.name)} here, someone has to look after the children while you both work.`,
        options: [
          o("partner", `${partner.name} stays home for a few years`, `${fmt(s, partner.mult * c.w)} a year less for about four years`),
          o("paid", "Pay for childcare", `About ${fmt(s, 0.15 * c.w)} a year until school`),
          o("grand", "The grandparents help out", "Free, and family close", !grand && "Your parents aren't nearby"),
          o("you", "You go part-time", "About 40% less pay for four years", !s.job && "You're not in a job you can cut back"),
        ],
      };
    },
    resolve: (s, _c, _p, opt) => {
      if (opt === "partner" && s.partner) {
        s.partner.working = false;
        s.flags.partnerBack = s.year + 4;
        log(s, `${s.partner.name} stays home with the children.`, "neutral");
      } else if (opt === "paid") commit(s, { key: "childcare", label: "Childcare", wage: -0.15, until: s.year + 4 });
      else if (opt === "grand") {
        bump(s, "happiness", 2);
        bump(s, "network", 2);
        log(s, "The grandparents look after the children.", "good");
      } else if (opt === "you" && s.job) {
        commit(s, { key: "parttime", label: "Working part-time", wage: -0.4 * s.job.mult, until: s.year + 4, needsJob: true, happiness: 1 });
        log(s, "You go part-time while the children are small.", "neutral");
      }
    },
  },
  // ------------------------------------------------------------- business
  {
    id: "start_business",
    tag: "business",
    build: (s, _c, p) => {
      const types = p.only ? [p.only as BizType] : BUSINESSES.map((b) => b.type);
      return {
        title: "Start a business",
        body: "What will you build?",
        options: [
          ...types.map((t) => {
            const chk = canStartBusiness(s, t);
            return o(t, BIZ[t].title, `${fmt(s, chk.cost)} · ${BIZ[t].blurb}`, !chk.ok && chk.reason);
          }),
          o("none", "Never mind"),
        ],
      };
    },
    resolve: (s, c, _p, opt) => {
      if (opt === "none") {
        if (!s.job && !s.school && s.age < retirementAge(s)) lookForWork(s);
        return;
      }
      if (startBusiness(s, opt as BizType, c.r)) log(s, `You start ${s.business!.name}, ${BIZ_KIND[opt as BizType]}.`, "milestone");
    },
  },
  {
    id: "biz_expand",
    tag: "business",
    cooldown: 3,
    chance: (s) => (s.business && s.business.type !== "tech" && s.business.profit > 0 ? 0.15 : 0),
    build: (s, c) => {
      const b = s.business!;
      const cost = BIZ[b.type].cost * b.scale * c.w * 0.8;
      return {
        title: "Room to grow",
        body: `${b.name} could expand — a second location, more staff. It would cost ${fmt(s, cost)}.`,
        options: [
          o("go", "Expand", "Most expansions work. Some don't."),
          o("slow", "Grow step by step", `${fmt(s, cost * 0.3)} now, a smaller gain, less risk`),
          o("no", "Not now"),
        ],
        payload: { cost },
      };
    },
    resolve: (s, c, p, opt) => {
      if (opt === "slow" && s.business) {
        pay(s, Number(p.cost) * 0.3);
        s.business.invested += Number(p.cost) * 0.3;
        const ok = c.r.chance(0.85);
        s.business.scale *= ok ? 1.25 : 1.05;
        log(s, ok ? `${s.business.name} grows, one step at a time.` : "The extra space sits half empty.", ok ? "good" : "neutral");
        return;
      }
      if (opt !== "go" || !s.business) return;
      pay(s, Number(p.cost));
      s.business.invested += Number(p.cost);
      const ok = c.r.chance(0.55 + s.stats.skill / 400);
      s.business.scale *= ok ? 1.7 : 1.1;
      log(s, ok ? `${s.business.name} expands successfully.` : "The expansion struggles.", ok ? "good" : "bad");
    },
  },
  {
    id: "biz_offer",
    tag: "business",
    cooldown: 2,
    chance: (s) => {
      const b = s.business;
      if (!b || (b.profit <= 0 && b.stage < 2)) return 0;
      return 0.06 + s.stats.network / 1000 + (b.forSale ? 0.6 : 0);
    },
    build: (s, c) => {
      const b = s.business!;
      const price = b.valuation * c.r.range(0.7, 1.4);
      return {
        title: "Someone wants to buy you out",
        body: `A buyer offers ${fmt(s, price)} for ${b.name}${b.equity < 1 ? ` (your share: ${fmt(s, price)})` : ""}. ${moneyYears(s, price)}.`,
        options: [o("sell", "Sell"), o("counter", "Ask for more", "They might walk"), o("no", "Not for sale")],
        payload: { price },
      };
    },
    resolve: (s, c, p, opt) => {
      if (!s.business || opt === "no") return;
      let price = Number(p.price);
      if (opt === "counter") {
        const roll = c.r.next();
        if (roll < 0.5) price *= 1.2;
        else if (roll < 0.8) {
          log(s, `The buyer for ${s.business?.name ?? "your business"} walks away.`, "bad");
          return;
        }
      }
      const name = s.business.name;
      endBusiness(s, "sold", price * (1 - gainsTax(s)));
      bump(s, "happiness", 6);
      log(s, `You sell ${name} for ${fmt(s, price)}.`, "good");
      if (!s.job && !s.retired && s.age < retirementAge(s) - 5) lookForWork(s, { title: "What's next?", body: "You're free. Want a job?" });
    },
  },
  {
    id: "biz_crisis",
    tag: "business",
    cooldown: 2,
    chance: (s, c) => (s.business ? (c.e.recession ? 0.3 : 0.06) : 0),
    build: (s, c) => {
      const b = s.business!;
      const cost = 0.5 * BIZ[b.type].cost * b.scale * c.w;
      return {
        title: `${b.name} is in trouble`,
        body: c.r.pick(["Your biggest customer just left.", "A competitor opened across the street.", "Sales have collapsed.", "A supplier went bust and took your deposit."]),
        options: [o("inject", "Put in more money", fmt(s, cost)), o("cut", "Cut back hard", "Smaller, but alive"), o("close", "Shut it down")],
        payload: { cost },
      };
    },
    resolve: (s, _c, p, opt) => {
      if (!s.business) return;
      if (opt === "inject") {
        pay(s, Number(p.cost));
        s.business.invested += Number(p.cost);
      } else if (opt === "cut") s.business.scale *= 0.65;
      else {
        const name = s.business.name;
        endBusiness(s, "closed", s.business.valuation * 0.2);
        log(s, `You close ${name}.`, "bad");
        if (!s.job && s.age < retirementAge(s)) lookForWork(s);
      }
    },
  },
  {
    id: "vc_round",
    tag: "business",
    forced: true,
    chance: (s) => (s.business?.type === "tech" && s.flags.vcOffer === s.year ? 1 : 0),
    build: (s) => {
      const b = s.business!;
      return {
        title: "Investors are interested",
        body: `A venture fund offers to invest in ${b.name} at a valuation of ${fmt(s, b.valuation / b.equity * 1.6)} for 20% of the company.`,
        options: [o("take", "Take the money", "Grow faster, own less"), o("no", "Stay independent", "Slower, all yours")],
      };
    },
    resolve: (s, _c, _p, opt) => {
      const b = s.business;
      if (!b) return;
      if (opt === "take") {
        b.equity *= 0.8;
        b.stage = Math.min(4, b.stage + 1);
        log(s, `${b.name} raises a ${stageNameOf(b.stage)}.`, "good");
      } else s.flags.bootstrap = true;
    },
  },
  // ------------------------------------------------------------- reflection
  {
    id: "reflect30",
    tag: "reflection",
    forced: true,
    once: true,
    chance: (s) => (s.age === 30 ? 1 : 0),
    build: (s) => ({
      title: "Thirty",
      body: `You're worth ${fmt(s, netWorth(s))} — ${moneyYears(s, Math.abs(netWorth(s)))}${netWorth(s) < 0 ? " in the red" : ""}. What is money for, to you?`,
      options: [o("security", "Security"), o("freedom", "Freedom"), o("family", "Family"), o("status", "Status"), o("impact", "Changing something")],
    }),
    resolve: (s, _c, _p, opt) => {
      s.answers.money = opt;
    },
  },
  {
    id: "reflect50",
    tag: "reflection",
    forced: true,
    once: true,
    chance: (s) => (s.age === 50 ? 1 : 0),
    build: (s) => {
      const twin = Number(s.flags.twin50 ?? NaN);
      const twinLine = Number.isFinite(twin)
        ? ` If you'd made the default choices all along — same birth, same luck — you'd have about ${fmt(s, twin)}.`
        : "";
      return {
        title: "Fifty",
        body: `You're worth ${fmt(s, netWorth(s))}.${twinLine} Looking back?`,
        options: [o("same", "I'd do it all the same"), o("more", "I'd take more risks"), o("less", "I'd take fewer risks"), o("time", "I'd trade money for time")],
      };
    },
    resolve: (s, _c, _p, opt) => {
      s.answers.regret = opt;
    },
  },
  {
    id: "reflect70",
    tag: "reflection",
    forced: true,
    once: true,
    chance: (s) => (s.age === 70 ? 1 : 0),
    build: (s) => ({
      title: "Seventy",
      body: `You have ${fmt(s, netWorth(s))}. What will you do with it?`,
      options: [o("heirs", s.kids.length ? "Leave it to the kids" : "Leave it to family"), o("charity", "Give a big part away"), o("spend", "Spend it — you earned it"), o("keep", "Keep it, just in case")],
    }),
    resolve: (s, _c, _p, opt) => {
      s.answers.legacy = opt;
      if (opt === "spend") s.lifestyle = "lavish";
    },
  },
];

// helpers that need the deck or the yearly loop's estimates

function fmtUsd(x: number): string {
  return x < 1 ? `$${x.toFixed(2)}` : `$${Math.round(x).toLocaleString("en")}`;
}

export function rentIncome(s: LifeState): number {
  const e = ec(s);
  let total = 0;
  for (const p of s.properties) {
    if (p.kind !== "rental" || p.personal || p.use === "holiday") continue;
    total += p.value * rentShare(p.use, e, p.use === "shop" && standsEmpty(s, p.id, e)) * 0.7;
  }
  return total;
}

export function spendingEstimate(s: LifeState): number {
  const last = s.history[s.history.length - 1];
  return last ? last.spending : 0.6 * W(s);
}

/** Pension as a multiple of the typical wage: a basic state pension plus an earnings-related part. */
export function pensionFor(s: LifeState): number {
  const d = dev(s);
  const basic = d >= 0.75 ? 0.3 : d >= 0.55 ? 0.15 : d >= 0.4 ? 0.05 : 0.02;
  const rate = d >= 0.75 ? 0.3 : d >= 0.55 ? 0.3 : d >= 0.4 ? 0.2 : 0.05;
  const last = s.job?.mult ?? Number(s.flags.lastMult ?? 0.6);
  return basic + rate * Math.min(1, s.formalYears / 35) * last;
}

function gainsTax(s: LifeState): number {
  return dev(s) >= 0.6 ? 0.15 : dev(s) >= 0.4 ? 0.08 : 0;
}

function stageNameOf(stage: number): string {
  return ["idea", "seed round", "Series A", "Series B", "growth round"][Math.min(stage, 4)];
}

/** Lose a share of everything (divorce, court). */
export function giveAway(s: LifeState, share: number): void {
  shrinkDesk(s, share);
  for (const k of ASSET_KEYS) s.holdings[k] *= 1 - share;
  s.cashHome *= 1 - share;
  for (const st of s.stocks) st.value *= 1 - share;
  for (const b of s.bondLots ?? []) {
    b.value *= 1 - share;
    b.face *= 1 - share;
    b.cost *= 1 - share;
  }
  for (const p of [...s.properties]) {
    const equity = p.value - p.mortgage;
    s.properties = s.properties.filter((x) => x !== p);
    const mine = equity * (1 - share);
    if (mine > 0) s.holdings.cash += mine;
    else s.consumerDebt += -mine;
  }
}

export const EVENT_MAP: Record<string, EventDef> = Object.fromEntries(DEFS.map((d) => [d.id, d]));
export const EVENTS = DEFS;
