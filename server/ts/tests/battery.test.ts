import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSqlite } from "../sqlite.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { batteryLevel } from "../scale_api.ts";
import { batteryStrip, LOW_BATTERY } from "../views/battery.ts";
import { dashboardView } from "../views/dashboard.ts";
import { scalesWorkspace } from "../integrated_ui.ts";

test("battery level accepts exactly one whole percentage", () => {
  const level = (query: string) => batteryLevel(new URLSearchParams(query));
  assert.equal(level("batterylvl=63"), 63);
  assert.equal(level("batterylvl=0"), 0);
  assert.equal(level("batterylvl=100"), 100);
  assert.equal(level("batterylvl=007"), 7);
  for (const bad of ["", "batterylvl=", "batterylvl=101", "batterylvl=-1", "batterylvl=6.5", "batterylvl=1e2", "batterylvl=%2063", "batterylvl=1000", "batterylvl=50&batterylvl=50"])
    assert.equal(level(bad), null, bad);
});

// Synthetic identity; the WS-30 session is the smallest complete Wi-Fi session.
const MAC = "00:11:22:33:44:66";
const SECRET = "0123456789abcdef";

test("a Wi-Fi session stores the reported battery level and keeps it when absent or invalid", async () => {
  const directory = mkdtempSync(join(tmpdir(), "yow-battery-"));
  const store = new LocalSqlite(join(directory, "test.sqlite3"));
  try {
    const db = store.asD1();
    const env: AppEnv = { DB: db, ALLOW_HTTP_SCALE: true };
    await db.prepare("INSERT INTO scales(id,label,model,mac,secret) VALUES(1,'Bathroom','WBS03','001122334466',?)").bind(SECRET).run();
    const post = (path: string, fields: Record<string, string>) =>
      handleApp(new Request(`http://scales.test${path}`, { method: "POST", body: new URLSearchParams(fields) }), env);
    const session = async (extra: Record<string, string>) => {
      const once = ((await (await post("/once", { action: "get" })).json()) as { body: { once: string } }).body.once;
      const response = await post("/session", {
        action: "new", auth: MAC, hash: createHash("md5").update(`${MAC}:${SECRET}:${once}`).digest("hex"), currentfw: "101", ...extra,
      });
      assert.equal(response.status, 200, await response.clone().text());
    };
    const stored = async () =>
      (await db.prepare("SELECT battery_level,battery_at FROM scales WHERE id=1").first<{ battery_level: number | null; battery_at: number | null }>())!;
    assert.deepEqual({ ...(await stored()) }, { battery_level: null, battery_at: null });
    await session({ batterylvl: "63" });
    assert.equal((await stored()).battery_level, 63);
    assert.ok((await stored()).battery_at! > 1_700_000_000);
    await session({ batterylvl: "12" });
    assert.equal((await stored()).battery_level, 12);
    await session({});
    assert.equal((await stored()).battery_level, 12);
    await session({ batterylvl: "250" });
    assert.equal((await stored()).battery_level, 12);
  } finally {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

const at = 1793000000;
const scale = (o: Record<string, unknown>) => ({
  id: 1, label: "Bathroom", model: "WBS05", mac: "001122334466", secret: SECRET, settings_ready: 1,
  battery_level: null, battery_at: null, last_session_at: at, ...o,
});

test("dashboard strip: one badge per reporting scale, red with a hint at the low threshold", () => {
  assert.equal(batteryStrip([scale({}) as never]), "");
  const html = batteryStrip([
    scale({ id: 1, label: "Bathroom", battery_level: 82, battery_at: at }),
    scale({ id: 2, label: "Guest <Bath>", battery_level: LOW_BATTERY, battery_at: at }),
    scale({ id: 3, label: "Unknown" }),
    scale({ id: 4, label: "Mid", battery_level: 40, battery_at: at }),
  ] as never);
  assert.equal(html.match(/battery-badge/g)?.length, 3);
  assert.match(html, /Bathroom<\/span><span class="badge badge-good battery-badge">/);
  assert.match(html, /Guest &lt;Bath&gt;<\/span><span class="badge badge-bad battery-badge">[^]*?20 %[^]*?Replace batteries/);
  assert.match(html, /Mid<\/span><span class="badge badge-warn battery-badge">/);
  assert.equal(html.match(/Replace batteries/g)?.length, 1);
  assert.doesNotMatch(html, /Unknown/);
  assert.match(html, /href="\/scales#scale-2"/);
  const ctx = { now: at, lastWeighIn: null, zone: null };
  assert.match(dashboardView([], { ...ctx, scales: [scale({ battery_level: 82, battery_at: at })] as never }), /battery-strip/);
  assert.doesNotMatch(dashboardView([], ctx), /battery-strip/);
});

test("scale card always has a battery row", () => {
  assert.match(scalesWorkspace([scale({})], "csrf"), /<th>Battery<\/th><td><span class="muted">Not yet reported<\/span>/);
  const ok = scalesWorkspace([scale({ battery_level: 82, battery_at: at })], "csrf");
  assert.match(ok, /<tr class="battery-row"><th>Battery<\/th><td><span class="badge badge-good battery-badge">[^]*?82 %[^]*?reported /);
  assert.doesNotMatch(ok, /Replace batteries/);
  assert.match(scalesWorkspace([scale({ battery_level: 12, battery_at: at })], "csrf"), /badge-bad battery-badge[^]*?Replace batteries/);
});
