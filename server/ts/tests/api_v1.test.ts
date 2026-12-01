import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleApp, type AppEnv } from "../app.ts";
import { LocalSqlite } from "../sqlite.ts";

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "yow-apiv1-"));
  const db = new LocalSqlite(join(dir, "a.db")).asD1();
  const env: AppEnv = { DB: db };
  let cookie = "";
  const send = async (path: string, init: { form?: Record<string, string>; bearer?: string } = {}) => {
    const headers: Record<string, string> = { Origin: "http://localhost" };
    if (cookie) headers.Cookie = cookie;
    if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
    let body: string | undefined;
    if (init.form) {
      body = new URLSearchParams(init.form).toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    const r = await handleApp(new Request(`http://localhost${path}`, { method: init.form ? "POST" : "GET", headers, body }), env);
    if (r.headers.has("Set-Cookie")) cookie = r.headers.get("Set-Cookie")!.split(";")[0];
    return r;
  };
  let csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await (await send("/setup")).text())![1];
  await send("/setup", { form: { password: "test-password", confirm: "test-password", _csrf: csrf } });
  csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(await (await send("/")).text())![1];
  await db.prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(5,'Alex','ALX',180,40,0,80,1700000000,1)").run();
  await db.prepare("INSERT INTO scales(id,label,model,mac,secret,time_zone) VALUES(1,'Bath','WBS03','020000000003','0123456789abcdef','Europe/Berlin')").run();
  // Three weight groups plus one heart-rate-only group at the same time as the newest weight.
  const t0 = 1_760_000_000;
  const insert = (id: number, t: number, weight: number | null, measures: object[]) =>
    db
      .prepare(
        "INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,time_quality,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at) VALUES(?,1,5,'assigned','[]',0,?,'trusted',?,?,?,?,?,?)",
      )
      .bind(id, t, weight, weight === null ? null : -3, JSON.stringify(measures), `h${id}`, t, t)
      .run();
  await insert(1, t0, 80000, [{ type: 1, value: 80000, unit: -3 }]);
  await insert(2, t0 + 86400, 79500, [{ type: 1, value: 79500, unit: -3 }]);
  await insert(3, t0 + 2 * 86400, 79000, [{ type: 1, value: 79000, unit: -3 }]);
  await insert(4, t0 + 2 * 86400, null, [{ type: 11, value: 62, unit: 0 }]);
  const mint = async (name = "mac") => {
    const r = await send("/api/ui/tokens", { form: { name, _csrf: csrf } });
    return { status: r.status, body: (await r.json()) as any };
  };
  return { send, mint, csrf: () => csrf, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("tokens: required, shown once, revocable", async () => {
  const h = await harness();
  try {
    assert.equal((await h.send("/api/v1/profiles")).status, 401);
    assert.equal((await h.send("/api/v1/profiles", { bearer: "yos_nope" })).status, 401);
    const { status, body } = await h.mint();
    assert.equal(status, 201);
    assert.match(body.token, /^yos_[0-9a-f]{48}$/);
    const ok = await h.send("/api/v1/profiles", { bearer: body.token });
    assert.equal(ok.status, 200);
    assert.deepEqual(((await ok.json()) as any).profiles.map((p: any) => p.short_name), ["ALX"]);
    const list = (await (await h.send("/api/ui/tokens")).json()) as any;
    assert.equal(list.tokens.length, 1);
    assert.equal(JSON.stringify(list).includes(body.token), false);
    assert.notEqual(list.tokens[0].last_used_at, null);
    const revoked = await h.send(`/api/ui/tokens/${body.id}/revoke`, { form: { _csrf: h.csrf() } });
    assert.equal(revoked.status, 200);
    assert.equal((await h.send("/api/v1/profiles", { bearer: body.token })).status, 401);
  } finally {
    h.cleanup();
  }
});

test("measurements: paging without gaps, metric filter, latest, unknown profile", async () => {
  const h = await harness();
  try {
    const { body } = await h.mint();
    const get = async (path: string) => (await h.send(path, { bearer: body.token }));
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const r = await get(`/api/v1/profiles/ALX/measurements?limit=1${cursor ? `&cursor=${cursor}` : ""}`);
      assert.equal(r.status, 200);
      const page = (await r.json()) as any;
      seen.push(...page.measurements.map((m: any) => m.id));
      cursor = page.next_cursor;
    } while (cursor);
    assert.deepEqual(seen, [4, 3, 2, 1]);

    const hr = (await (await get("/api/v1/profiles/5/measurements?metric=heart_rate_bpm")).json()) as any;
    assert.deepEqual(hr.measurements.map((m: any) => m.metrics), [{ heart_rate_bpm: 62 }]);
    const weights = (await (await get("/api/v1/profiles/5/measurements?metric=weight_kg")).json()) as any;
    assert.equal(weights.measurements.length, 3);
    assert.equal(weights.measurements[0].metrics.weight_kg, 79);

    const day = (t: number) => new Date(t * 1000).toISOString().slice(0, 10);
    const since = (await (await get(`/api/v1/profiles/5/measurements?since=${day(1_760_000_000 + 86400)}`)).json()) as any;
    assert.deepEqual(since.measurements.map((m: any) => m.id), [4, 3, 2]);
    const until = (await (await get(`/api/v1/profiles/5/measurements?until=${day(1_760_000_000)}`)).json()) as any;
    assert.deepEqual(until.measurements.map((m: any) => m.id), [1]);

    const latest = (await (await get("/api/v1/profiles/ALX/measurements/latest")).json()) as any;
    assert.equal(latest.latest.weight_kg.value, 79);
    assert.equal(latest.latest.heart_rate_bpm.value, 62);
    assert.equal(latest.latest.heart_rate_bpm.measurement_id, 4);
    const metrics = (await (await get("/api/v1/profiles/ALX/metrics")).json()) as any;
    assert.deepEqual(metrics.metrics.map((m: any) => m.key), ["weight_kg", "heart_rate_bpm"]);

    assert.equal((await get("/api/v1/profiles/ZZZ/measurements")).status, 404);
    assert.equal((await get("/api/v1/profiles/ALX/measurements?limit=0")).status, 400);
    assert.equal((await get("/api/v1/profiles/ALX/measurements?metric=nope")).status, 400);
    assert.equal((await get("/api/v1/profiles/ALX/measurements?since=2026-13-01")).status, 400);
    assert.equal((await get("/api/v1/nothing")).status, 404);
  } finally {
    h.cleanup();
  }
});

test("settings page: create a token from the form, shown once, then revoke", async () => {
  const h = await harness();
  try {
    const created = await h.send("/settings/tokens", { form: { name: "Mac Reader", _csrf: h.csrf() } });
    assert.equal(created.status, 200);
    const token = /yos_[0-9a-f]{48}/.exec(await created.text())?.[0];
    assert.ok(token);
    assert.equal((await h.send("/api/v1/profiles", { bearer: token })).status, 200);
    const settings = await (await h.send("/settings")).text();
    assert.match(settings, /Mac Reader/);
    assert.equal(settings.includes(token), false);
    const id = /\/settings\/tokens\/(\d+)\/revoke/.exec(settings)![1];
    const revoked = await h.send(`/settings/tokens/${id}/revoke`, { form: { _csrf: h.csrf() } });
    assert.equal(revoked.status, 303);
    assert.equal((await h.send("/api/v1/profiles", { bearer: token })).status, 401);
    assert.equal((await h.send("/settings/tokens", { form: { name: "x", _csrf: "bad" } })).status, 403);
  } finally {
    h.cleanup();
  }
});

test("docs: openapi.json and /api/v1/docs are public and match the routes", async () => {
  const h = await harness();
  try {
    const spec = (await (await h.send("/api/v1/openapi.json")).json()) as any;
    assert.equal(spec.openapi, "3.1.0");
    assert.deepEqual(Object.keys(spec.paths).sort(), [
      "/api/v1/profiles",
      "/api/v1/profiles/{profile}/measurements",
      "/api/v1/profiles/{profile}/measurements/latest",
      "/api/v1/profiles/{profile}/metrics",
    ]);
    const docs = await h.send("/api/v1/docs");
    assert.equal(docs.status, 200);
    assert.match(docs.headers.get("Content-Type")!, /text\/html/);
    const page = await docs.text();
    assert.match(page, /\/api\/v1\/profiles\/\{profile\}\/measurements\/latest/);
    assert.doesNotMatch(page, /<script/i);
    // Examples in the spec must satisfy the live response shape: same keys as a real measurement.
    const { body } = await h.mint();
    const live = (await (await h.send("/api/v1/profiles/5/measurements?limit=1", { bearer: body.token })).json()) as any;
    const example = spec.paths["/api/v1/profiles/{profile}/measurements"].get.responses["200"].content["application/json"].example;
    assert.deepEqual(Object.keys(live.measurements[0]).sort(), Object.keys(example.measurements[0]).sort());
    assert.deepEqual(Object.keys(live.profile).sort(), Object.keys(example.profile).sort());
  } finally {
    h.cleanup();
  }
});
