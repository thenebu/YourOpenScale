/** Personal records over the whole history (WP-06). Pure. */
import { t as tr } from "../i18n/index.ts";
import { formatDate } from "./format.ts";
import { mean } from "./stats.ts";
import { dayNoonUtc } from "./time.ts";
import { trendAt } from "./trend.ts";
import type { DayPoint, RecordItem, Streaks, TrendPoint } from "./types.ts";

const DAY = 86400;
const when = (t: number) => formatDate(t, "UTC", "medium");

/** Values are kg (or kg change); all history, independent of the chart range.
 * `extremeDays` (default `daily`) feeds lowest/highest; pass an unfiltered series so the morning-only view cannot hide a record. */
export function records(
  daily: DayPoint[],
  trend: TrendPoint[],
  streak: Streaks,
  now: number,
  extremeDays?: DayPoint[],
): RecordItem[] {
  const none = (id: RecordItem["id"], label: string, detail = tr("an.rec.notEnough")): RecordItem =>
    ({ id, label, value: null, t: null, detail });
  const out: RecordItem[] = [];

  // Extremes use every reading of a day (min/max), not just the day's first one:
  // a lighter afternoon weigh-in is still the lowest weight ever measured.
  const extremes = extremeDays ?? daily;
  type Pick = { v: number; t: number };
  let lo: Pick | null = null;
  let hi: Pick | null = null;
  let lo12: Pick | null = null;
  let hi12: Pick | null = null;
  for (const d of extremes) {
    const t = dayNoonUtc(d.day);
    if (!lo || d.min < lo.v) lo = { v: d.min, t };
    if (!hi || d.max > hi.v) hi = { v: d.max, t };
    if (d.t >= now - 365 * DAY && d.t <= now) {
      if (!lo12 || d.min < lo12.v) lo12 = { v: d.min, t };
      if (!hi12 || d.max > hi12.v) hi12 = { v: d.max, t };
    }
  }
  const pick = (id: RecordItem["id"], p: Pick | null): RecordItem => {
    const label = tr(`an.rec.${id}` as "an.rec.lowest");
    return p ? { id, label, value: p.v, t: p.t, detail: when(p.t) } : none(id, label);
  };
  out.push(pick("lowest", lo), pick("highest", hi), pick("low12m", lo12), pick("high12m", hi12));

  let drop: { v: number; t: number } | null = null;
  let gain: { v: number; t: number } | null = null;
  for (const p of trend) {
    const before = trendAt(trend, p.t - 7 * DAY, 0);
    if (before === null) continue;
    const change = before - p.v;
    if (change > 0 && (!drop || change > drop.v)) drop = { v: change, t: p.t };
    if (-change > 0 && (!gain || -change > gain.v)) gain = { v: -change, t: p.t };
  }
  out.push(drop
    ? { id: "drop7", label: tr("an.rec.drop7"), value: drop.v, t: drop.t, detail: tr("an.rec.ending", { date: when(drop.t) }) }
    : none("drop7", tr("an.rec.drop7"), tr("an.rec.noDrop")));
  out.push(gain
    ? { id: "gain7", label: tr("an.rec.gain7"), value: gain.v, t: gain.t, detail: tr("an.rec.ending", { date: when(gain.t) }) }
    : none("gain7", tr("an.rec.gain7"), tr("an.rec.noGain")));

  const months = new Map<string, number[]>();
  for (const d of daily) {
    const key = d.day.slice(0, 7);
    const list = months.get(key);
    if (list) list.push(d.v);
    else months.set(key, [d.v]);
  }
  const nextMonth = (key: string) => {
    const [y, m] = key.split("-").map(Number);
    return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
  };
  let best: { delta: number; key: string; prev: string } | null = null;
  for (const [key, vals] of months) {
    const prev = months.get(nextMonth(key));
    if (vals.length < 5 || !prev || prev.length < 5) continue;
    const delta = mean(prev) - mean(vals);
    if (delta < 0 && (!best || delta < best.delta)) best = { delta, key: nextMonth(key), prev: key };
  }
  if (best) {
    const t = dayNoonUtc(`${best.key}-15`);
    out.push({
      id: "bestMonth", label: tr("an.rec.bestMonth"), value: best.delta, t,
      detail: tr("an.rec.bestMonthDetail", { month: formatDate(t, "UTC", "month"), prev: formatDate(dayNoonUtc(`${best.prev}-15`), "UTC", "month") }),
    });
  } else out.push(none("bestMonth", tr("an.rec.bestMonth"), tr("an.rec.needsMonths")));

  out.push(streak.longest
    ? {
      id: "longestStreak", label: tr("an.rec.longestStreak"), value: streak.longest.days,
      t: dayNoonUtc(streak.longest.to), detail: tr("an.rangeTo", { from: when(dayNoonUtc(streak.longest.from)), to: when(dayNoonUtc(streak.longest.to)) }),
    }
    : none("longestStreak", tr("an.rec.longestStreak")));

  if (trend.length >= 2) {
    const last = trend[trend.length - 1];
    out.push({
      id: "sinceStart", label: tr("an.rec.sinceStart"), value: last.v - trend[0].v, t: last.t,
      detail: tr("an.rec.since", { date: when(trend[0].t) }),
    });
  } else out.push(none("sinceStart", tr("an.rec.sinceStart")));
  return out;
}
