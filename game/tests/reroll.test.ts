import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { lifetimeWealth } from "../src/engine/forks";
import { advance, choose, createLife } from "../src/engine/life";
import { intlToUsd } from "../src/engine/macro";
import { newGame } from "../src/engine/policy";
import { habits, liveWith, percentile, quantile, rerolls, rerollSeed, rerollSetup } from "../src/engine/reroll";
import { stream } from "../src/engine/rng";
import type { LifeState } from "../src/engine/types";
import { setWorld, type WorldData } from "../src/engine/world";

beforeAll(() => {
  setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")) as WorldData);
});

/** A life where every decision is picked at random, the way a player who isn't default-you would. */
function lived(seed: number, setup?: Parameters<typeof newGame>[0]): LifeState {
  const s = newGame(setup ?? { mode: "random", seed });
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

const birth = (s: LifeState) => [s.name, s.sex, s.birthYear, s.birthCountry, s.familyPct, s.siblings, s.parents.ageAtBirth.join(), s.stats.health];

describe("same choices, different luck", () => {
  it("keeps the birth and changes what happens after it", () => {
    const s = lived(11);
    let differ = 0;
    for (let k = 0; k < 6; k++) {
      const t = liveWith(s, rerollSeed(s, k));
      expect(birth(createLife(rerollSetup(s, rerollSeed(s, k))))).toEqual(birth(createLife(s.setup)));
      expect(t.macroSeed).toBe(s.macroSeed);
      if (t.death?.age !== s.death?.age || Math.round(lifetimeWealth(t)) !== Math.round(lifetimeWealth(s))) differ++;
    }
    expect(differ).toBeGreaterThanOrEqual(4);
  });

  it("keeps the birth on a trip back in time too", () => {
    const setup = { mode: "timetravel" as const, seed: 7, country: "USA", year: 1990, startAge: 18, background: "middle" as const };
    const s = lived(7, setup);
    const t = liveWith(s, rerollSeed(s, 0));
    expect([t.birthYear, t.birthCountry, t.familyPct, t.name]).toEqual([s.birthYear, s.birthCountry, s.familyPct, s.name]);
  });

  it("with your own luck, lives your life again", () => {
    for (const seed of [11, 12]) {
      const s = lived(seed);
      const t = liveWith(s, s.seed);
      expect(t.death?.age).toBe(s.death?.age);
      expect(t.choices).toEqual([]); // replays keep no record
      // no trades outside decisions in these lives, so the replay is the life
      expect(lifetimeWealth(t)).toBeCloseTo(lifetimeWealth(s), 0);
    }
  });

  it("answers each decision the way you did the same time it came up", () => {
    const s = lived(13);
    const ch = habits(s);
    const first = s.choices!.find((c) => c.alts.length)!;
    const d = { id: "x", event: first.event, year: 0, title: "", text: "", options: [{ id: first.option, label: "" }, ...first.alts.map((a) => ({ id: a.id, label: "" }))] };
    expect(ch(s, d as never)).toBe(first.option);
  });

  it("never reuses the life's own seed and gives each reroll its own", () => {
    const s = lived(11);
    const seeds = new Set(Array.from({ length: 500 }, (_, k) => rerollSeed(s, k)));
    expect(seeds.has(s.seed)).toBe(false);
    expect(seeds.size).toBe(500);
  });

  it("places your life among the rerolls", async () => {
    const s = lived(12);
    let batches = 0;
    const r = await rerolls(s, 40, () => batches++, undefined, 10);
    expect(r.lives).toHaveLength(40);
    expect(batches).toBe(4);
    expect(r.mine.wealth).toBeCloseTo(intlToUsd(s.macroSeed, lifetimeWealth(liveWith(s, s.seed))), 0);
    const w = r.lives.map((l) => l.wealth);
    const p = percentile(w, r.mine.wealth);
    expect(p).toBeGreaterThanOrEqual(0);
    expect(p).toBeLessThanOrEqual(1);
    expect(new Set(w.map(Math.round)).size).toBeGreaterThan(20); // luck spreads the outcomes
    expect(quantile(w, 0.1)).toBeLessThanOrEqual(quantile(w, 0.9));
  });

  it("stops when cancelled", async () => {
    const s = lived(11);
    let n = 0;
    const r = await rerolls(s, 100, undefined, () => ++n > 5);
    expect(r.lives).toHaveLength(5);
  });
});

describe("percentile", () => {
  it("counts the share below, ties as half", () => {
    expect(percentile([1, 2, 3, 4], 5)).toBe(1);
    expect(percentile([1, 2, 3, 4], 0)).toBe(0);
    expect(percentile([1, 2, 3, 4], 3)).toBe(0.625);
  });
});
