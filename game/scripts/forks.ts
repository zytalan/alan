// Print a life's turning points and luck ledger: a life lived with random choices, then each big fork replayed.
// Usage: npx tsx scripts/forks.ts [seed]
import { readFileSync } from "node:fs";
import { advance, choose } from "../src/engine/life";
import { lifetimeWealth, replayChoices, turningPoints } from "../src/engine/forks";
import { breaks, oddsPhrase, rarity } from "../src/engine/luck";
import { newGame } from "../src/engine/policy";
import { stream } from "../src/engine/rng";
import { setWorld } from "../src/engine/world";

setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")));
const seed = Number(process.argv[2] ?? 11);
const s = newGame({ mode: "random", seed });
for (let g = 0; s.alive && g < 130; g++) {
  for (let k = 0; s.pending.length && k < 25; k++) {
    const d = s.pending[0];
    const ok = d.options.filter((o) => !o.disabled);
    choose(s, d.id, ok[Math.floor(stream(seed, "me", d.id).next() * ok.length)].id);
  }
  advance(s);
}
console.log(s.name, s.country, "died", s.death?.age, "choices", s.choices?.length, "forks", s.choices?.filter((c) => c.fork).length);
const mirror = replayChoices(s).life;
console.log("life avg", Math.round(lifetimeWealth(s)), "replayed", Math.round(lifetimeWealth(mirror)), "replay died", mirror.death?.age);
const t0 = Date.now();
const tp = await turningPoints(s);
console.log(`turning points in ${Date.now() - t0}ms`);
for (const t of tp) console.log(`  ${t.age} ${t.title}: chose "${t.chose}", instead "${t.instead}": $${Math.round(t.mine)} -> $${Math.round(t.theirs)} | ${t.diffs.join("; ")}`);
const b = breaks(s);
for (const l of [...b.good, ...b.bad]) console.log(`  ${l.good ? "+" : "-"} ${l.age} ${l.text} (${oddsPhrase(rarity(l))})`);
console.log("log lines with a cause", s.log.filter((l) => l.cause != null).length);
