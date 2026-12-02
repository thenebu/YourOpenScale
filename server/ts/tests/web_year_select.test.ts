import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultSelection, sanitize, slotOf, toggle } from "../../../web/src/charts/year_select.ts";

const YEARS = [2021, 2022, 2023, 2024, 2025, 2026];

test("year selection defaults to the newest three years", () => {
  assert.deepEqual(defaultSelection(YEARS), [2026, 2025, 2024]);
  assert.deepEqual(defaultSelection([2025, 2026]), [2026, 2025]);
});

test("toggling adds, removes and drops the earliest pick past three; the newest year stays", () => {
  let s = defaultSelection(YEARS);
  s = toggle(s, 2026, YEARS);
  assert.deepEqual(s, [2026, 2025, 2024]);
  s = toggle(s, 2024, YEARS);
  assert.deepEqual(s, [2026, 2025]);
  s = toggle(s, 2021, YEARS);
  assert.deepEqual(s, [2026, 2025, 2021]);
  s = toggle(s, 2022, YEARS);
  assert.deepEqual(s, [2026, 2021, 2022]);
  assert.deepEqual(toggle(s, 1999, YEARS), s);
});

test("colour slot follows the year, newest first", () => {
  const s = [2026, 2021, 2023];
  assert.equal(slotOf(s, 2026), 0);
  assert.equal(slotOf(s, 2023), 1);
  assert.equal(slotOf(s, 2021), 2);
  assert.equal(slotOf(s, 2025), -1);
});

test("stored selections are cleaned up", () => {
  assert.deepEqual(sanitize(null, YEARS), [2026, 2025, 2024]);
  assert.deepEqual(sanitize([2026, 2019, "x", 2022, 2022], YEARS), [2026, 2022]);
  assert.deepEqual(sanitize([2021, 2022, 2023, 2024], YEARS), [2026, 2023, 2024]);
  assert.deepEqual(sanitize([], YEARS), [2026]);
});
