/** Scale battery level as a small badge (dashboard and Scales page). */
import { t } from "../i18n/index.ts";
import { escapeHtml as e } from "../ui.ts";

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
    return `<li><a class="battery-item" href="/scales#scale-${e(s.id)}"><span class="battery-scale">${e(s.label)}</span>${batteryBadge(level)}${low}</a></li>`;
  });
  return `<ul class="battery-strip" aria-label="${e(t("battery.title"))}">${items.join("")}</ul>`;
}
