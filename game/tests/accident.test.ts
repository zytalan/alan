import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { accidentWeights, enqueue } from "../src/engine/events";
import { advance, choose } from "../src/engine/life";
import { newGame, runLife, typical } from "../src/engine/policy";
import type { Decision, LifeState } from "../src/engine/types";
import { setWorld, type WorldData } from "../src/engine/world";

beforeAll(() => {
  setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")) as WorldData);
});

function at(age: number, seed = 7, country = "USA"): LifeState {
  const s = newGame({ mode: "random", seed, country, birthYear: 1980 });
  s.flags.immortalUntil = 95;
  runLife(s, typical, (t) => t.age >= age);
  s.pending = [];
  return s;
}

/** Offer an accident until one of the wanted kind comes up (the kind and how bad are drawn). */
function accident(s: LifeState, has: string): Decision {
  for (let k = 0; k < 60; k++) {
    s.pending = [];
    s.flags.dseq = Number(s.flags.dseq ?? 0) + 1;
    enqueue(s, "accident");
    const d = s.pending[0];
    if (d && d.options.some((o) => o.id === has)) return d;
    s.year++; // a different year draws a different accident
  }
  throw new Error(`no accident with ${has}`);
}

describe("accidents", () => {
  it("don't happen to children, and your choices change the odds", () => {
    const kid = at(10);
    expect(accidentWeights(kid)).toEqual({ road: 0, work: 0, fall: 0 });
    const s = at(30);
    s.flags.vehicle = "transit";
    const bus = accidentWeights(s).road;
    s.flags.vehicle = "bike";
    expect(accidentWeights(s).road).toBeGreaterThan(3 * bus);
    s.job = { occ: "construction", title: "Construction worker", mult: 1, years: 2, level: 0, formal: false, industry: "construction" };
    expect(accidentWeights(s).work).toBeGreaterThan(0);
    s.job = { occ: "itsupport", title: "IT support technician", mult: 1, years: 2, level: 0, formal: true, industry: "tech" };
    expect(accidentWeights(s).work).toBe(0);
  });

  it("are worse on the roads of poorer countries", () => {
    const rich = at(30, 7, "USA");
    const poor = at(30, 7, "NGA");
    rich.flags.vehicle = poor.flags.vehicle = "used";
    expect(accidentWeights(poor).road).toBeGreaterThan(accidentWeights(rich).road);
  });

  it("can go to court years later, tagged with the choice that started it", () => {
    const s = at(30);
    s.flags.vehicle = "transit"; // never at fault on the bus
    const d = accident(s, "sue");
    choose(s, d.id, "sue");
    const n = s.choices!.length - 1;
    const f = (s.followUps ?? []).find((x) => x.event === "accident_case");
    expect(f).toBeTruthy();
    expect(f!.cause).toBe(n);
    while (s.year < f!.year) {
      s.pending = [];
      advance(s);
    }
    const court = s.pending.find((x) => x.event === "accident_case");
    expect(court?.cause).toBe(n);
    choose(s, court!.id, "hear");
    expect(s.luckLog!.some((l) => /injury case/.test(l.text))).toBe(true);
  });

  it("costs you when it was your fault", () => {
    const s = at(30);
    s.flags.vehicle = "bike";
    const d = accident(s, "own");
    const before = s.holdings.cash + s.consumerDebt * -1;
    choose(s, d.id, "own");
    expect(s.holdings.cash - s.consumerDebt).toBeLessThan(before);
    expect(s.log.some((l) => /own up/.test(l.text))).toBe(true);
  });

  it("happens in about half of lives, and a lasting injury in a few", () => {
    let n = 0;
    let lasting = 0;
    const lives = 120;
    for (let i = 1; i <= lives; i++) {
      const s = newGame({ mode: "random", seed: i * 7919 });
      runLife(s, (t, d) => {
        if (d.event === "accident") n++;
        return typical(t, d);
      });
      lasting += s.luckLog!.filter((l) => l.text === "An injury that stays with you").length;
    }
    expect(n / lives).toBeGreaterThan(0.2);
    expect(n / lives).toBeLessThan(1.2);
    expect(lasting / lives).toBeLessThan(0.2);
  });
});
