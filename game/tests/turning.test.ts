import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { lifeDiffs, lifetimeWealth, replayChoices, turningPoints } from "../src/engine/forks";
import { advance, becauseOf, choose, FORKS } from "../src/engine/life";
import { breaks } from "../src/engine/luck";
import { newGame, runLife, typical } from "../src/engine/policy";
import { stream } from "../src/engine/rng";
import type { LifeState } from "../src/engine/types";
import { setWorld, type WorldData } from "../src/engine/world";

beforeAll(() => {
  setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")) as WorldData);
});

/** A life where every decision is picked at random, the way a player who isn't default-you would. */
function lived(seed: number): LifeState {
  const s = newGame({ mode: "random", seed });
  for (let g = 0; s.alive && g < 130; g++) {
    for (let k = 0; s.pending.length && k < 25; k++) {
      const d = s.pending[0];
      const ok = d.options.filter((o) => !o.disabled);
      choose(s, d.id, ok[Math.floor(stream(seed, "me", d.id).next() * ok.length)].id);
    }
    advance(s);
  }
  return s;
}

describe("the record of a life's decisions", () => {
  it("keeps every choice, with the options that were open and the big forks marked", () => {
    const s = lived(11);
    const cs = s.choices!;
    expect(cs.length).toBeGreaterThan(20);
    for (const c of cs) {
      expect(c.alts.map((a) => a.id)).not.toContain(c.option);
      expect(c.label).toBeTruthy();
    }
    expect(cs.some((c) => c.fork)).toBe(true);
    for (const c of cs) expect(c.fork).toBe(FORKS.has(c.event));
  });

  it("starts a trip back in time with nothing chosen yet", () => {
    const s = newGame({ mode: "timetravel", seed: 5, country: "USA", year: 1990, startAge: 18, background: "middle" });
    expect(s.choices).toEqual([]);
    expect(s.luckLog).toEqual([]);
  });

  it("tags what an earlier choice brings back with that choice", () => {
    let tagged = 0;
    for (const seed of [11, 12, 13, 14]) {
      const s = lived(seed);
      for (const l of s.log.filter((x) => x.cause != null)) {
        const c = s.choices![l.cause!];
        expect(c, "a cause points at a choice").toBeTruthy();
        expect(c.year).toBeLessThanOrEqual(l.year);
        expect(becauseOf(s, l.cause)).toContain(c.label);
        tagged++;
      }
      for (const c of s.choices!.filter((x) => x.cause != null)) expect(c.cause!).toBeLessThan(s.choices!.indexOf(c));
    }
    expect(tagged).toBeGreaterThan(0);
  });
});

describe("the luck ledger", () => {
  it("notes breaks with their odds, and the default twin keeps none", () => {
    const s = lived(12);
    const log = s.luckLog!;
    expect(log.length).toBeGreaterThan(0);
    for (const l of log) {
      expect(l.p).toBeGreaterThan(0);
      expect(l.p).toBeLessThanOrEqual(1);
    }
    const b = breaks(s);
    expect(b.good.length + b.bad.length).toBeGreaterThan(0);
    const twin = newGame({ mode: "random", seed: 12 });
    twin.flags.isTwin = true;
    runLife(twin, typical);
    expect(twin.luckLog).toEqual([]);
    expect(twin.choices).toEqual([]);
  });
});

describe("fork replay", () => {
  it("replays a life exactly when nothing is changed", () => {
    for (const seed of [11, 13]) {
      const s = lived(seed);
      const r = replayChoices(s).life;
      expect(lifetimeWealth(r)).toBeCloseTo(lifetimeWealth(s), 6);
      expect(r.death?.age).toBe(s.death?.age);
      expect(r.marriages ?? []).toEqual(s.marriages ?? []);
    }
  });

  it("takes the other road at the fork it's told to, and only there", () => {
    const s = lived(13);
    const i = s.choices!.findIndex((c) => c.fork && c.alts.length);
    const c = s.choices![i];
    const r = replayChoices(s, i, c.alts[0].id);
    expect(r.flipped).toBe(true);
    // up to the fork's year, the two lives are the same
    const base = replayChoices(s).life;
    const before = (x: LifeState) => x.history.filter((h) => h.year < c.year).map((h) => h.realNW);
    expect(before(r.life)).toEqual(before(base));
  });

  it("finds the turning points that mattered, in the order they came", async () => {
    const s = lived(12);
    const tp = await turningPoints(s);
    expect(tp.length).toBeGreaterThan(0);
    expect(tp.length).toBeLessThanOrEqual(5);
    for (let k = 1; k < tp.length; k++) expect(tp[k].n).toBeGreaterThanOrEqual(tp[k - 1].n);
    for (const t of tp) {
      expect(s.choices![t.n].label).toBe(t.chose);
      expect(t.instead).not.toBe(t.chose);
      expect(t.ratio !== 1 || t.diffs.length > 0).toBe(true);
    }
  });
});

describe("what else would have been different", () => {
  it("names the first marriage that changed, and never a person against themselves", () => {
    const s = lived(12);
    const other = (m: string[]) => ({ ...s, marriages: m }) as LifeState;
    const say = (a: string[], b: string[]) => lifeDiffs(other(a), other(b)).filter((x) => x.includes("marri"));
    expect(say(["Sam"], [])).toEqual(["never married"]);
    expect(say([], ["Ana"])).toEqual(["married Ana"]);
    expect(say(["Sam"], ["Ana"])).toEqual(["married Ana, not Sam"]);
    expect(say(["Sam", "Ana"], ["Sam", "Lee"])).toEqual(["married Lee, not Ana"]);
    expect(say(["Sam"], ["Sam", "Lee"])).toEqual(["married again, to Lee"]);
    expect(say(["Sam", "Ana"], ["Sam"])).toEqual(["not married again"]);
    expect(say(["Sam"], ["Sam"])).toEqual([]);
  });
});
