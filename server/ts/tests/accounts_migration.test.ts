import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { LocalSqlite } from "../sqlite.ts";

test("an existing household moves to account 1 without losing profiles, tokens or sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-accounts-"));
  const path = join(dir, "household.db");
  try {
    // A database as release 1.2.1 plus the app API left it.
    const old = new DatabaseSync(path);
    for (const file of [
      "0002_scale_core.sql",
      "0003_admin_sessions.sql",
      "0004_health_sync.sql",
      "0005_integrated_setup.sql",
      "0006_firmware_observations.sql",
      "0007_diagnostic_retention.sql",
      "0008_measurement_groups.sql",
      "0009_recognition_weight.sql",
      "0010_wbs02_model_code.sql",
      "0011_api_tokens.sql",
    ])
      old.exec(readFileSync(new URL(`../../migrations/${file}`, import.meta.url), "utf8"));
    old.exec(`
      INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at)
        VALUES(17,'Alex','ALX',180,40,0,80,1700000000),(18,'Sam','SAM',170,35,1,70,1700000000);
      INSERT INTO api_tokens(name,token_hash,created_at) VALUES('phone','abc',1);
      INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at) VALUES('signed-in','c',1,1,9999999999),('anonymous','c',0,0,9999999999);
    `);
    old.close();

    new LocalSqlite(path).close();
    // Opening again must not re-run the ALTER statements.
    new LocalSqlite(path).close();

    const db = new DatabaseSync(path);
    assert.deepEqual(
      { ...(db.prepare("SELECT id,is_admin,oidc_sub FROM accounts").get() as object) },
      { id: 1, is_admin: 1, oidc_sub: null },
    );
    assert.deepEqual(
      (db.prepare("SELECT id,account_id FROM users ORDER BY id").all() as object[]).map((r) => ({ ...r })),
      [{ id: 17, account_id: 1 }, { id: 18, account_id: 1 }],
    );
    assert.equal((db.prepare("SELECT account_id FROM api_tokens").get() as { account_id: number }).account_id, 1);
    assert.deepEqual(
      (db.prepare("SELECT token_hash,account_id FROM admin_sessions ORDER BY token_hash").all() as object[]).map((r) => ({ ...r })),
      [{ token_hash: "anonymous", account_id: null }, { token_hash: "signed-in", account_id: 1 }],
    );
    for (const table of ["profile_shares", "oidc_pending"])
      assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(table), table);
    db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
