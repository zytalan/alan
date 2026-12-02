import type { LifeState } from "../src/engine/types";

type Entry = LifeState["log"][number];

/**
 * The log entries not printed yet. The engine files a year's headlines at the top of that year,
 * in the middle of the log, so a running index would print the entries after them a second time.
 */
export function unprinted(log: Entry[], printed: WeakSet<Entry>): Entry[] {
  const out = log.filter((l) => !printed.has(l));
  for (const l of out) printed.add(l);
  return out;
}
