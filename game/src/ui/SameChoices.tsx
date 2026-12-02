import { useEffect, useMemo, useState } from "react";
import { percentile, quantile, rerolls, usd, type LifeState, type Rerolls } from "../engine";
import { useWidth } from "./charts";

export const REROLLS = 1000;

export interface RerollState {
  r: Rerolls | null;
  done: number;
}

/** Live the finished life again REROLLS times with the same choices and new luck, filling in as it goes. */
export function useRerolls(s: LifeState, start: boolean): RerollState {
  const [st, setSt] = useState<RerollState>({ r: null, done: 0 });
  useEffect(() => {
    if (!start) return;
    let live = true;
    rerolls(
      s,
      REROLLS,
      (r, done) => live && setSt({ r: { mine: r.mine, lives: r.lives.slice() }, done }),
      () => !live,
    );
    return () => {
      live = false;
    };
  }, [s, start]);
  return st;
}

/** "top 8%" or "bottom 30%" of the rerolls, from the share you did better than. */
export function placeText(p: number): string {
  return p >= 0.5 ? `top ${Math.max(1, Math.round((1 - p) * 100))}%` : `bottom ${Math.max(1, Math.round(p * 100))}%`;
}

function compact(v: number): string {
  const a = Math.abs(v);
  const sign = v < 0 ? "−" : "";
  if (a >= 1e9) return `${sign}$${+(a / 1e9).toPrecision(2)}B`;
  if (a >= 1e6) return `${sign}$${+(a / 1e6).toPrecision(2)}M`;
  if (a >= 1e3) return `${sign}$${+(a / 1e3).toPrecision(2)}k`;
  return `${sign}$${Math.round(a)}`;
}

// wealth runs from debts to fortunes: a signed log scale keeps both ends and zero readable
const SCALE = 5000;
const f = (w: number) => Math.asinh(w / SCALE);

/** How the rerolled lives spread out, with yours marked. */
function Spread({ lives, mine }: { lives: number[]; mine: number }) {
  const [ref, w] = useWidth<HTMLDivElement>(640);
  const h = 170;
  const pad = { l: 8, r: 8, t: 40, b: 22 };
  const bins = Math.max(16, Math.min(40, Math.round(w / 18)));
  const view = useMemo(() => {
    const xs = lives.map(f);
    const lo = Math.min(f(mine), ...xs);
    const hi = Math.max(f(mine), ...xs, lo + 1e-6);
    const counts = new Array(bins).fill(0);
    for (const x of xs) counts[Math.min(bins - 1, Math.floor(((x - lo) / (hi - lo)) * bins))]++;
    return { lo, hi, counts };
  }, [lives, mine, bins]);
  const { lo, hi, counts } = view;
  const iw = w - pad.l - pad.r;
  const ih = h - pad.t - pad.b;
  const sx = (x: number) => pad.l + ((x - lo) / (hi - lo)) * iw;
  const bw = iw / bins;
  const sx0 = (x: number) => pad.l + ((x - lo) / (hi - lo)) * iw;
  // labels at powers of ten, dropping any that would crowd the one before
  const ticks: number[] = [];
  for (const v of [-1e7, -1e6, -1e5, -1e4, 0, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10]) {
    if (f(v) < lo || f(v) > hi) continue;
    const x = sx0(f(v));
    if (x < 18 || x > w - 18) continue;
    if (ticks.length && x - sx0(f(ticks[ticks.length - 1])) < 46) continue;
    ticks.push(v);
  }
  const mx = sx(f(mine));
  // a gentle smoothing of the counts, drawn as a soft curve through the bin centres
  const smooth = counts.map((_, i) => (0.25 * (counts[i - 1] ?? counts[i]) + 0.5 * counts[i] + 0.25 * (counts[i + 1] ?? counts[i])));
  const peak = Math.max(1e-6, ...smooth);
  const pts = smooth.map((c, i) => [pad.l + (i + 0.5) * bw, pad.t + ih - (c / peak) * ih] as const);
  const ends = [[pad.l, pts[0][1]] as const, ...pts, [pad.l + iw, pts[pts.length - 1][1]] as const];
  let curve = `M${ends[0][0]} ${ends[0][1]}`;
  for (let i = 0; i < ends.length - 1; i++) {
    const p0 = ends[Math.max(0, i - 1)], p1 = ends[i], p2 = ends[i + 1], p3 = ends[Math.min(ends.length - 1, i + 2)];
    const c1y = Math.min(pad.t + ih, p1[1] + (p2[1] - p0[1]) / 6), c2y = Math.min(pad.t + ih, p2[1] - (p3[1] - p1[1]) / 6);
    curve += ` C${p1[0] + (p2[0] - p0[0]) / 6} ${c1y} ${p2[0] - (p3[0] - p1[0]) / 6} ${c2y} ${p2[0]} ${p2[1]}`;
  }
  // where the curve passes your life, for the marker to stand on
  const at = Math.min(pts.length - 1, Math.max(0, Math.floor((mx - pad.l) / bw)));
  const my = pts[at][1];
  return (
    <div ref={ref} className="spread">
      <svg width={w} height={h} role="img" aria-label={`How ${lives.length} rerolled lives spread out by average adult wealth, with yours marked at ${usd(mine)}`}>
        <defs>
          <linearGradient id="spread-luck" x1="0" x2="1" y1="0" y2="0">
            <stop offset="0" stopColor="var(--luck-bad)" stopOpacity={0.55} />
            <stop offset="0.5" stopColor="var(--series-1)" stopOpacity={0.35} />
            <stop offset="1" stopColor="var(--luck-good)" stopOpacity={0.6} />
          </linearGradient>
        </defs>
        <path d={`${curve} L${pad.l + iw} ${pad.t + ih} L${pad.l} ${pad.t + ih} Z`} fill="url(#spread-luck)" />
        <path d={curve} fill="none" stroke="var(--ink-2)" strokeWidth={1.5} strokeLinejoin="round" />
        <line x1={pad.l} x2={w - pad.r} y1={pad.t + ih + 0.5} y2={pad.t + ih + 0.5} stroke="var(--grid)" />
        {ticks.map((v) => (
          <text key={v} x={sx(f(v))} y={h - 6} textAnchor="middle" className="tick">
            {v === 0 ? "$0" : compact(v)}
          </text>
        ))}
        <line x1={mx} x2={mx} y1={my + 4} y2={pad.t + ih} stroke="var(--ink)" strokeWidth={1.5} strokeDasharray="2 3" />
        <g transform={`translate(${mx} ${my - 15})`} className="you-marker">
          <circle cx={0} cy={-7} r={3.6} fill="var(--ink)" />
          <path d="M-5.5 7 C-5.5 0 -3.5 -2.6 0 -2.6 S5.5 0 5.5 7 Z" fill="var(--ink)" />
          <circle cx={0} cy={13} r={3} fill="var(--sheet)" stroke="var(--ink)" strokeWidth={2} />
        </g>
        <text x={Math.min(Math.max(mx, pad.l + 14), w - pad.r - 14)} y={Math.max(11, my - 30)} textAnchor="middle" className="you">
          You
        </text>
      </svg>
    </div>
  );
}

/** Same choices, different luck: your life lived again with new luck, and where yours landed among them. */
export function SameChoices({ st }: { st: RerollState }) {
  const { r, done } = st;
  const wealth = useMemo(() => (r ? r.lives.map((l) => l.wealth) : []), [r]);
  if (!r || !wealth.length) {
    return (
      <section className="card same-choices" aria-live="polite">
        <span className="eyebrow">Same choices, different luck</span>
        <p style={{ margin: 0 }}>Living your life again with every choice the same and new luck…</p>
        <div className="progress">
          <span style={{ width: "2%" }} />
        </div>
      </section>
    );
  }
  const p = percentile(wealth, r.mine.wealth);
  const ages = r.lives.map((l) => l.died);
  const longer = ages.filter((a) => a > r.mine.died).length / ages.length;
  const n = wealth.length;
  const running = done < REROLLS;
  return (
    <section className="card same-choices" aria-live="polite">
      <span className="eyebrow">Same choices, different luck</span>
      <p className="same-head">
        Your life landed in the <b>{placeText(p)}</b> of {n.toLocaleString("en-US")} lives with your exact choices.
      </p>
      <Spread lives={wealth} mine={r.mine.wealth} />
      {running && (
        <div className="progress" aria-label={`${done} of ${REROLLS} lives`}>
          <span style={{ width: `${Math.round((done / REROLLS) * 100)}%` }} />
        </div>
      )}
      <p style={{ margin: 0 }}>
        Your choices set the range. In the unluckiest tenth of these lives you'd have held {usd(quantile(wealth, 0.1))} on average as an
        adult, in the luckiest tenth {usd(quantile(wealth, 0.9))}, and {usd(quantile(wealth, 0.5))} in the middle. Where in that range you
        landed, at {usd(r.mine.wealth)}, was luck. You died at {r.mine.died}; in {Math.round(longer * 100)}% of these lives you'd have lived
        longer.
      </p>
      <p className="note" style={{ margin: 0 }}>
        Each life is the same birth in the same world history, answering every decision the way you did, with new luck: who you meet,
        offers and layoffs, illness, accidents. A decision that comes up a different number of times gets the answer you gave most. Trades
        and purchases made outside decisions aren't replayed, so your own life is shown replayed the same way, which can differ from the
        statement above.
      </p>
    </section>
  );
}
