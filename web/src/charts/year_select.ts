/**
 * Which years of the year overlay are drawn in colour. Pure, so it can be unit-tested.
 * At most MAX_COLOURED years; the newest year is always one of them. Colour follows the year:
 * the newest selected year takes slot 0, the next newer slot 1, and so on.
 */
export const MAX_COLOURED = 3;

/** Default: the newest MAX_COLOURED years. */
export function defaultSelection(years: number[]): number[] {
  return [...years].sort((a, b) => b - a).slice(0, MAX_COLOURED);
}

/** Keeps only known years, always includes the newest, caps the count; falls back to the default. */
export function sanitize(stored: unknown, years: number[]): number[] {
  const newest = Math.max(...years);
  if (!Array.isArray(stored)) return defaultSelection(years);
  const known = [...new Set(stored.filter((y): y is number => typeof y === "number" && years.includes(y) && y !== newest))];
  return [newest, ...known.slice(-(MAX_COLOURED - 1))];
}

/**
 * Toggles a year. Selection order is kept (oldest pick first); adding a fourth year drops the earliest
 * pick that is not the newest year. The newest year cannot be deselected.
 */
export function toggle(selection: number[], year: number, years: number[]): number[] {
  const newest = Math.max(...years);
  if (year === newest || !years.includes(year)) return selection;
  if (selection.includes(year)) return selection.filter((y) => y !== year);
  const next = [...selection, year];
  while (next.length > MAX_COLOURED) {
    const drop = next.findIndex((y) => y !== newest);
    next.splice(drop, 1);
  }
  return next;
}

/** Colour slot (0..MAX_COLOURED-1) of a year, or -1 when it is drawn grey. */
export function slotOf(selection: number[], year: number): number {
  if (!selection.includes(year)) return -1;
  return [...selection].sort((a, b) => b - a).indexOf(year);
}
