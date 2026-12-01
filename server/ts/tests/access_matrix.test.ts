/**
 * Every browser and API route, called as four principals: the owner of a
 * profile, an account the profile is shared with, a stranger and an admin
 * without profiles. Status codes follow the permission table in
 * docs/plan-multiuser-oidc.md; data of other accounts must never appear in
 * any response (HTML, JSON, CSV).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handleApp, type AppEnv } from "../app.ts";
import { LocalSqlite } from "../sqlite.ts";

type Who = "alice" | "bob" | "eve" | "admin";
const ACCOUNT: Record<Who, number> = { alice: 2, bob: 3, eve: 4, admin: 5 };

// Markers: names and weights that occur nowhere else.
const ALICE = "Alice Zephyrine";
const BOB = "Bob Quixotic";
const EVE = "Eve Marmalade";
const ALICE_KG = "61.37";
const BOB_KG = "93.81";
const CLAIMABLE_KG = "47.29"; // unassigned, candidate: Alice's profile
const ORPHAN_KG = "52.63"; // unassigned, scale without any profile

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

async function harness() {
  const dir = mkdtempSync(join(tmpdir(), "yow-access-"));
  const db = new LocalSqlite(join(dir, "a.db")).asD1();
  const env: AppEnv = {
    DB: db,
    // Never contacted: sessions are created directly below.
    oidc: { issuer: "https://idp.invalid/app", clientId: "yos", clientSecret: "s", localLogin: false, providerName: "Authentik", adminGroup: "yos-admins" },
  };
  const run = (sql: string, ...args: unknown[]) => db.prepare(sql).bind(...args).run();
  const accounts = Object.entries(ACCOUNT).map(([who, id]) =>
    run(
      "INSERT INTO accounts(id,oidc_issuer,oidc_sub,display_name,is_admin,created_at) VALUES(?,?,?,?,?,1)",
      id, "https://idp.invalid/app", `sub-${who}`, `Account ${who}`, who === "admin" ? 1 : 0,
    ),
  );
  await Promise.all(accounts);
  const profile = (id: number, name: string, short: string, account: number) =>
    run(
      "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(?,?,?,175,40,0,70,1700000000,?)",
      id, name, short, account,
    );
  await profile(10, ALICE, "ALI", ACCOUNT.alice);
  await profile(20, BOB, "BOB", ACCOUNT.bob);
  await profile(30, EVE, "EVE", ACCOUNT.eve);
  await run("INSERT INTO profile_shares(user_id,grantee_account_id,created_at) VALUES(10,?,1)", ACCOUNT.bob);
  await run("INSERT INTO scales(id,label,model,mac,secret,time_zone) VALUES(1,'Shared bath','WBS03','020000000001','0123456789abcdef','Europe/Berlin')");
  await run("INSERT INTO scales(id,label,model,mac,secret,time_zone) VALUES(2,'Spare scale','WBS03','020000000002','0123456789abcdef','Europe/Berlin')");
  await run("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,10,1),(1,20,2)");
  const t0 = Math.floor(Date.now() / 1000) - 10 * 86400;
  let id = 1;
  const reading = (scale: number, user: number | null, candidates: number[], kg: string, at: number) =>
    run(
      "INSERT INTO readings(id,scale_id,user_id,attribution,candidate_ids,attribstatus,meastime,time_quality,weight_value,weight_unit,measures_json,payload_hash,first_received_at,last_received_at) VALUES(?,?,?,?,?,0,?,'trusted',?,-2,?,?,?,?)",
      id, scale, user, user ? "assigned" : "unassigned", JSON.stringify(candidates), at,
      Math.round(Number(kg) * 100), JSON.stringify([{ type: 1, value: Math.round(Number(kg) * 100), unit: -2 }]),
      `h${id++}`, at, at,
    );
  for (let day = 0; day < 4; day++) {
    await reading(1, 10, [], ALICE_KG, t0 + day * 86400);
    await reading(1, 20, [], BOB_KG, t0 + day * 86400 + 60);
  }
  await reading(1, null, [10], CLAIMABLE_KG, t0 + 5 * 86400);
  const claimableId = id - 1;
  await reading(2, null, [], ORPHAN_KG, t0 + 5 * 86400 + 60);
  const orphanId = id - 1;

  const sessions = {} as Record<Who, { cookie: string; csrf: string }>;
  for (const who of Object.keys(ACCOUNT) as Who[]) {
    const token = sha(`token-${who}`);
    const csrf = sha(`csrf-${who}`).slice(0, 48);
    await run(
      "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at,account_id,auth_method) VALUES(?,?,1,0,?,?,'oidc')",
      sha(token), csrf, t0 + 100 * 86400, ACCOUNT[who],
    );
    sessions[who] = { cookie: `yow_session=${token}`, csrf };
  }
  const send = async (
    who: Who | null,
    path: string,
    init: { form?: Record<string, string>; bearer?: string; basic?: string; json?: unknown; multipart?: FormData } = {},
  ) => {
    const headers: Record<string, string> = { Origin: "http://localhost" };
    if (who) headers.Cookie = sessions[who].cookie;
    if (init.bearer) headers.Authorization = `Bearer ${init.bearer}`;
    if (init.basic) headers.Authorization = `Basic ${btoa(`reader:${init.basic}`)}`;
    let body: string | FormData | undefined;
    let method = "GET";
    if (init.multipart) {
      method = "POST";
      if (who) init.multipart.set("_csrf", sessions[who].csrf);
      body = init.multipart;
    }
    if (init.form) {
      method = "POST";
      body = new URLSearchParams({ _csrf: who ? sessions[who].csrf : "", ...init.form }).toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    if (init.json !== undefined) {
      method = "POST";
      body = JSON.stringify(init.json);
      headers["Content-Type"] = "application/json";
      if (who) headers["X-CSRF-Token"] = sessions[who].csrf;
    }
    const response = await handleApp(new Request(`http://localhost${path}`, { method, headers, body }), env);
    return { status: response.status, text: await response.text(), location: response.headers.get("Location") };
  };
  return { db, env, send, sessions, claimableId, orphanId, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Markers a principal may never receive. */
const FORBIDDEN: Record<Who, string[]> = {
  alice: [BOB, EVE, BOB_KG, ORPHAN_KG],
  bob: [EVE, CLAIMABLE_KG, ORPHAN_KG],
  eve: [ALICE, BOB, ALICE_KG, BOB_KG, CLAIMABLE_KG, ORPHAN_KG],
  // The admin runs the devices: an orphan reading of a scale without profiles
  // is theirs to resolve. Profile names on a scale roster are visible on the
  // display anyway, so the scales page may name them (never their values).
  admin: [ALICE, BOB, EVE, ALICE_KG, BOB_KG, CLAIMABLE_KG],
};
const ROSTER_PAGES = new Set(["/scales"]);

/** [path, expected status per principal]; 200 pages are also scanned for leaks. */
const ROUTES: [string, Record<Who, number>][] = [
  ["/", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/readings", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/readings?user=unassigned", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/readings?user=10", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/readings?user=20", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/users", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/sync", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/settings", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/import/withings", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/api/ui/dashboard", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/api/ui/tokens", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/users/10/overview", { alice: 200, bob: 200, eve: 404, admin: 404 }],
  ["/users/10/overview?range=all", { alice: 200, bob: 200, eve: 404, admin: 404 }],
  ["/users/10/readings", { alice: 200, bob: 200, eve: 404, admin: 404 }],
  ["/users/10/export.csv?range=all", { alice: 200, bob: 200, eve: 404, admin: 404 }],
  ["/api/ui/users/10/analysis?range=all", { alice: 200, bob: 200, eve: 404, admin: 404 }],
  ["/users/20/overview", { alice: 404, bob: 200, eve: 404, admin: 404 }],
  ["/users/20/readings", { alice: 404, bob: 200, eve: 404, admin: 404 }],
  ["/users/20/export.csv?range=all", { alice: 404, bob: 200, eve: 404, admin: 404 }],
  ["/api/ui/users/20/analysis", { alice: 404, bob: 200, eve: 404, admin: 404 }],
  ["/users/999/overview", { alice: 404, bob: 404, eve: 404, admin: 404 }],
  ["/scales", { alice: 404, bob: 404, eve: 404, admin: 200 }],
  ["/scales/1", { alice: 404, bob: 404, eve: 404, admin: 200 }],
  ["/firmware", { alice: 404, bob: 404, eve: 404, admin: 200 }],
  ["/users?preview_scale=1", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  ["/api/devices", { alice: 403, bob: 403, eve: 403, admin: 200 }],
  ["/api/scales/1/connection-status", { alice: 403, bob: 403, eve: 403, admin: 200 }],
  ["/api/config/time", { alice: 403, bob: 403, eve: 403, admin: 200 }],
  ["/api/bridge/status", { alice: 403, bob: 403, eve: 403, admin: 503 }],
  ["/accounts", { alice: 404, bob: 404, eve: 404, admin: 200 }],
  // Own data only: shared profiles stay with their owner.
  ["/api/account/export", { alice: 200, bob: 200, eve: 200, admin: 200 }],
  // The full household backup is not offered with OIDC.
  ["/api/backup/export", { alice: 404, bob: 404, eve: 404, admin: 404 }],
];

test("route matrix: status per principal and no foreign data in any response", async () => {
  const h = await harness();
  try {
    for (const [path, expected] of ROUTES) {
      for (const who of Object.keys(expected) as Who[]) {
        const r = await h.send(who, path);
        assert.equal(r.status, expected[who], `${who} GET ${path}`);
        const forbidden = ROSTER_PAGES.has(path) && who === "admin"
          ? FORBIDDEN.admin.filter((m) => ![ALICE, BOB, EVE].includes(m))
          : FORBIDDEN[who];
        for (const marker of forbidden)
          assert.equal(r.text.includes(marker), false, `${who} GET ${path} leaks ${marker}`);
      }
    }
    // Signed out: nothing at all.
    for (const [path] of ROUTES) {
      const r = await h.send(null, path);
      assert.ok([303, 401, 404].includes(r.status), `anonymous GET ${path} -> ${r.status}`);
      for (const marker of FORBIDDEN.eve) assert.equal(r.text.includes(marker), false, `anonymous GET ${path} leaks ${marker}`);
    }
  } finally {
    h.cleanup();
  }
});

test("route matrix: what each principal can see positively", async () => {
  const h = await harness();
  try {
    const alice = (await h.send("alice", "/readings")).text;
    assert.ok(alice.includes(ALICE_KG.replace(/\d$/, "")) || alice.includes(ALICE), "owner sees own readings");
    assert.ok((await h.send("alice", "/readings?user=unassigned")).text.includes(`data-reading-id="${h.claimableId}"`), "owner sees the reading they can claim");
    assert.equal((await h.send("eve", "/readings?user=unassigned")).text.includes(`data-reading-id="${h.claimableId}"`), false);
    assert.ok((await h.send("admin", "/readings?user=unassigned")).text.includes(`data-reading-id="${h.orphanId}"`), "admin sees the orphan reading");
    const shared = await h.send("bob", "/");
    assert.ok(shared.text.includes(ALICE) && shared.text.includes(BOB), "dashboard lists own and shared profiles");
    const users = await h.send("bob", "/users");
    // Shared profiles appear in the navigation, but only own ones can be edited.
    assert.equal(users.text.includes('id="edit-user-10"'), false, "the profile list holds own profiles only");
    assert.ok(users.text.includes('id="edit-user-20"'));
    const nav = (await h.send("eve", "/")).text;
    assert.equal(nav.includes('href="/firmware"'), false, "no firmware link for non-admins");
    assert.ok((await h.send("admin", "/")).text.includes('href="/firmware"'));
  } finally {
    h.cleanup();
  }
});

test("writes: only the owner changes a profile, claims only own readings, devices only for admins", async () => {
  const h = await harness();
  try {
    const profileForm = { name: "Renamed", short_name: "REN", height_cm: "170", age_years: "30", sex: "0", reference_weight_kg: "70" };
    for (const who of ["bob", "eve", "admin"] as Who[]) {
      assert.equal((await h.send(who, "/users/10", { form: profileForm })).status, 404, `${who} edits profile 10`);
      assert.equal((await h.send(who, "/users/10/delete", { form: {} })).status, 404, `${who} deletes profile 10`);
      assert.equal((await h.send(who, "/users/10/goal", { form: { goal_weight: "60" } })).status, 404, `${who} sets a goal on 10`);
    }
    const name = async () => (await h.db.prepare("SELECT name FROM users WHERE id=10").first<{ name: string }>())!.name;
    assert.equal(await name(), ALICE);
    assert.equal((await h.send("alice", "/users/10", { form: profileForm })).status, 303);
    assert.equal(await name(), "Renamed");

    const owner = async (id: number) => (await h.db.prepare("SELECT user_id FROM readings WHERE id=?").bind(id).first<{ user_id: number | null }>())!.user_id;
    // Eve cannot claim Alice's candidate reading, Bob cannot assign it to a profile he only reads.
    await h.send("eve", `/readings/${h.claimableId}/assign`, { form: { user_id: "30" } });
    await h.send("bob", `/readings/${h.claimableId}/assign`, { form: { user_id: "10" } });
    await h.send("eve", `/readings/${h.claimableId}/delete`, { form: {} });
    await h.send("eve", `/readings/${h.orphanId}/delete`, { form: {} });
    assert.equal(await owner(h.claimableId), null);
    assert.ok(await h.db.prepare("SELECT 1 FROM readings WHERE id=?").bind(h.orphanId).first());
    await h.send("alice", `/readings/${h.claimableId}/assign`, { form: { user_id: "10" } });
    assert.equal(await owner(h.claimableId), 10);

    // New profiles belong to their creator.
    await h.send("eve", "/users", { form: { name: "Eve Two", short_name: "EV2", height_cm: "170", age_years: "30", sex: "1", reference_weight_kg: "60", scales: "1" } });
    const created = await h.db.prepare("SELECT account_id FROM users WHERE name='Eve Two'").first<{ account_id: number }>();
    assert.equal(created?.account_id, ACCOUNT.eve);

    // Devices.
    for (const who of ["alice", "bob", "eve"] as Who[]) {
      assert.equal((await h.send(who, "/scales", { form: { label: "Mine", mac: "020000000099", secret: "x" } })).status, 404);
      assert.equal((await h.send(who, "/scales/1", { form: { purpose: "basic_config", label: "Hacked", time_zone: "UTC" } })).status, 404);
      assert.equal((await h.send(who, "/api/scales/1/time-zone", { json: { timeZone: "UTC" } })).status, 403);
    }
    assert.equal((await h.send("admin", "/scales/1", { form: { purpose: "basic_config", label: "Renamed bath", time_zone: "UTC" } })).status, 303);
    assert.equal((await h.db.prepare("SELECT label FROM scales WHERE id=1").first<{ label: string }>())!.label, "Renamed bath");
    // Household passwords and backups do not exist for OIDC accounts.
    assert.equal((await h.send("admin", "/settings", { form: { purpose: "admin_password", current: "x", new: "yyyyyyyy", confirm: "yyyyyyyy" } })).status, 404);
  } finally {
    h.cleanup();
  }
});

test("deleting readings: only the owner of the profile, trash buttons only where allowed", async () => {
  const h = await harness();
  try {
    const exists = async (id: number) => !!(await h.db.prepare("SELECT 1 FROM readings WHERE id=?").bind(id).first());
    // Reading 1 is Alice's (profile 10, shared read-only with Bob), reading 2 is Bob's.
    for (const who of ["bob", "eve", "admin"] as Who[]) await h.send(who, "/readings/1/delete", { form: {} });
    assert.ok(await exists(1), "only the owner deletes an assigned reading");
    assert.equal((await h.send("bob", "/users/10/readings")).text.includes("trash-btn"), false, "no trash on a shared profile");
    assert.ok((await h.send("bob", "/users/20/readings")).text.includes('action="/readings/2/delete"'));
    const list = (await h.send("bob", "/readings")).text;
    assert.ok(list.includes('action="/readings/2/delete"'), "own reading has a trash button");
    assert.equal(list.includes('action="/readings/1/delete"'), false, "shared reading has none");
    const out = await h.send("alice", "/readings/1/delete", { form: { back: "/users/10/readings?metric=1" } });
    assert.equal(out.status, 303);
    assert.match(String(out.location), /^\/users\/10\/readings\?metric=1/);
    assert.equal(await exists(1), false);
    const evil = await h.send("bob", "/readings/2/delete", { form: { back: "//evil.test/x" } });
    assert.match(String(evil.location), /^\/readings/);
    assert.equal(await exists(2), false);
  } finally {
    h.cleanup();
  }
});

test("app API tokens read only what their account may read", async () => {
  const h = await harness();
  try {
    const mint = async (who: Who) => JSON.parse((await h.send(who, "/api/ui/tokens", { form: { name: `${who} phone` } })).text);
    const bob = await mint("bob");
    const eve = await mint("eve");
    const get = async (token: string, path: string) => h.send(null, path, { bearer: token });

    const bobProfiles = JSON.parse((await get(bob.token, "/api/v1/profiles")).text);
    assert.deepEqual(bobProfiles.profiles.map((p: { id: number }) => p.id), [10, 20]);
    assert.equal((await get(bob.token, "/api/v1/profiles/ALI/measurements")).status, 200);
    const eveProfiles = await get(eve.token, "/api/v1/profiles");
    assert.deepEqual(JSON.parse(eveProfiles.text).profiles.map((p: { id: number }) => p.id), [30]);
    for (const path of ["/api/v1/profiles/10/measurements", "/api/v1/profiles/ALI/measurements", "/api/v1/profiles/20/measurements/latest", "/api/v1/profiles/BOB/metrics"]) {
      const r = await get(eve.token, path);
      assert.equal(r.status, 404, path);
      for (const marker of FORBIDDEN.eve) assert.equal(r.text.includes(marker), false, `${path} leaks ${marker}`);
    }
    // Token lists and revocation are per account.
    assert.equal(JSON.parse((await h.send("eve", "/api/ui/tokens")).text).tokens.length, 1);
    assert.equal((await h.send("eve", `/api/ui/tokens/${bob.id}/revoke`, { form: {} })).status, 404);
    assert.equal((await get(bob.token, "/api/v1/profiles")).status, 200);
    // Disabling an account disables its tokens and sessions at once.
    await h.db.prepare("UPDATE accounts SET disabled_at=1 WHERE id=?").bind(ACCOUNT.bob).run();
    assert.equal((await get(bob.token, "/api/v1/profiles")).status, 401);
    assert.equal((await h.send("bob", "/")).status, 303);
  } finally {
    h.cleanup();
  }
});

test("admin rights are read live from the account, not from the session", async () => {
  const h = await harness();
  try {
    assert.equal((await h.send("admin", "/firmware")).status, 200);
    await h.db.prepare("UPDATE accounts SET is_admin=0 WHERE id=?").bind(ACCOUNT.admin).run();
    assert.equal((await h.send("admin", "/firmware")).status, 404);
  } finally {
    h.cleanup();
  }
});

test("password sessions stop working once OIDC replaces the password login", async () => {
  const h = await harness();
  try {
    const token = sha("legacy-token");
    await h.db
      .prepare("INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at,account_id,auth_method) VALUES(?,?,1,0,?,1,'password')")
      .bind(sha(token), "c".repeat(48), Math.floor(Date.now() / 1000) + 3600)
      .run();
    const response = await handleApp(new Request("http://localhost/", { headers: { Cookie: `yow_session=${token}` } }), h.env);
    assert.equal(response.status, 303);
    assert.equal(response.headers.get("Location"), "/login");
    h.env.oidc!.localLogin = true;
    const allowed = await handleApp(new Request("http://localhost/", { headers: { Cookie: `yow_session=${token}` } }), h.env);
    assert.equal(allowed.status, 200);
  } finally {
    h.cleanup();
  }
});

test("sharing: owners share and revoke, grantees read only and may leave", async () => {
  const h = await harness();
  try {
    assert.equal((await h.send("eve", "/users/10/overview")).status, 404);
    // Only the owner shares, only with known OIDC accounts.
    assert.equal((await h.send("bob", "/users/10/shares", { form: { account_id: String(ACCOUNT.eve) } })).status, 404);
    assert.equal((await h.send("alice", "/users/10/shares", { form: { account_id: "1" } })).location?.startsWith("/users?notice="), true);
    assert.equal((await h.send("eve", "/users/10/overview")).status, 404, "unlinked legacy account cannot receive shares");
    assert.equal((await h.send("alice", "/users/10/shares", { form: { account_id: String(ACCOUNT.eve) } })).status, 303);
    assert.equal((await h.send("eve", "/users/10/overview")).status, 200);
    assert.ok((await h.send("eve", "/settings")).text.includes(ALICE), "settings list profiles shared with me");
    // Read only: no goal, no edit.
    assert.equal((await h.send("eve", "/users/10/goal", { form: { goal_weight: "60" } })).status, 404);
    // The owner sees the grantee in the profile dialog.
    assert.ok((await h.send("alice", "/users")).text.includes("Account eve"));
    await h.send("alice", `/users/10/shares/${ACCOUNT.eve}/revoke`, { form: {} });
    assert.equal((await h.send("eve", "/users/10/overview")).status, 404);
    // A grantee can drop a share.
    await h.send("bob", "/shares/10/leave", { form: {} });
    assert.equal((await h.send("bob", "/users/10/overview")).status, 404);
    // Shared profiles are marked in the navigation.
    await h.send("alice", "/users/10/shares", { form: { account_id: String(ACCOUNT.bob) } });
    assert.match((await h.send("bob", "/")).text, new RegExp(`${ALICE} <span class="badge">shared</span>`));
  } finally {
    h.cleanup();
  }
});

test("transfer: the owner hands a profile with its readings to another account", async () => {
  const h = await harness();
  try {
    assert.equal((await h.send("bob", "/users/10/transfer", { form: { account_id: String(ACCOUNT.bob) } })).status, 404);
    assert.equal((await h.send("alice", "/users/10/transfer", { form: { account_id: String(ACCOUNT.bob) } })).status, 303);
    assert.equal((await h.send("alice", "/users/10/overview")).status, 404);
    assert.ok((await h.send("bob", "/users")).text.includes('id="edit-user-10"'));
    assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM profile_shares WHERE user_id=10").first<{ n: number }>())!.n, 0);
  } finally {
    h.cleanup();
  }
});

test("accounts page: admins disable and enable others, never themselves", async () => {
  const h = await harness();
  try {
    const page = (await h.send("admin", "/accounts")).text;
    assert.ok(page.includes("Account eve") && page.includes("Original household"));
    assert.equal((await h.send("alice", `/accounts/${ACCOUNT.eve}/disable`, { form: {} })).status, 404);
    await h.send("admin", `/accounts/${ACCOUNT.admin}/disable`, { form: {} });
    assert.equal((await h.send("admin", "/accounts")).status, 200, "admins cannot lock themselves out");
    await h.send("admin", `/accounts/${ACCOUNT.eve}/disable`, { form: {} });
    assert.equal((await h.send("eve", "/")).status, 303);
    await h.send("admin", `/accounts/${ACCOUNT.eve}/enable`, { form: {} });
    // The session rows were deleted: Eve signs in again (here: a new session row).
    assert.ok(await h.db.prepare("SELECT 1 FROM accounts WHERE id=? AND disabled_at IS NULL").bind(ACCOUNT.eve).first());
  } finally {
    h.cleanup();
  }
});

test("Sync API: personal tokens as the reader password, scoped like the account", async () => {
  const h = await harness();
  try {
    const mint = async (who: Who) => JSON.parse((await h.send(who, "/api/ui/tokens", { form: { name: "shortcut" } })).text).token as string;
    const bob = await mint("bob");
    const eve = await mint("eve");
    assert.equal((await h.send(null, "/api/users/BOB/readings", { basic: bob })).status, 200);
    const shared = await h.send(null, "/api/users/ALI/weights", { basic: bob });
    assert.equal(shared.status, 200);
    assert.ok(shared.text.includes(ALICE_KG));
    for (const path of ["/api/users/10/readings", "/api/users/ALI/weights", "/api/users/20/health-sync/next"]) {
      const r = await h.send(null, path, { basic: eve });
      assert.equal(r.status, 404, path);
      for (const marker of FORBIDDEN.eve) assert.equal(r.text.includes(marker), false, `${path} leaks ${marker}`);
    }
    // Acknowledging writes a receipt: own profiles only.
    const reading = (await h.db.prepare("SELECT id FROM readings WHERE user_id=10 LIMIT 1").first<{ id: number }>())!.id;
    const ack = (who: string, profile: number) =>
      handleApp(new Request(`http://localhost/api/users/${profile}/health-sync/ack?reading_id=${reading}`, { method: "POST", headers: { Authorization: `Basic ${btoa(`reader:${who}`)}` } }), h.env);
    assert.equal((await ack(bob, 10)).status, 404);
    assert.equal((await h.send(null, "/api/users/BOB/readings", { basic: "yos_wrong" })).status, 401);
    // The household password can be switched off.
    h.env.legacySyncPassword = false;
    assert.equal((await h.send(null, "/api/users/BOB/readings", { basic: "test-password" })).status, 401);
  } finally {
    h.cleanup();
  }
});

test("account export holds own profiles only and imports as new profiles of the importer", async () => {
  const h = await harness();
  const target = await harness();
  try {
    const exported = await h.send("bob", "/api/account/export");
    assert.ok(exported.text.includes(BOB) && exported.text.includes(BOB_KG.replace(".", "")));
    assert.equal(exported.text.includes(ALICE), false, "shared profiles are not exported");
    // Import into another installation as Eve: new id, Eve's account, readings attached.
    const file = new FormData();
    file.set("export", new File([exported.text], "bob.json", { type: "application/json" }));
    file.set("confirmed", "1");
    const imported = await target.send("eve", "/api/account/import", { multipart: file });
    assert.equal(imported.status, 303, imported.text);
    assert.match(new URL(imported.location ?? "/", "http://x").searchParams.get("notice") ?? "", /1 profiles and 0 measurements \(4 already present/);
    const copy = await target.db.prepare("SELECT id,account_id FROM users WHERE name=? AND id<>20").bind(BOB).first<{ id: number; account_id: number }>();
    assert.equal(copy?.account_id, ACCOUNT.eve);
    // Existing payloads were skipped, so Bob's original readings stay Bob's.
    assert.equal((await target.db.prepare("SELECT COUNT(*) AS n FROM readings WHERE user_id=20").first<{ n: number }>())!.n, 4);
    // A file whose readings name a profile it does not contain is refused.
    const bad = JSON.parse(exported.text);
    bad.readings[0].profile = 10;
    const forged = new FormData();
    forged.set("export", new File([JSON.stringify(bad)], "bad.json"));
    forged.set("confirmed", "1");
    assert.match((await target.send("eve", "/api/account/import", { multipart: forged })).text, /missing from the export/);
  } finally {
    h.cleanup();
    target.cleanup();
  }
});

test("account import into an empty installation recreates readings", async () => {
  const h = await harness();
  const dir = mkdtempSync(join(tmpdir(), "yow-acct-import-"));
  try {
    const exported = await h.send("alice", "/api/account/export");
    const db = new LocalSqlite(join(dir, "b.db")).asD1();
    const env: AppEnv = { DB: db, oidc: h.env.oidc };
    await db.prepare("INSERT INTO accounts(id,oidc_issuer,oidc_sub,display_name,is_admin,created_at) VALUES(9,'https://idp.invalid/app','sub-new','New home',0,1)").run();
    await db.prepare("INSERT INTO scales(id,label,model,mac,secret) VALUES(7,'Bath','WBS03','020000000001','0123456789abcdef')").run();
    const token = sha("t-new");
    await db.prepare("INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at,account_id,auth_method) VALUES(?,?,1,0,?,9,'oidc')").bind(sha(token), "c".repeat(48), 9_999_999_999).run();
    const form = new FormData();
    form.set("_csrf", "c".repeat(48));
    form.set("confirmed", "1");
    form.set("export", new File([exported.text], "alice.json"));
    const r = await handleApp(new Request("http://localhost/api/account/import", { method: "POST", headers: { Cookie: `yow_session=${token}`, Origin: "http://localhost" }, body: form }), env);
    assert.equal(r.status, 303);
    const profile = await db.prepare("SELECT id FROM users WHERE account_id=9").first<{ id: number }>();
    assert.ok(profile);
    assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM readings WHERE user_id=? AND scale_id=7").bind(profile!.id).first<{ n: number }>())!.n, 4);
  } finally {
    h.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lint: fork routes read profiles and readings only through access.ts", () => {
  const dir = new URL("../routes/", import.meta.url);
  for (const file of readdirSync(dir)) {
    const source = readFileSync(new URL(file, dir), "utf8");
    assert.equal(/FROM\s+(users|readings)\b/.test(source), false, `routes/${file} queries users or readings directly`);
  }
  const api = readFileSync(new URL("../api_v1.ts", import.meta.url), "utf8");
  for (const line of api.split("\n"))
    if (/FROM\s+users\b/.test(line)) assert.match(line, /visibleProfilesSql|\$\{visible\}/, `api_v1.ts: ${line.trim()}`);
});
