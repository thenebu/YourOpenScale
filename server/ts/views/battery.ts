/** Scale battery level as a small badge (dashboard and Scales page). */
import { decimal, t } from "../i18n/index.ts";
import { escapeHtml as e } from "../ui.ts";
import { formatDate } from "../analysis/format.ts";
import { batteryLife, MIN_SPAN_DAYS, type BatteryPoint } from "../analysis/battery.ts";

/** At or below this the badge turns red and asks for new batteries. */
export const LOW_BATTERY = 20;
const MID_BATTERY = 50;

export type BatteryScale = { id: number; label: string; battery_level: number | null; battery_at: number | null };

export function batteryTone(level: number): "good" | "warn" | "bad" {
  return level <= LOW_BATTERY ? "bad" : level <= MID_BATTERY ? "warn" : "good";
}

/** Battery outline with a fill proportional to the level. */
function batteryIcon(level: number): string {
  const w = Math.max(1, Math.round((level / 100) * 14));
  return `<svg class="battery-icon" viewBox="0 0 22 12" width="22" height="12" aria-hidden="true"><rect x="0.75" y="0.75" width="18" height="10.5" rx="2" fill="none" stroke="currentColor" stroke-width="1.5"/><rect x="19.5" y="3.5" width="2" height="5" rx="1" fill="currentColor"/><rect x="2.75" y="2.75" width="${w}" height="6.5" rx="1" fill="currentColor"/></svg>`;
}

export function batteryBadge(level: number, title = ""): string {
  const tone = batteryTone(level);
  const label = t("battery.level", { level });
  return `<span class="badge badge-${tone} battery-badge"${title ? ` title="${e(title)}"` : ""}>${batteryIcon(level)}<span>${e(label)}</span></span>`;
}

/** Dashboard strip: one badge per scale that has reported; empty when none has. */
export function batteryStrip(scales: BatteryScale[]): string {
  const known = scales.filter((s) => s.battery_level !== null);
  if (!known.length) return "";
  const items = known.map((s) => {
    const level = Number(s.battery_level);
    const low = level <= LOW_BATTERY ? ` <span class="battery-low">${e(t("battery.replace"))}</span>` : "";
    return `<li class="battery-item"><span class="battery-scale">${e(s.label)}</span>${batteryBadge(level)}${low}</li>`;
  });
  return `<ul class="battery-strip" aria-label="${e(t("battery.title"))}">${items.join("")}</ul>`;
}

/** Readings table cell: the level reported in the session that uploaded the reading. */
export function batteryCell(level: unknown): string {
  if (level === null || level === undefined || level === "") return `<td class="num battery-cell"><span class="muted">–</span></td>`;
  const n = Number(level);
  return `<td class="num battery-cell battery-${batteryTone(n)}">${e(t("battery.level", { level: n }))}</td>`;
}

/** Level over time with the low threshold; x spans the given points. */
function batteryChart(points: BatteryPoint[]): string {
  if (points.length < 2) return "";
  const W = 320, H = 64, P = 2;
  const t0 = points[0].at, t1 = points[points.length - 1].at;
  const x = (at: number) => P + ((at - t0) / Math.max(1, t1 - t0)) * (W - 2 * P);
  const y = (level: number) => P + (1 - level / 100) * (H - 2 * P);
  const line = points.map((p) => `${x(p.at).toFixed(1)},${y(p.level).toFixed(1)}`).join(" ");
  return `<svg class="battery-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="${e(t("battery.chart"))}"><line x1="0" x2="${W}" y1="${y(LOW_BATTERY)}" y2="${y(LOW_BATTERY)}" class="battery-chart-low"/><polyline points="${line}" fill="none" class="battery-chart-line"/></svg>`;
}

/** Scales page: history chart and the lifetime estimate since the last battery change. */
export function batteryLifeBlock(log: BatteryPoint[], zone: string | null): string {
  const life = batteryLife(log, LOW_BATTERY);
  if (life.status === "none") return "";
  const date = (at: number) => formatDate(at, zone ?? "UTC", "medium");
  const text =
    life.status === "collecting"
      ? t("battery.collecting", { since: date(life.since), days: MIN_SPAN_DAYS })
      : life.status === "stable"
        ? t("battery.stable", { since: date(life.since) })
        : t("battery.draining", { rate: decimal(life.perMonth, 1), low: date(life.lowAt), empty: date(life.emptyAt), since: date(life.since) });
  const sorted = [...log].sort((a, b) => a.at - b.at);
  return `<div class="battery-life">${batteryChart(sorted)}<p class="hint">${e(text)}</p></div>`;
}
