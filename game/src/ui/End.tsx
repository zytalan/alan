import { useEffect, useMemo, useState } from "react";
import {
  buildReport, causePhrase, country, countryIn, countryName, deskValue, farewell, flagEmoji, intlToUsd, lifeCode, localUnitsReadable, nearest, oneIn, pct,
  oddsPhrase, percentile, rarity, toIntl2021, usd, wageYears, type Farewell as Told, type LifeState, type Report, type YearTold,
} from "../engine";
import { formatMult, LifeChart, LuckBars } from "./charts";
import { Coin, currencySymbol, METAL_LABEL, metalFor } from "./Coin";
import { placeText, REROLLS, SameChoices, useRerolls } from "./SameChoices";
import { CompanionsEnd, useCompanions } from "./Companions";
import { Farewell } from "./Farewell";
import { LifeStrip } from "./LifeStrip";
import { Peers } from "./Peers";
import { ShareImage, StoneImage } from "./ShareCard";

/** The life in a few sentences, and the years that did the most for your money and the most against it. */
function LifeTold({ f }: { f: Told }) {
  const year = (t: YearTold, label: string, tone: "good" | "bad") => (
    <div className={`told ${tone}`}>
      <span className="eyebrow">{label}</span>
      <b>
        {t.year}, at {t.age}
      </b>
      <span className="v num">
        {t.usd >= 0 ? "+" : "−"}
        {usd(Math.abs(t.usd))}
      </span>
      {t.why && <span className="note">Biggest cause: {t.why}</span>}
      {t.line && <p>{t.line}</p>}
    </div>
  );
  return (
    <section className="card">
      <span className="eyebrow">Your life</span>
      <div className="story-text">
        {f.story.map((p, i) => (
          <p key={i}>{p}</p>
        ))}
      </div>
      <p className="epitaph">“{f.epitaph}”</p>
      {(f.best || f.worst) && (
        <>
          <span className="eyebrow">Change in your net worth over a year, after inflation, in today's US dollars</span>
          <div className="told-years">
            {f.best && year(f.best, "Your best year", "good")}
            {f.worst && year(f.worst, "Your worst year", "bad")}
          </div>
        </>
      )}
    </section>
  );
}

/** The big forks replayed the other way, with the same luck: what each would have changed. */
function TurningPoints({ r }: { r: Report }) {
  if (!r.turning?.length) return null;
  return (
    <section className="card">
      <span className="eyebrow">Turning points</span>
      <ol className="turning">
        {r.turning.map((t) => {
          const d = t.theirs - t.mine;
          return (
            <li key={`${t.n}-${t.instead}`}>
              <span className="when">
                {t.year}, at {t.age}
              </span>
              <span className="what">
                <b>{t.title}</b> You chose “{t.chose}”. Had you chosen “{t.instead}”:
              </span>
              <span className={`v num ${d >= 0 ? "up" : "down"}`}>
                {d >= 0 ? "+" : "−"}
                {usd(Math.abs(d))}
              </span>
              {t.diffs.length > 0 && <span className="else">You'd have {t.diffs.join(", ")}.</span>}
            </li>
          );
        })}
      </ol>
      <p className="note" style={{ margin: 0 }}>
        Each of your big decisions, replayed the other way with the same luck: the same people to meet, the same markets, the same
        health draws. Amounts are the change in your average adult wealth, in today's US dollars. Your other decisions stay as you made
        them; trades and moves made outside decisions aren't replayed.
      </p>
    </section>
  );
}

/** The rarest luck of the life, good and bad, with the odds. */
function Breaks({ r }: { r: Report }) {
  const b = r.breaks;
  if (!b || (!b.good.length && !b.bad.length)) return null;
  const row = (l: Report["breaks"]["good"][number], i: number) => (
    <li key={i} className={l.good ? "good" : "bad"}>
      <span className="when">{l.age}</span>
      <span>{l.text}</span>
      <span className="note num">{oddsPhrase(rarity(l))}</span>
    </li>
  );
  return (
    <div className="breaks">
      {b.good.length > 0 && (
        <>
          <span className="eyebrow">Your luckiest breaks</span>
          <ul>{b.good.map(row)}</ul>
        </>
      )}
      {b.bad.length > 0 && (
        <>
          <span className="eyebrow">Your worst luck</span>
          <ul>{b.bad.map(row)}</ul>
        </>
      )}
    </div>
  );
}

/** Money that passed between generations: what you inherited, gave and left. */
function FamilyMoney({ s, r }: { s: LifeState; r: Report }) {
  const today = (h: LifeState["history"][number], amount: number) => intlToUsd(s.macroSeed, toIntl2021(h.country, s.macroSeed, h.year, amount));
  let inherited = 0;
  let care = 0;
  let given = 0;
  for (const h of s.history) {
    for (const [k, v] of Object.entries(h.moves ?? {})) {
      if (k === "inherit") inherited += today(h, v);
      else if (/^ev:Your (mother|father)'s care$/.test(k)) care -= today(h, v);
      else if (k.startsWith("ev:A deposit for ")) given -= today(h, v);
    }
  }
  const kids = s.kids.length;
  const last = s.history[s.history.length - 1];
  if (!kids && inherited <= 0 && care <= 0) return null;
  const left = Math.max(0, r.finalUsd);
  const each = kids ? left / kids : 0;
  const eachWy = kids && last ? wageYears(s, Math.max(0, last.netWorth) / kids, last.year, last.country) : 0;
  return (
    <section className="card">
      <span className="eyebrow">What passed between generations, in today's US dollars</span>
      <div className="kv">
        <span>You inherited</span>
        <span className="num">{inherited > 0 ? usd(inherited) : "Nothing"}</span>
        {care > 0 && (
          <>
            <span>Your share of your parents' care</span>
            <span className="num">{usd(care)}</span>
          </>
        )}
        {given > 0 && (
          <>
            <span>Given to your children while you lived</span>
            <span className="num">{usd(given)}</span>
          </>
        )}
        <span>You left</span>
        <span className="num">{r.finalUsd < 0 ? `debts of ${usd(-r.finalUsd)}` : usd(left)}</span>
      </div>
      <p style={{ margin: 0 }}>
        {!kids
          ? "You had no children. What you left goes to the rest of your family."
          : s.partner
            ? `It goes to ${s.partner.name} first, then to your ${kids === 1 ? "child" : `${kids} children`}.`
            : left > 0
              ? `${kids === 1 ? "Your child inherits" : `Each of your ${kids} children inherits`} ${usd(each)}: ${eachWy >= 0.1 ? `${eachWy.toFixed(1)} years of a typical wage in ${countryName(last!.country)}` : "less than a month's typical pay"}.`
              : `Your ${kids === 1 ? "child inherits" : "children inherit"} nothing.`}
      </p>
    </section>
  );
}

const MONEY_FOR: Record<string, string> = {
  security: "security",
  freedom: "freedom",
  family: "your family",
  status: "status",
  impact: "changing something",
};

export function End({ s, onAgain, onReplay, onReport }: { s: LifeState; onAgain: () => void; onReplay: () => void; onReport: (r: Report) => void }) {
  const [report, setReport] = useState<Report | null>(null);
  const [progress, setProgress] = useState(0);
  const [copied, setCopied] = useState(false);
  // an adult life gets its farewell before the statement, while the statement is worked out
  const told = useMemo(() => (s.death && s.death.age >= 18 ? farewell(s) : null), [s]);
  const cs = useCompanions(s);
  const [phase, setPhase] = useState<"farewell" | "statement">(told ? "farewell" : "statement");
  const [card, setCard] = useState<"statement" | "stone">("statement");

  useEffect(() => {
    let live = true;
    buildReport(s, { onProgress: (d, t) => live && setProgress(d / t) }).then((r) => {
      if (!live) return;
      setReport(r);
      onReport(r);
    });
    return () => {
      live = false;
    };
    // a report is built once per finished life
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s]);

  // once the statement is ready, the life is lived again with the same choices and new luck
  const rr = useRerolls(s, report != null && report.age >= 18);

  if (phase === "farewell" && told) return <Farewell s={s} f={told} cs={cs} onDone={() => (setPhase("statement"), window.scrollTo(0, 0))} />;

  if (!report) {
    return (
      <main className="wrap loading" aria-live="polite">
        <div style={{ display: "grid", gap: 12, width: "min(420px, 100%)" }}>
          <span className="eyebrow">Statement of a life</span>
          <p style={{ margin: 0 }}>
            Living {s.country !== s.birthCountry ? 310 : 250} other lives born in {s.birthYear} to see where you stand…
          </p>
          <div className="progress">
            <span style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
        </div>
      </main>
    );
  }

  const r = report;
  if (r.age < 18) return <ShortLife s={s} r={r} onAgain={onAgain} onReplay={onReplay} />;
  const usdNow = (intl: number) => intlToUsd(s.macroSeed, intl);
  const c = country(s.birthCountry);
  const here = countryIn(s.birthCountry);
  const beat = (p: number) => (p >= 0.999 ? "99.9%" : pct(p));
  const captured = (x: number) => (x < 0.01 ? `${(x * 100).toFixed(2)}%` : pct(Math.min(x, 9.99)));
  const series = [
    { key: "you", label: "You", color: "var(--series-1)", points: r.you.map((p) => ({ x: p.age, y: usdNow(p.real) })) },
    { key: "twin", label: "Default you", color: "var(--series-2)", points: r.twin.map((p) => ({ x: p.age, y: usdNow(p.real) })) },
    { key: "steady", label: "Index-fund you", color: "var(--series-3)", points: r.steady.map((p) => ({ x: p.age, y: usdNow(p.real) })) },
  ].map((ser) => ({ ...ser, points: ser.points.filter((p) => p.x >= Math.max(15, s.startAge)) }));

  // the coin at its best: the year your net worth was the most years of a typical local wage
  const peak = s.history.reduce(
    (b, h) => {
      const wy = wageYears(s, h.netWorth, h.year, h.country);
      return wy > b.wy ? { wy, age: h.age } : b;
    },
    { wy: -Infinity, age: r.age },
  );
  const peakWy = Number.isFinite(peak.wy) ? peak.wy : 0;
  const metal = metalFor(peakWy);

  const dk = s.desk;
  const desk =
    dk && dk.stats.trades > 0
      ? {
          // money moved in decades apart is compared after inflation, in today's dollars
          profit: intlToUsd(s.macroSeed, toIntl2021(s.country, s.macroSeed, s.year, deskValue(s)) - dk.stats.flowsReal),
          costs: intlToUsd(s.macroSeed, dk.stats.costsReal),
          best: dk.stats.best && dk.stats.best.pnl > 0 ? `${dk.stats.best.name}` : null,
          worst: dk.stats.worst && dk.stats.worst.pnl < 0 ? `${dk.stats.worst.name}` : null,
          drawdown: dk.stats.drawdown,
        }
      : null;
  const luckRows = [
    { label: "Where you were born", value: r.luck.country, note: `A typical life in ${here} vs. a typical life on Earth` },
    { label: "Family & fortune", value: r.luck.family, note: "Default-you vs. a typical life here: family, health, events" },
    { label: "Your choices", value: r.luck.choices, note: "You vs. default-you: same birth, same luck" },
  ];

  const share = [
    `Lot in Life — ${r.name}`,
    `Born ${r.birthYear} in ${here} (${oneIn(Number(s.flags.birthShare ?? 0))} babies that year)`,
    `Died at ${r.age}${r.cause ? `, ${causePhrase(r.cause)}` : ""}`,
    `Peak wealth ≈ ${usd(r.peakUsd)} in today's money; richer over a lifetime than ${beat(r.worldPct)} of people born that year`,
    `Birth ${formatMult(r.luck.country)} · Fortune ${formatMult(r.luck.family)} · Choices ${formatMult(r.luck.choices)} (grade ${r.grade})`,
    ...r.standing.stats.filter((x) => x.key === "world").map((x) => `Best world rank for my age: ${x.value.toLowerCase()}`),
    rr.r && rr.done >= REROLLS
      ? `Same choices, rerolled luck: ${placeText(percentile(rr.r.lives.map((l) => l.wealth), rr.r.mine.wealth))} of ${REROLLS.toLocaleString("en-US")} lives`
      : "",
    r.hindsight ? `Time travel: captured ${captured(r.hindsight.captured)} of perfect hindsight` : "",
    told ? `“${told.epitaph}”` : "",
    `Life code ${lifeCode(s)}`,
  ]
    .filter(Boolean)
    .join("\n");

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(share);
      setCopied(true);
    } catch {
      const el = document.getElementById("share-text");
      if (el) {
        const range = document.createRange();
        range.selectNodeContents(el);
        const sel = window.getSelection();
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
  };

  return (
    <main className="wrap statement">
      <header className="statement-head">
        <Coin
          metal={metal}
          legend={`${r.name} · ${countryName(s.birthCountry)} · ${r.birthYear}–${r.deathYear} ·`}
          symbol={localUnitsReadable(s) ? currencySymbol(country(s.country).cur) : "$"}
          age={r.age}
          size={112}
        />
        <div>
          <span className="eyebrow">Statement of a life</span>
          <h1>
            {r.name} <span aria-hidden="true">{flagEmoji(c.i2)}</span>
          </h1>
          <p style={{ margin: 0, color: "var(--ink-2)" }}>
            {r.birthYear}–{r.deathYear} · {countryName(s.birthCountry)}
            {s.country !== s.birthCountry ? ` → ${countryName(s.country)}` : ""} · died at {r.age}
            {r.cause ? `, ${causePhrase(r.cause)}` : ""}
          </p>
          <p className="tier">
            Your coin at its best: <b>{METAL_LABEL[metal]}</b>
            {peakWy > 0 ? ` · ${peakWy.toFixed(1)} years of a typical wage, at ${peak.age}` : ""}
          </p>
        </div>
      </header>

      <section className="headline">
        <div className="stamp" aria-label={`Grade for your choices: ${r.grade}`}>
          <div>
            <b>{r.grade}</b>
            <small>choices</small>
          </div>
        </div>
        <div className="figure">
          <span className="eyebrow">Your peak wealth, in today's US dollars</span>
          <div className="v">{usd(r.peakUsd)}</div>
          <p>
            Across your adult life you held {usd(r.lifeAvgUsd)} on average — more than {beat(r.worldPct)} of people born in {r.birthYear}{" "}
            worldwide, and {beat(r.countryPct)} of those born in {here}.
            {r.finalUsd > 0 ? ` You left ${usd(r.finalUsd)} behind.` : r.finalUsd < 0 ? ` You died owing ${usd(-r.finalUsd)}.` : ""}
          </p>
        </div>
      </section>

      {told && <LifeTold f={told} />}

      <LifeStrip s={s} title="Your life, year by year" />

      <Peers s={s} r={r} />

      <CompanionsEnd s={s} cs={cs} />

      <SameChoices st={rr} />

      <TurningPoints r={r} />

      <section className="grid2">
        <div className="card">
          <span className="eyebrow">How much was luck</span>
          <LuckBars rows={luckRows} />
          <p className="note" style={{ margin: 0 }}>
            Multipliers on average adult wealth. Your grade measures only the last one: what your choices did with the hand you
            were dealt. Market timing: the real markets of your lifetime left default-you with {formatMult(r.luck.market)} what an
            average re-roll of history would have.
          </p>
          <Breaks r={r} />
        </div>
        <div className="card">
          <span className="eyebrow">Your life, in numbers</span>
          <div className="kv">
            <span>Born</span>
            <span>
              {oneIn(Number(s.flags.birthShare ?? 0))} babies in {r.birthYear}
            </span>
            <span>Average happiness</span>
            <span className="num">{Math.round(r.avgHappiness)} / 100</span>
            <span>Your average adult wealth</span>
            <span className="num">{usd(r.lifeAvgUsd)}</span>
            <span>Median, everyone born that year</span>
            <span className="num">{usd(usdNow(r.worldMedian))}</span>
            <span>Median, born in {here}</span>
            <span className="num">{usd(usdNow(r.countryMedian))}</span>
            <span>Default-you</span>
            <span className="num">{usd(usdNow(r.twinPeak))}</span>
            <span>Index-fund you</span>
            <span className="num">{usd(usdNow(r.steadyPeak))}</span>
            {desk && (
              <>
                <span>Trading desk profit, after costs</span>
                <span className="num">{usd(desk.profit)}</span>
                <span>Fees and tax paid</span>
                <span className="num">{usd(desk.costs)}</span>
                {desk.best && (
                  <>
                    <span>Best trade</span>
                    <span>{desk.best}</span>
                  </>
                )}
                {desk.worst && (
                  <>
                    <span>Worst trade</span>
                    <span>{desk.worst}</span>
                  </>
                )}
                <span>Deepest fall in the account</span>
                <span className="num">{pct(desk.drawdown)}</span>
              </>
            )}
          </div>
          {r.hindsight && (
            <p style={{ margin: 0 }}>
              Perfect hindsight would have turned the same savings into about{" "}
              <b>{usd(usdNow(toIntl2021(s.birthCountry, s.macroSeed, r.hindsight.evalYear, r.hindsight.oracle)))}</b> by {r.hindsight.evalYear}, mostly
              in {r.hindsight.bestAsset}. You captured <b>{captured(r.hindsight.captured)}</b> of that.
            </p>
          )}
          {s.answers.money && <p className="note" style={{ margin: 0 }}>At 30 you said money was for {MONEY_FOR[s.answers.money]}.</p>}
          <div className="facts">
            {r.facts.map((f) => (
              <span key={f}>{f}</span>
            ))}
          </div>
        </div>
      </section>

      <FamilyMoney s={s} r={r} />

      <section className="card">
        <span className="eyebrow">Net worth by age, in today's US dollars</span>
        <LifeChart series={series} title="Net worth by age: you, default-you and index-fund you" />
        <p className="note" style={{ margin: 0 }}>
          Default-you made the most common choices at every turn. Index-fund you made them too, but saved into a broad index and never
          sold in a panic.
        </p>
      </section>

      <section className="grid2">
        <div className="card share">
          <span className="eyebrow">Share this life</span>
          {told && (
            <div className="seg share-pick" role="group" aria-label="Picture to share">
              <button aria-pressed={card === "statement"} onClick={() => setCard("statement")}>
                Statement
              </button>
              <button aria-pressed={card === "stone"} onClick={() => setCard("stone")}>
                Gravestone
              </button>
            </div>
          )}
          {card === "stone" && told ? <StoneImage s={s} f={told} /> : <ShareImage s={s} r={r} />}
          <pre id="share-text">{share}</pre>
          <div className="actions">
            <button className="btn small" onClick={copy}>
              {copied ? "Copied" : "Copy text"}
            </button>
          </div>
        </div>
        <div className="card">
          <span className="eyebrow">Again</span>
          <p style={{ margin: 0 }}>Another birth, another country, another century. Or the same start, different choices.</p>
          <div className="actions">
            <button className="btn primary" onClick={onAgain}>
              Live another life
            </button>
            <button className="btn" onClick={onReplay}>
              Replay this birth
            </button>
          </div>
        </div>
      </section>
    </main>
  );
}

function ShortLife({ s, r, onAgain, onReplay }: { s: LifeState; r: Report; onAgain: () => void; onReplay: () => void }) {
  const c = country(s.birthCountry);
  const here = countryIn(s.birthCountry);
  const u5 = nearest(s.birthCountry, "u5", Math.min(r.birthYear, 2025));
  const le = nearest(s.birthCountry, s.sex === "F" ? "leF" : "leM", Math.min(r.birthYear, 2025));
  const best = nearest("JPN", "u5", Math.min(r.birthYear, 2025));
  return (
    <main className="wrap statement">
      <header>
        <span className="eyebrow">A short life</span>
        <h1>
          {r.name} <span aria-hidden="true">{flagEmoji(c.i2)}</span>
        </h1>
        <p style={{ margin: 0, color: "var(--ink-2)" }}>
          {r.birthYear}–{r.deathYear} · {countryName(s.birthCountry)} · died at {r.age}
          {r.cause ? `, ${causePhrase(r.cause)}` : ""}
        </p>
      </header>
      <section className="card" style={{ maxWidth: 720 }}>
        <p className="odds" style={{ margin: 0 }}>
          {u5 != null ? `${Math.round(u5)} of every 1,000 children born in ${here} in ${r.birthYear} died before turning five.` : "Many children here never reach adulthood."}
        </p>
        <p style={{ margin: 0, color: "var(--ink-2)" }}>
          {le != null ? `Life expectancy at birth was ${Math.round(le)} years. ` : ""}
          {best != null && u5 != null && u5 > best * 2 ? `In Japan that year, it was ${Math.round(best)} in 1,000. ` : ""}
          {r.name} never got to make a money decision. That's part of the lottery too.
        </p>
      </section>
      <div className="actions">
        <button className="btn primary" onClick={onAgain}>
          Live another life
        </button>
        <button className="btn" onClick={onReplay}>
          Replay this birth
        </button>
      </div>
    </main>
  );
}
