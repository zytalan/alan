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
  const h = 150;
  const pad = { l: 8, r: 8, t: 18, b: 22 };
  const bins = Math.max(16, Math.min(40, Math.round(w / 18)));
  const view = useMemo(() => {
    const xs = lives.map(f);
    const lo = Math.min(f(mine), ...xs);
    const hi = Math.max(f(mine), ...xs, lo + 1e-6);
    const counts = new Array(bins).fill(0);
    for (const x of xs) counts[Math.min(bins - 1, Math.floor(((x - lo) / (hi - lo)) * bins))]++;
    return { lo, hi, counts, top: Math.max(1, ...counts) };
  }, [lives, mine, bins]);
  const { lo, hi, counts, top } = view;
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
  return (
    <div ref={ref} className="spread">
      <svg width={w} height={h} role="img" aria-label={`How ${lives.length} rerolled lives spread out by average adult wealth, with yours marked at ${usd(mine)}`}>
        {counts.map((c, i) => {
          const bh = (c / top) * ih;
          const x0 = pad.l + i * bw;
          const below = x0 + bw / 2 < mx;
          return c ? (
            <rect key={i} x={x0 + 1} y={pad.t + ih - bh} width={Math.max(1, bw - 2)} height={bh} rx={1.5} fill="var(--series-1)" opacity={below ? 0.35 : 0.8} />
          ) : null;
        })}
        <line x1={pad.l} x2={w - pad.r} y1={pad.t + ih + 0.5} y2={pad.t + ih + 0.5} stroke="var(--grid)" />
        {ticks.map((v) => (
          <text key={v} x={sx(f(v))} y={h - 6} textAnchor="middle" className="tick">
            {v === 0 ? "$0" : compact(v)}
          </text>
        ))}
        <line x1={mx} x2={mx} y1={pad.t - 4} y2={pad.t + ih} stroke="var(--ink)" strokeWidth={2} />
        <text x={Math.min(Math.max(mx, pad.l + 14), w - pad.r - 14)} y={pad.t - 7} textAnchor="middle" className="you">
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
