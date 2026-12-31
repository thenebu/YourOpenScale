import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { exportAccount, importAccount } from "../account_backup.ts";
import { handleApp, type AppEnv } from "../app.ts";
import { commitBackup, exportBackup, stageBackup } from "../backup.ts";
import { bodyTypeMask, bodyTypeOf } from "../body_type.ts";
import { roster, screenChoices } from "../scale_api.ts";
import { chosenScreens, screenChoice, shownScreens } from "../screens.ts";
import { LocalSqlite } from "../sqlite.ts";

type Form = [string, string][];
const PROFILE: Form = [
  ["name", "Alex"], ["short_name", "ALX"], ["height_cm", "180"], ["age_years", "40"],
  ["sex", "0"], ["reference_weight_kg", "80"], ["scales", "1"],
];
const SEED = [
  { id: 5, sn: "ALX", fn: "Alex", cs: "11,3,12,6,1", fm: 131 },
  { id: 18, sn: "SKP", fn: "Skipped", cs: "11,6,1", fm: 131 },
];

/** Alex (5) belongs to the signed-in account 1, Kim (6) to account 2; both use scale 1. */
async function household(model = "WBS05") {
  const dir = mkdtempSync(join(tmpdir(), "yow-screens-"));
  const store = new LocalSqlite(join(dir, "a.db"));
  const db = store.asD1();
  const env: AppEnv = { DB: db };
  let cookie = "";
  let csrf = "";
  const send = async (path: string, form?: Form) => {
    const r = await handleApp(
      new Request(`http://localhost${path}`, {
        method: form ? "POST" : "GET",
        headers: {
          Origin: "http://localhost",
          "Accept-Language": "de",
          ...(cookie ? { Cookie: cookie } : {}),
          ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: form ? new URLSearchParams([["_csrf", csrf], ...form]).toString() : undefined,
      }),
      env,
    );
    if (r.headers.has("Set-Cookie")) cookie = r.headers.get("Set-Cookie")!.split(";")[0];
    return r;
  };
  const page = async (path: string) => {
    const html = await (await send(path)).text();
    csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(html)?.[1] ?? csrf;
    return html;
  };
  await page("/setup");
  await send("/setup", [["password", "test-password"], ["confirm", "test-password"]]);
  await db.prepare("INSERT INTO accounts(id,display_name,created_at) VALUES(2,'Other',1)").run();
  const user = db.prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(?,?,?,180,40,0,80,1700000000,?)");
  await user.bind(5, "Alex", "ALX", 1).run();
  await user.bind(6, "Kim", "KIM", 2).run();
  await db
    .prepare("INSERT INTO scales(id,label,model,mac,secret,time_zone,settings_ready,roster_snapshot) VALUES(1,'Bad',?,'020000000001','0123456789abcdef','Europe/Berlin',1,?)")
    .bind(model, JSON.stringify(SEED))
    .run();
  await db.prepare("INSERT INTO scale_users(scale_id,user_id,rank) VALUES(1,5,1),(1,6,2)").run();
  await page("/users");
  const scale = async () => (await db.prepare("SELECT * FROM scales WHERE id=1").first()) as any;
  return {
    db, send, page, scale,
    sent: async () => Object.fromEntries(((await roster({ DB: db }, await scale())) as any[]).map((u) => [u.id, u])),
    screens: async (id = 5) => (await db.prepare("SELECT screens FROM scale_users WHERE scale_id=1 AND user_id=?").bind(id).first<any>())?.screens,
    bodyType: async (id = 5) => (await db.prepare("SELECT body_type FROM users WHERE id=?").bind(id).first<any>())?.body_type,
    cleanup: () => { store.close(); rmSync(dir, { recursive: true, force: true }); },
  };
}
const boxes = (html: string) => [...html.matchAll(/name="screens_1" value="(\d+)"( checked)?/g)].map((m) => [Number(m[1]), Boolean(m[2])]);
const pick = (...ids: number[]): Form => [...PROFILE, ["screens_scale", "1"], ...ids.map((id): [string, string] => ["screens_1", String(id)])];

test("a screen choice reorders, hides and adds only the optional screens", () => {
  assert.deepEqual(screenChoice("11,3,12,6,1", "6,3"), { fixed: 11, shown: [6, 3], hidden: [12, 1] });
  assert.deepEqual(screenChoice("11,3,6", ""), { fixed: 11, shown: [], hidden: [3, 6] });
  assert.deepEqual(screenChoice("11,3,6", "6,22,6,3")?.shown, [6, 3]);
  assert.equal(screenChoice("2", "3"), null);
  assert.equal(shownScreens("11,3,6", ""), "11");
  assert.equal(shownScreens("11,3,6", null), "11,3,6");
  assert.equal(shownScreens("11,3,6", "not a list"), "11,3,6");
  assert.equal(shownScreens("11,6,3", "18,6", [18]), "11,18,6");
  assert.equal(chosenScreens("11,3,12", [12, 3]), "12,3");
  assert.equal(chosenScreens("11,3,12", [3, 12]), null);
  for (const invalid of [[11], [3, 3], [22], [NaN]])
    assert.throws(() => chosenScreens("11,3,12", invalid), /Invalid screen selection/);
});

test("a body type replaces only the method in the low seven bits", () => {
  assert.equal(bodyTypeMask(131, "athlete"), 132);
  assert.equal(bodyTypeMask(132, "standard"), 131);
  assert.equal(bodyTypeMask(3, "athlete"), 4);
  assert.equal(bodyTypeOf(132), "athlete");
  assert.equal(bodyTypeOf(131), "standard");
  assert.equal(bodyTypeOf(undefined), "standard");
});

test("Body+: the form saves screens and body type, and the scale receives both", async () => {
  const h = await household();
  try {
    let html = await h.page("/users");
    assert.match(html, /<summary>Anzeigen auf Bad<\/summary>/);
    assert.match(html, /disabled> Gewicht \+ BMI<\/label>/);
    assert.match(html, /Sonst erfasst diese Waage nur das Gewicht/);
    assert.deepEqual(boxes(html), [[1, true], [6, false], [14, false], [15, false], [16, false], [10, false], [8, false]]);
    assert.equal((await h.sent())[5].cs, "2,1");
    assert.equal((await h.sent())[5].fm, 3);

    assert.equal((await h.send("/users/5", [...pick(16, 1, 6), ["body_type", "athlete"]])).status, 303);
    assert.equal(await h.screens(), "16,1,6");
    assert.equal(await h.bodyType(), "athlete");
    const sent = await h.sent();
    assert.deepEqual([sent[5].cs, sent[5].fm], ["2,16,1,6", 4]);
    assert.deepEqual([sent[6].cs, sent[6].fm], ["2,1", 3]);
    html = await h.page("/users");
    assert.deepEqual(boxes(html).slice(0, 4), [[16, true], [1, true], [6, true], [14, false]]);
    assert.match(html, /<option value="athlete" selected>/);

    // Invalid values change nothing, not even the rest of the profile.
    for (const bad of [pick(22), [...PROFILE, ["body_type", "bodybuilder"]] as Form])
      await h.send("/users/5", bad.map(([k, v]) => [k, k === "name" ? "Changed" : v]));
    assert.equal(await h.screens(), "16,1,6");
    assert.equal(await h.bodyType(), "athlete");
    assert.equal((await h.db.prepare("SELECT name FROM users WHERE id=5").first<any>()).name, "Alex");

    // An older open page without the fields keeps both; the default order clears the choice.
    await h.send("/users/5", PROFILE);
    assert.equal(await h.screens(), "16,1,6");
    assert.equal(await h.bodyType(), "athlete");
    await h.send("/users/5", [...pick(1), ["body_type", "standard"]]);
    assert.equal(await h.screens(), null);
    assert.equal((await h.sent())[5].fm, 3);

    await h.send("/users", [...PROFILE.map(([k, v]): [string, string] => [k, k === "short_name" ? "ANN" : v]), ["body_type", "athlete"]]);
    const added = await h.db.prepare("SELECT id FROM users WHERE short_name='ANN'").first<{ id: number }>();
    assert.equal((await h.sent())[added!.id].fm, 4);
  } finally {
    h.cleanup();
  }
});

test("people of another account are neither offered nor editable", async () => {
  const h = await household();
  try {
    await h.db.prepare("UPDATE scale_users SET screens='16' WHERE user_id=6").run();
    const html = await h.page("/users");
    assert.equal(html.match(/name="screens_scale"/g)?.length, 1);
    assert.doesNotMatch(html, /Kim/);
    assert.equal((await h.send("/users/6", [...pick(1, 6), ["body_type", "athlete"]])).status, 404);
    assert.equal(await h.screens(6), "16");
    assert.equal(await h.bodyType(6), null);
  } finally {
    h.cleanup();
  }
});

test("saving the scale keeps the choices of the people who stay on it", async () => {
  const h = await household();
  try {
    await h.db.prepare("UPDATE scale_users SET screens='16' WHERE user_id=6").run();
    await h.page("/scales");
    const r = await h.send("/scales/1", [["purpose", "device_config"], ["label", "Bad"], ["time_zone", "Europe/Berlin"], ["user_ids", "6"], ["user_ids", "5"]]);
    assert.equal(r.status, 303);
    const rows = (await h.db.prepare("SELECT user_id,screens FROM scale_users ORDER BY rank").all<any>()).results.map((x) => ({ ...x }));
    assert.deepEqual(rows, [{ user_id: 6, screens: "16" }, { user_id: 5, screens: null }]);
  } finally {
    h.cleanup();
  }
});

test("Body+: profiles without body composition keep the weight-only list", async () => {
  const h = await household();
  try {
    await h.db.prepare("UPDATE scale_users SET screens='16,1'").run();
    for (const profile of ["age_years=17", "age_years=100", "height_cm=89", "height_cm=250", "reference_weight_kg=28", "reference_weight_kg=271"]) {
      await h.db.prepare(`UPDATE users SET ${profile} WHERE id=5`).run();
      assert.equal((await h.sent())[5].cs, "2", profile);
      assert.equal((await screenChoices({ DB: h.db }, await h.scale())).has(5), false, profile);
      await h.db.prepare("UPDATE users SET age_years=40,height_cm=180,reference_weight_kg=80").run();
      assert.equal((await h.sent())[5].cs, "2,16,1", profile);
    }
  } finally {
    h.cleanup();
  }
});

test("Body Cardio: choices overlay the import, skipped people stay as they are", async () => {
  const h = await household("WBS04");
  try {
    let html = await h.page("/users");
    assert.match(html, /disabled> Gewicht<\/label>/);
    assert.doesNotMatch(html, /Sonst erfasst diese Waage nur das Gewicht/);
    await h.send("/users/5", [...pick(1, 18), ["body_type", "standard"]]);
    // Saving what the form shows stores no body type.
    assert.equal(await h.bodyType(), null);
    let sent = await h.sent();
    assert.deepEqual([sent[5].cs, sent[5].fm, sent[18].cs, sent[18].fm], ["11,1,18", 131, "11,6,1", 131]);
    assert.equal((await h.scale()).roster_enabled, 1);

    // An athlete from the import shows as one and can be set to standard.
    await h.db.prepare("UPDATE scales SET roster_snapshot=replace(roster_snapshot,'131','132')").run();
    html = await h.page("/users");
    assert.match(html, /<option value="athlete" selected>/);
    await h.send("/users/5", [...PROFILE, ["body_type", "standard"]]);
    sent = await h.sent();
    assert.deepEqual([sent[5].fm, sent[18].fm], [131, 132]);
  } finally {
    h.cleanup();
  }
});

test("other models neither offer nor send a choice", async () => {
  for (const model of ["WBS13", "WBS06"]) {
    const h = await household(model);
    try {
      const before = (await h.sent())[5];
      await h.db.prepare("UPDATE users SET body_type='athlete'").run();
      await h.db.prepare("UPDATE scale_users SET screens='1'").run();
      assert.deepEqual((await h.sent())[5], before, model);
      assert.doesNotMatch(await h.page("/users"), /name="(body_type|screens_scale)"/, model);
    } finally {
      h.cleanup();
    }
  }
});

test("both survive a backup; older backups have neither and broken ones are refused", async () => {
  const h = await household();
  const restore = async (backup: unknown) => {
    const stage = await stageBackup(h.db, JSON.stringify(backup), "admin");
    await commitBackup(h.db, stage.id, stage.digest, "admin", "replace", false);
  };
  try {
    await h.db.prepare("UPDATE scale_users SET screens='6,1' WHERE user_id=5").run();
    await h.db.prepare("UPDATE users SET body_type='athlete' WHERE id=5").run();
    const backup = await exportBackup(h.db);
    await h.db.prepare("UPDATE scale_users SET screens=NULL").run();
    await h.db.prepare("UPDATE users SET body_type=NULL").run();
    await restore(backup);
    assert.deepEqual([await h.screens(), await h.bodyType()], ["6,1", "athlete"]);

    const broken = structuredClone(backup) as any;
    broken.sections.scale_users[0].screens = "six";
    await assert.rejects(stageBackup(h.db, JSON.stringify(broken), "admin"), /Invalid screen selection/);
    const wrong = structuredClone(backup) as any;
    wrong.sections.users[0].body_type = "bodybuilder";
    await assert.rejects(stageBackup(h.db, JSON.stringify(wrong), "admin"), /Invalid user profile/);

    const older = structuredClone(backup) as any;
    for (const row of older.sections.scale_users) delete row.screens;
    for (const row of older.sections.users) delete row.body_type;
    await restore(older);
    assert.deepEqual([await h.screens(), await h.bodyType()], [null, null]);
  } finally {
    h.cleanup();
  }
});

test("an account export carries the body type; older exports import without one", async () => {
  const h = await household();
  try {
    await h.db.prepare("UPDATE users SET body_type='athlete' WHERE id=5").run();
    const data = JSON.parse(JSON.stringify(await exportAccount(h.db, { accountId: 1, isAdmin: false })));
    assert.equal(data.profiles[0].body_type, "athlete");
    let next = 100;
    const create = async () => {
      await h.db.prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(?,'Copy','CPY',180,40,0,80,1,1)").bind(++next).run();
      return next;
    };
    await importAccount(h.db, JSON.stringify(data), create);
    assert.equal(await h.bodyType(101), "athlete");
    delete data.profiles[0].body_type;
    await importAccount(h.db, JSON.stringify(data), create);
    assert.equal(await h.bodyType(102), null);
    data.profiles[0].body_type = "bodybuilder";
    await assert.rejects(importAccount(h.db, JSON.stringify(data), create), /Invalid profile/);
  } finally {
    h.cleanup();
  }
});
