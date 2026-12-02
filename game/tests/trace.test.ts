import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { createLife } from "../src/engine/life";
import { runLife, typical } from "../src/engine/policy";
import { setWorld, type WorldData } from "../src/engine/world";
import { unprinted } from "../scripts/newlines";

beforeAll(() => {
  setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")) as WorldData);
});

// Jennifer, the benchmark life: her mother dies in 2011 and she inherits in 2023
const jennifer = () => createLife({ mode: "random", seed: 7, country: "AUS", birthYear: 1975, familyPct: 0.58 });

describe("trace output", () => {
  it("prints each log entry once, even when headlines are filed above it", () => {
    const s = jennifer();
    const printed = new WeakSet<(typeof s.log)[number]>();
    const out: string[] = [];
    runLife(s, typical, (t) => {
      for (const l of unprinted(t.log, printed)) out.push(`${l.year} ${l.text}`);
      return false;
    });
    out.push(...unprinted(s.log, printed).map((l) => `${l.year} ${l.text}`));
    expect(out.filter((x) => x.includes("Your mother dies"))).toHaveLength(1);
    expect(out.filter((x) => x.includes("You inherit"))).toHaveLength(1);
    expect(out).toHaveLength(s.log.length);
  });

  it("applies a parent's death and the inheritance once", () => {
    const s = runLife(jennifer(), typical);
    expect(s.log.filter((l) => l.text.startsWith("Your mother dies"))).toHaveLength(1);
    expect(s.log.filter((l) => l.text.startsWith("You inherit"))).toHaveLength(1);
    expect(s.history.filter((h) => h.moves?.inherit)).toHaveLength(1);
  });
});
