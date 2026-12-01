import test from "node:test";
import assert from "node:assert/strict";
import { batteryLife, sinceLastChange } from "../analysis/battery.ts";

const DAY = 86400;
const t0 = 1_790_000_000;

test("no points, too few points, too short a span", () => {
  assert.deepEqual(batteryLife([]), { status: "none" });
  assert.equal(batteryLife([{ at: t0, level: 100 }]).status, "collecting");
  assert.equal(batteryLife([0, 1, 2].map((d) => ({ at: t0 + d * DAY, level: 100 - d }))).status, "collecting");
});

test("steady drain: rate per month and the dates for 20 % and 0 %", () => {
  // 1 point every 3 days, 90 days: 100 -> 70 = 10 points per 30 days.
  const pts = Array.from({ length: 31 }, (_, i) => ({ at: t0 + i * 3 * DAY, level: 100 - i }));
  const life = batteryLife(pts);
  assert.equal(life.status, "draining");
  if (life.status !== "draining") return;
  assert.ok(Math.abs(life.perMonth - 10.15) < 0.05, String(life.perMonth));
  assert.equal(life.current, 70);
  assert.ok(Math.abs((life.lowAt - t0) / DAY - 240) < 0.5);
  assert.ok(Math.abs((life.emptyAt - t0) / DAY - 300) < 0.5);
});

test("a jump up starts a new battery: only points after it count", () => {
  const old = [0, 10, 20].map((d) => ({ at: t0 + d * DAY, level: 30 - d }));
  const fresh = [21, 30, 40, 50].map((d) => ({ at: t0 + d * DAY, level: 100 }));
  assert.equal(sinceLastChange([...fresh, ...old]).length, 4);
  const life = batteryLife([...old, ...fresh]);
  assert.equal(life.status, "stable");
  assert.equal("since" in life ? life.since : null, t0 + 21 * DAY);
});
