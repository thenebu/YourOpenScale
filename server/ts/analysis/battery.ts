/** Battery lifetime from the per-session battery log. Pure. */

const DAY = 86400;
const MONTH_DAYS = 30.44;
/** A rise of this many points between two reports means fresh batteries. */
const CHANGE_JUMP = 25;
export const MIN_SPAN_DAYS = 7;

export type BatteryPoint = { at: number; level: number };
export type BatteryLife =
  | { status: "none" }
  | { status: "collecting"; since: number; current: number; points: BatteryPoint[] }
  | { status: "stable"; since: number; current: number; points: BatteryPoint[] }
  | {
    status: "draining"; since: number; current: number; points: BatteryPoint[];
    /** Percentage points per month (positive). */
    perMonth: number;
    /** When the fitted line reaches `low` and 0 %. */
    lowAt: number; emptyAt: number;
  };

/** Points since the last battery change (a jump up), sorted by time. */
export function sinceLastChange(points: BatteryPoint[]): BatteryPoint[] {
  const sorted = [...points].sort((a, b) => a.at - b.at);
  let start = 0;
  for (let i = 1; i < sorted.length; i++) if (sorted[i].level - sorted[i - 1].level >= CHANGE_JUMP) start = i;
  return sorted.slice(start);
}

export function batteryLife(points: BatteryPoint[], low = 20): BatteryLife {
  const seg = sinceLastChange(points);
  if (!seg.length) return { status: "none" };
  const first = seg[0];
  const last = seg[seg.length - 1];
  const base = { since: first.at, current: last.level, points: seg };
  if (seg.length < 3 || (last.at - first.at) / DAY < MIN_SPAN_DAYS) return { status: "collecting", ...base };
  // Least squares: level = a + b * days.
  const xs = seg.map((p) => (p.at - first.at) / DAY);
  const ys = seg.map((p) => p.level);
  const mx = xs.reduce((s, x) => s + x, 0) / xs.length;
  const my = ys.reduce((s, y) => s + y, 0) / ys.length;
  let sxx = 0;
  let sxy = 0;
  for (let i = 0; i < xs.length; i++) {
    sxx += (xs[i] - mx) ** 2;
    sxy += (xs[i] - mx) * (ys[i] - my);
  }
  const slope = sxx ? sxy / sxx : 0; // % per day
  // Less than ~0.3 points a month cannot be told apart from rounding in the reports.
  if (slope > -0.01) return { status: "stable", ...base };
  const a = my - slope * mx;
  const atLevel = (level: number) => Math.round(first.at + ((level - a) / slope) * DAY);
  return {
    status: "draining", ...base,
    perMonth: -slope * MONTH_DAYS,
    lowAt: Math.max(last.at, atLevel(low)),
    emptyAt: Math.max(last.at, atLevel(0)),
  };
}
