// Print where a life landed among rerolls of its luck: a life lived with random choices, then lived again with new luck.
// Usage: npx tsx scripts/rerolls.ts [seed] [n]
import { readFileSync } from "node:fs";
import { advance, choose } from "../src/engine/life";
import { newGame } from "../src/engine/policy";
import { percentile, quantile, rerolls } from "../src/engine/reroll";
import { stream } from "../src/engine/rng";
import { setWorld } from "../src/engine/world";

setWorld(JSON.parse(readFileSync(new URL("../public/data/world.json", import.meta.url), "utf8")));
const seed = Number(process.argv[2] ?? 11);
const n = Number(process.argv[3] ?? 200);
const s = newGame({ mode: "random", seed });
for (let g = 0; s.alive && g < 130; g++) {
  for (let k = 0; s.pending.length && k < 25; k++) {
    const d = s.pending[0];
    const ok = d.options.filter((o) => !o.disabled);
    choose(s, d.id, ok[Math.floor(stream(seed, "me", d.id).next() * ok.length)].id);
  }
  advance(s);
}
const t0 = Date.now();
const r = await rerolls(s, n);
const w = r.lives.map((l) => l.wealth);
const a = r.lives.map((l) => l.died);
console.log(`${s.name}, ${s.birthCountry} ${s.birthYear}: ${n} rerolls in ${Date.now() - t0}ms`);
console.log(`mine $${Math.round(r.mine.wealth)} died ${r.mine.died}; better than ${(100 * percentile(w, r.mine.wealth)).toFixed(1)}% of rerolls`);
console.log(`rerolls p10 $${Math.round(quantile(w, 0.1))} median $${Math.round(quantile(w, 0.5))} p90 $${Math.round(quantile(w, 0.9))}`);
console.log(`lived longer than ${(100 * percentile(a, r.mine.died)).toFixed(1)}%; ages p10 ${quantile(a, 0.1)} median ${quantile(a, 0.5)} p90 ${quantile(a, 0.9)}`);
