/**
 * Enlarge button for chart cards. Adds a button to every `.chart-card` that holds a chart island; it lays
 * the card over the whole viewport (CSS class `chart-card--expanded`) so the chart can use the full screen.
 * The chart resizes through the ResizeObserver set up in mount.ts / setupChart. Closes with the button,
 * Escape or the browser back button (one history entry per opening, so "back" on a phone closes it).
 */
import { t } from "../i18n/index.ts";

const EXPAND_ICON =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg>';
const COLLAPSE_ICON =
  '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7"/></svg>';

/** Islands whose layout sets its own fixed height; enlarging them gains nothing. */
const SKIP = new Set(["calendar"]);

let open: { card: HTMLElement; button: HTMLButtonElement; viaHistory: boolean } | null = null;

function label(button: HTMLButtonElement, expanded: boolean): void {
  const text = t(expanded ? "chart.collapse" : "chart.expand");
  button.innerHTML = expanded ? COLLAPSE_ICON : EXPAND_ICON;
  button.setAttribute("aria-label", text);
  button.title = text;
  button.setAttribute("aria-expanded", String(expanded));
}

function onKey(event: KeyboardEvent): void {
  if (event.key === "Escape" && open) {
    event.preventDefault();
    close();
  }
}

function onPop(): void {
  if (open?.viaHistory) {
    open.viaHistory = false;
    close();
  }
}

function expand(card: HTMLElement, button: HTMLButtonElement): void {
  if (open) close();
  card.classList.add("chart-card--expanded");
  document.documentElement.classList.add("chart-expanded");
  label(button, true);
  let viaHistory = false;
  try {
    history.pushState({ ...(history.state ?? {}), chartExpanded: true }, "");
    viaHistory = true;
  } catch {
    /* history unavailable: button and Escape still close */
  }
  open = { card, button, viaHistory };
  document.addEventListener("keydown", onKey);
  button.focus({ preventScroll: true });
  card.scrollTop = 0;
}

function close(): void {
  if (!open) return;
  const { card, button, viaHistory } = open;
  open = null;
  card.classList.remove("chart-card--expanded");
  document.documentElement.classList.remove("chart-expanded");
  document.removeEventListener("keydown", onKey);
  label(button, false);
  if (viaHistory && history.state?.chartExpanded) history.back();
  button.focus();
  card.scrollIntoView({ block: "nearest" });
}

/** Adds the enlarge button to each chart card under root (idempotent). */
export function initChartExpand(root: ParentNode = document): void {
  for (const card of root.querySelectorAll<HTMLElement>(".chart-card")) {
    const chart = card.querySelector<HTMLElement>(":scope > .chart[data-island]");
    if (!chart || SKIP.has(chart.dataset.island ?? "") || card.querySelector(":scope .chart-expand")) continue;
    let tools = card.querySelector<HTMLElement>(":scope > .chart-tools");
    if (!tools) {
      tools = document.createElement("div");
      tools.className = "chart-tools";
      chart.before(tools);
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = "btn btn-ghost btn-sm btn-icon chart-expand";
    label(button, false);
    button.addEventListener("click", () => (open?.card === card ? close() : expand(card, button)));
    tools.append(button);
  }
  window.removeEventListener("popstate", onPop);
  window.addEventListener("popstate", onPop);
}
