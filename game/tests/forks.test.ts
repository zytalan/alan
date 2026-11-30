import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { enqueue } from "../src/engine/events";
import { advance, choose } from "../src/engine/life";
import { fieldExp, payMultiple } from "../src/engine/ops";
import { OCC } from "../src/engine/content/occupations";
import { drawSuitor, meetingPlace } from "../src/engine/partner";
import { newGame, runLife, typical, type Chooser } from "../src/engine/policy";
import { admissionChance } from "../src/engine/school";
import { hashString, stream } from "../src/engine/rng";
import type { LifeState } from "../src/engine/types";
import { setWorld, type WorldData } from "../src/engine/world";

beforeAll(() => {
  setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")) as WorldData);
});

/** A life lived to `age` with the default choices, nothing left to decide. */
function at(age: number, seed = 7, country = "USA", birthYear = 1980): LifeState {
  const s = newGame({ mode: "random", seed, country, birthYear });
  s.flags.immortalUntil = 95;
  runLife(s, typical, (t) => t.age >= age);
  s.pending = [];
  return s;
}

function decide(s: LifeState, event: string, option: string, payload: Record<string, unknown> = {}): void {
  enqueue(s, event, payload);
  const d = s.pending.find((x) => x.event === event)!;
  expect(d, `${event} should be offered`).toBeTruthy();
  expect(d.options.map((o) => o.id)).toContain(option);
  choose(s, d.id, option);
}

describe("who you marry", () => {
  it("depends on where your choices put you", () => {
    const s = at(20);
    s.school = { kind: "bachelor", yearsLeft: 3, cost: 0, field: "medicine" };
    s.job = null;
    s.livingWithParents = false;
    const places = Array.from({ length: 400 }, (_, i) => meetingPlace(s, stream(1, "m", i)));
    expect(places.filter((p) => p === "college").length).toBeGreaterThan(150);
    expect(places).not.toContain("work");

    s.school = null as LifeState["school"];
    s.job = { occ: "software", title: "Developer", mult: 2, years: 3, level: 1, formal: true };
    const atWork = Array.from({ length: 400 }, (_, i) => meetingPlace(s, stream(2, "m", i)));
    expect(atWork).not.toContain("college");
    expect(atWork.filter((p) => p === "work").length).toBeGreaterThan(120);
  });

  it("gives classmates degrees and well-off families, more so at a selective university", () => {
    const s = at(20);
    s.field = "law";
    const draw = (tier: number) => {
      s.flags.uniTier = tier;
      return Array.from({ length: 300 }, (_, i) => drawSuitor(s, "Sam", stream(3, tier, i), "college"));
    };
    const open = draw(0);
    const selective = draw(2);
    expect(selective.every((x) => ["bachelor", "master"].includes(x.edu))).toBe(true);
    const rich = (xs: typeof open) => xs.filter((x) => x.traits.family === "wealthy").length;
    expect(rich(selective)).toBeGreaterThan(rich(open));
  });

  it("shows some traits at first, more while dating, and hides debts from a quick courtship", () => {
    const s = at(24);
    let hiddenDebts = 0;
    for (let i = 0; i < 60; i++) {
      const t = structuredClone(s);
      t.partner = null as LifeState["partner"];
      t.dating = false;
      t.flags.wasMarried = false;
      decide(t, "romance", "yes");
      expect(t.suitor?.known.length).toBeGreaterThanOrEqual(1);
      expect(t.suitor?.known).not.toContain("debt");
      expect(t.suitor?.known).not.toContain("warmth");
      t.flags.datingSince = t.year - 1;
      t.seed = hashString(`debt ${i}`);
      t.suitor!.traits.debt = 1.5;
      decide(t, "wedding", "small");
      expect(t.partner?.traits?.debt).toBe(1.5);
      if (!t.partner!.known!.includes("debt")) {
        hiddenDebts++;
        expect(t.followUps?.some((f) => f.event === "partner_debt")).toBe(true);
      }
    }
    expect(hiddenDebts).toBeGreaterThan(30);
  });

  it("lets a partner's money habits change what the household keeps", () => {
    const base = at(30, 11);
    const kept: Record<string, number> = {};
    for (const money of ["saver", "spender"] as const) {
      const s = structuredClone(base);
      s.partner = { name: "Alex", edu: "bachelor", mult: 1, working: true, since: s.year, traits: { money, ambition: 0, warmth: 0.5, kids: "open", family: "modest", debt: 0, frail: false } };
      s.flags.noMoreKids = true;
      const before = s.history.length;
      runLife(s, typical, (t) => t.age >= 40);
      kept[money] = s.history.slice(before).reduce((a, h) => a + h.saved, 0);
    }
    expect(kept.saver).toBeGreaterThan(kept.spender);
  });

  it("brings back the one that got away", () => {
    let back = 0;
    for (let i = 0; i < 80; i++) {
      const s = at(22, 100 + i);
      s.partner = null;
      s.dating = false;
      enqueue(s, "romance");
      const d = s.pending.find((x) => x.event === "romance")!;
      (d.payload.suitor as { traits: { warmth: number } }).traits.warmth = 0.8;
      choose(s, d.id, "no");
      if (s.followUps?.some((f) => f.event === "romance_back")) back++;
    }
    expect(back).toBeGreaterThan(10);
    expect(back).toBeLessThan(50);
  });
});

describe("which school", () => {
  it("makes a selective university harder to get into and an open one easy", () => {
    const s = at(18);
    const sel = admissionChance(s, "bachelor", undefined, 2);
    const ord = admissionChance(s, "bachelor", undefined, 1);
    expect(sel).toBeLessThan(ord);
    decide(s, "after_school", "uni");
    const d = s.pending.find((x) => x.event === "choose_uni")!;
    expect(d.options.map((o) => o.id)).toEqual(["selective", "ordinary", "open"]);
  });

  it("pays a selective graduate more at first, and the edge fades", () => {
    const s = at(26);
    s.edu = "bachelor";
    s.field = "business";
    const o = OCC.analyst;
    const pay = (tier: number, workYears: number) => {
      s.flags.uniTier = tier;
      s.workYears = workYears;
      return payMultiple(s, o, stream(9, "p"), fieldExp(s, o.industry));
    };
    expect(pay(2, 0) / pay(1, 0)).toBeCloseTo(1.1, 2);
    expect(pay(0, 0) / pay(1, 0)).toBeCloseTo(0.9, 2);
    expect(pay(2, 15) / pay(1, 15)).toBeCloseTo(1, 5);
  });
});

describe("leaving school", () => {
  it("offers the wider choices once, the first time", () => {
    const s = at(18, 21, "KOR", 1985);
    s.sex = "M";
    enqueue(s, "after_school");
    const ids = s.pending.find((x) => x.event === "after_school")!.options.map((o) => o.id);
    for (const id of ["apprentice", "service", "passion"]) expect(ids).toContain(id);
    expect(ids).not.toContain("army");
    s.pending = [];
    s.flags.leftSchool = true;
    enqueue(s, "after_school");
    const again = s.pending.find((x) => x.event === "after_school")!.options.map((o) => o.id);
    expect(again).not.toContain("service");
  });

  it("keeps a gap year busy, then asks again", () => {
    const s = at(18);
    s.job = null;
    s.school = null as LifeState["school"];
    decide(s, "after_school", "gap");
    s.pending = [];
    advance(s);
    expect(s.pending.map((d) => d.event)).toContain("after_school");
    expect(s.pending.map((d) => d.event)).not.toContain("job_area");
    expect(s.unemployedYears).toBe(0);
  });

  it("pays an apprentice and charges no fees", () => {
    const s = at(18);
    s.job = null;
    s.school = null as LifeState["school"];
    decide(s, "after_school", "apprentice");
    const d = s.pending.find((x) => x.event === "choose_trade")!;
    const trade = d.options.find((o) => !o.disabled)!.id;
    choose(s, d.id, trade);
    expect(s.school?.cost).toBe(0);
    expect(s.school?.yearsLeft).toBe(3);
    expect(s.recurring?.some((r) => r.key === "apprentice" && r.wage > 0)).toBe(true);
  });
});

describe("a major", () => {
  it("can become a double major that opens both fields", () => {
    const s = at(19);
    s.school = { kind: "bachelor", yearsLeft: 3, cost: 0, field: "arts" };
    s.field = "arts";
    s.stats.skill = 70;
    enqueue(s, "switch_major");
    const d = s.pending.find((x) => x.event === "switch_major")!;
    const alt = d.payload.alt as string;
    choose(s, d.id, "double");
    expect(s.flags.secondField).toBe(alt);
    expect(s.school?.yearsLeft).toBe(4);
  });
});

describe("any path through a life", () => {
  it("survives picking at random among every open option", () => {
    const pick: Chooser = (s, d) => {
      const ok = d.options.filter((o) => !o.disabled);
      return ok[Math.floor(stream(s.seed, "fuzz", d.event, s.year, s.pending.length).next() * ok.length)].id;
    };
    for (let i = 0; i < 120; i++) {
      const s = newGame({ mode: "random", seed: hashString(`fuzz ${i}`), yearDraw: "births" });
      runLife(s, pick);
      expect(s.alive).toBe(false);
      for (const h of s.history) expect(Number.isFinite(h.netWorth)).toBe(true);
    }
  });
});
