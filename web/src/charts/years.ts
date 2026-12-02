/**
 * Year overlay (03 §5): one smoothed trend line per year over a Jan-Dec axis. Up to three years are drawn in
 * the series colours (violet, orange, green; the newest year is always one of them), the rest thin and grey.
 * The legend becomes a row of toggle buttons; the choice is remembered per page.
 */
import { extent } from "./extent.ts";
import { formatMetric, toDisplay } from "@analysis/format.ts";
import { specFor } from "@analysis/spec.ts";
import type { Unit, YearSeries } from "@analysis/types.ts";
import { niceAxis, payloadOf, scaleAlpha, setupChart, valueY } from "./bars.ts";
import type { Opt, Tip } from "./bars.ts";
import type { ECharts } from "./echarts.ts";
import type { Mounted } from "./mount.ts";
import { sanitize, slotOf, toggle } from "./year_select.ts";
import { monthNames, t as i18n } from "../i18n/index.ts";

const MONTH_START = [1, 32, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335];
const doyLabel = (doy: number) => {
  let m = 0;
  while (m < 11 && doy >= MONTH_START[m + 1]) m++;
  return `${doy - MONTH_START[m] + 1} ${monthNames()[m]}`;
};
const SLOT_VARS = ["var(--chart-series-1)", "var(--chart-series-2)", "var(--chart-series-3)"];

type YearPoint = YearSeries["points"][number];
export type YearsCtx = { unit: Unit; type?: number; label?: string };

const storageKey = () => `yow:years:${location.pathname}`;
function loadSelection(years: number[]): number[] {
  let stored: unknown = null;
  try {
    stored = JSON.parse(localStorage.getItem(storageKey()) ?? "null");
  } catch {
    /* private mode or bad JSON: default */
  }
  return sanitize(stored, years);
}
function saveSelection(selection: number[]): void {
  try {
    localStorage.setItem(storageKey(), JSON.stringify(selection));
  } catch {
    /* storage unavailable: selection lasts for this page view */
  }
}

/** Line value of a point: the trend when the payload carries one, else the daily value. */
const lineValue = (p: YearPoint): number | null => (p.tr === undefined ? p.v : p.tr);

export function mountYearOverlay(el: HTMLElement, years: YearSeries[], ctx: YearsCtx): Mounted & { chart: ECharts } {
  const type = ctx.type ?? 1;
  const isMass = specFor(type)?.unit === "kg";
  const disp = (v: number) => (isMass ? toDisplay(v, ctx.unit) : v);
  const fmt = (v: number) => formatMetric(v, type, ctx.unit, isMass ? { decimals: 1 } : {});
  const list = [...years].sort((a, b) => a.year - b.year).map((y) => ({ ...y, points: [...y.points].sort((a, b) => a.doy - b.doy) }));
  const allYears = list.map((y) => y.year);
  const current = list[list.length - 1];
  const hasTrend = list.some((y) => y.points.some((p) => p.tr !== undefined));
  let selection = loadSelection(allYears);

  // One keyboard stop per day of year that the current year has a value for.
  const stops = current.points.map((p) => p.doy);
  const nearestStop = (doy: number) => {
    let best = 0;
    for (let i = 1; i < stops.length; i++) if (Math.abs(stops[i] - doy) < Math.abs(stops[best] - doy)) best = i;
    return best;
  };
  const pointNear = (y: YearSeries, doy: number): YearPoint | null => {
    let best: YearPoint | null = null;
    for (const p of y.points) if (!best || Math.abs(p.doy - doy) < Math.abs(best.doy - doy)) best = p;
    return best && Math.abs(best.doy - doy) <= 4 ? best : null;
  };
  /** Selected years newest first, then the grey ones newest first. */
  const ordered = () => [...list].sort((a, b) => {
    const sa = slotOf(selection, a.year);
    const sb = slotOf(selection, b.year);
    if ((sa < 0) !== (sb < 0)) return sa < 0 ? 1 : -1;
    return b.year - a.year;
  });
  const tip = (i: number): Tip => {
    const doy = stops[i];
    return {
      title: doyLabel(doy),
      rows: ordered().map((y) => {
        const p = pointNear(y, doy);
        const slot = slotOf(selection, y.year);
        const line = p ? lineValue(p) : null;
        const value = !p ? i18n("chart.noReading")
          : hasTrend && line !== null ? i18n("chart.trendDay", { trend: fmt(line), day: fmt(p.v) })
          : fmt(p.v);
        return { swatch: "line" as const, color: slot >= 0 ? SLOT_VARS[slot] : "var(--chart-compare)", label: String(y.year), value };
      }),
      notes: [],
    };
  };

  const mounted = setupChart(el, {
    label: ctx.label ?? i18n("chart.yearsLabel"),
    responsive: true,
    count: () => stops.length,
    tip,
    indexOf: (p) => nearestStop(Number((Array.isArray(p) ? p[0] : p)?.axisValue)),
    show: (chart, i) => {
      const px = chart.convertToPixel({ xAxisIndex: 0 }, stops[i]) as number;
      chart.dispatchAction({ type: "showTip", x: px, y: 30 });
    },
    build: (theme) => {
      // Axis over every year's line (selected or not), so toggling never rescales.
      const all = list.flatMap((y) => y.points.map(lineValue).filter((v): v is number => v !== null).map(disp));
      const [lo, hi] = extent(all);
      const pad = Math.max((hi - lo) * 0.08, 0.1);
      const ax = niceAxis(lo - pad, hi + pad, 4);
      const right = el.clientWidth < 560 ? 40 : 48;
      return {
        grid: { left: 44, right, top: 12, bottom: 26 },
        xAxis: {
          type: "value", min: 1, max: 366, axisLine: { show: false }, axisTick: { show: false }, splitLine: { show: false },
          axisLabel: {
            customValues: MONTH_START, hideOverlap: true, fontSize: 12, color: theme.axis, margin: 10,
            formatter: (v: number) => monthNames()[MONTH_START.indexOf(v)] ?? "",
          },
          axisPointer: { type: "line", snap: false, label: { show: false }, lineStyle: { color: theme.crosshair, width: 1 } },
        },
        yAxis: valueY(theme, ax.min, ax.max, ax.step, ax.decimals, { scale: true }),
        labelLayout: { moveOverlap: "shiftY" },
        series: list.map((y) => {
          const slot = slotOf(selection, y.year);
          const on = slot >= 0;
          const color = on ? theme.series[slot] : scaleAlpha(theme.compare, 0.7);
          // A new trend segment (long gap) breaks the line instead of bridging it.
          const data: ([number, number] | [number, null])[] = [];
          let seg = y.points[0]?.seg ?? 0;
          for (const p of y.points) {
            const v = lineValue(p);
            if ((p.seg ?? 0) !== seg || v === null) data.push([p.doy, null]);
            seg = p.seg ?? 0;
            if (v !== null) data.push([p.doy, Number(disp(v).toFixed(3))]);
          }
          return {
            name: String(y.year), type: "line", symbol: "none", animation: false, silent: false, connectNulls: false,
            z: on ? 10 - slot : 1,
            lineStyle: { color, width: on ? (slot === 0 ? 2.5 : 2) : 1 }, itemStyle: { color },
            data,
            endLabel: {
              show: true, distance: 6, fontSize: 12,
              color: on ? theme.text : theme.textSubtle, fontWeight: slot === 0 ? 600 : 400, formatter: String(y.year),
            },
            labelLayout: { moveOverlap: "shiftY" },
          } satisfies Opt;
        }),
      };
    },
  });

  // Legend: one toggle button per year, replacing the server's static legend.
  const legend = el.parentElement?.querySelector<HTMLElement>(":scope > .chart-legend") ?? null;
  const buttons = new Map<number, HTMLButtonElement>();
  const paint = () => {
    for (const [year, b] of buttons) {
      const slot = slotOf(selection, year);
      b.setAttribute("aria-pressed", String(slot >= 0));
      b.style.setProperty("--swatch", slot >= 0 ? SLOT_VARS[slot] : "var(--chart-compare)");
      if (year === current.year) b.setAttribute("aria-disabled", "true");
    }
  };
  if (legend) {
    legend.classList.add("chart-legend--years");
    legend.setAttribute("aria-label", i18n("chart.yearsLegend"));
    legend.replaceChildren(
      ...[...allYears].reverse().map((year) => {
        const li = document.createElement("li");
        const b = document.createElement("button");
        b.type = "button";
        b.className = "year-toggle";
        b.dataset.year = String(year);
        b.innerHTML = `<span class="swatch swatch--line" aria-hidden="true"></span>${year}`;
        if (year === current.year) b.title = i18n("chart.yearAlwaysOn");
        b.addEventListener("click", () => {
          selection = toggle(selection, year, allYears);
          saveSelection(selection);
          paint();
          mounted.refresh();
        });
        buttons.set(year, b);
        li.append(b);
        return li;
      }),
    );
    paint();
  }
  return mounted;
}

type WirePoint = [number, number] | [number, number, number | null, number];
type YearWire = YearSeries | { year: number; points: WirePoint[] } | [number, WirePoint[]];

/**
 * <div data-island="years" data-payload="id" [data-type="1"]> reads payload.patterns.years:
 * [{year, points:[[doy, v, trend, segment], …]}] (trend/segment optional; native units; null when < 2 years).
 */
export function mountYearsIsland(el: HTMLElement): Mounted {
  const payload = payloadOf(el);
  const raw = (payload as unknown as { patterns?: { years?: YearWire[] | null } }).patterns?.years;
  if (!raw || raw.length < 2) throw new Error("payload has no patterns.years");
  const pt = (p: WirePoint | YearPoint): YearPoint =>
    Array.isArray(p) ? (p.length >= 4 ? { doy: p[0], v: p[1], tr: p[2] ?? null, seg: p[3] } : { doy: p[0], v: p[1] }) : p;
  const years: YearSeries[] = raw.map((y) =>
    Array.isArray(y) ? { year: y[0], points: y[1].map(pt) } : { year: y.year, points: (y.points as (WirePoint | YearPoint)[]).map(pt) },
  );
  return mountYearOverlay(el, years, { unit: payload.unit, type: Number(el.dataset.type ?? 1) });
}
