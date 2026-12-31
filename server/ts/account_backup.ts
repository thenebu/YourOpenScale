/**
 * Export and import of one account's own data (OIDC installations, where the
 * household backup is the operator's job). Only profiles the account owns are
 * exported; shared profiles stay with their owner. An import always creates
 * new profiles for the importing account, so file ids can never point into
 * another account's profiles. Readings attach to scales by MAC address and are
 * skipped when that scale is unknown or the reading already exists.
 */
import { ownProfilesSql, type Principal } from "./access.ts";
import { isBodyType } from "./body_type.ts";
import { validateStoredMetrics } from "./metrics.ts";

export const ACCOUNT_EXPORT_FORMAT = "YOS-account-v1";
const MAX_PROFILES = 50;
const MAX_READINGS = 200_000;

type Row = Record<string, any>;

const PROFILE_FIELDS = ["name", "short_name", "height_cm", "age_years", "birth_date", "sex", "reference_weight_kg", "active", "created_at", "body_type"] as const;
const READING_FIELDS = ["attribution", "meastime", "time_quality", "weight_value", "weight_unit", "measures_json", "group_json", "payload_hash", "first_received_at", "last_received_at"] as const;

export async function exportAccount(db: D1Database, principal: Principal) {
  const own = ownProfilesSql(principal);
  const profiles = (
    await db.prepare(`SELECT id,${PROFILE_FIELDS.join(",")} FROM users WHERE id IN ${own} ORDER BY id`).all<Row>()
  ).results;
  const goals = new Map(
    (
      await db
        .prepare(`SELECT key,value FROM settings WHERE key IN (SELECT 'goal:' || id FROM users WHERE id IN ${own})`)
        .all<{ key: string; value: string }>()
    ).results.map((g) => [g.key, g.value]),
  );
  const readings = (
    await db
      .prepare(
        `SELECT r.user_id AS profile,s.mac AS scale_mac,s.label AS scale_label,${READING_FIELDS.map((f) => `r.${f}`).join(",")},h.synced_at
         FROM readings r JOIN scales s ON s.id=r.scale_id
         LEFT JOIN health_sync_receipts h ON h.reading_id=r.id AND h.user_id=r.user_id
         WHERE r.user_id IN ${own} ORDER BY r.id`,
      )
      .all<Row>()
  ).results;
  return {
    format: ACCOUNT_EXPORT_FORMAT,
    exportedAt: new Date().toISOString(),
    profiles: profiles.map((p) => ({ ...p, goal: goals.get(`goal:${p.id}`) ?? null })),
    readings,
  };
}

const int = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max;

function checkProfile(p: Row): void {
  if (
    !p || typeof p !== "object" || !int(p.id, 1, 2 ** 31 - 1) ||
    !text(p.name, 100) || !p.name.trim() || !/^[A-Za-z0-9]{1,3}$/.test(String(p.short_name)) ||
    !int(p.height_cm, 80, 250) || typeof p.age_years !== "number" || p.age_years < 1 || p.age_years > 120 ||
    !(p.birth_date === null || (text(p.birth_date, 10) && /^\d{4}-\d{2}-\d{2}$/.test(p.birth_date))) ||
    ![0, 1].includes(p.sex) || typeof p.reference_weight_kg !== "number" || p.reference_weight_kg < 2 || p.reference_weight_kg > 500 ||
    ![0, 1].includes(p.active) || !(p.goal === null || text(p.goal, 2000)) ||
    // Exports from before the body type have no such field.
    !(p.body_type === null || p.body_type === undefined || isBodyType(p.body_type))
  )
    throw new Error("Invalid profile in the export");
}

function checkReading(r: Row): void {
  if (
    !r || typeof r !== "object" || !int(r.profile, 1, 2 ** 31 - 1) || !text(r.scale_mac, 32) ||
    !text(r.attribution, 32) || !int(r.meastime, 0, 2 ** 40) || !["trusted", "untrusted"].includes(r.time_quality) ||
    !(r.weight_value === null || int(r.weight_value, -(2 ** 31), 2 ** 31 - 1)) ||
    !(r.weight_unit === null || int(r.weight_unit, -12, 12)) ||
    !text(r.measures_json, 8192) || !(r.group_json === null || text(r.group_json, 16384)) ||
    !text(r.payload_hash, 200) || !r.payload_hash ||
    !int(r.first_received_at, 0, 2 ** 40) || !int(r.last_received_at, 0, 2 ** 40) ||
    !(r.synced_at === null || r.synced_at === undefined || int(r.synced_at, 0, 2 ** 40))
  )
    throw new Error("Invalid reading in the export");
  validateStoredMetrics(r);
}

export type AccountImportResult = { profiles: number; inserted: number; existing: number; unknownScale: number };

/**
 * `createProfile` creates a profile owned by the importing account and returns
 * its new id (same rules as Manage → People).
 */
export async function importAccount(
  db: D1Database,
  raw: string,
  createProfile: (profile: Row) => Promise<number>,
): Promise<AccountImportResult> {
  let data: Row;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Error("The file is not an account export");
  }
  if (!data || data.format !== ACCOUNT_EXPORT_FORMAT || !Array.isArray(data.profiles) || !Array.isArray(data.readings))
    throw new Error("The file is not an account export");
  if (data.profiles.length > MAX_PROFILES || data.readings.length > MAX_READINGS)
    throw new Error("The export is too large");
  data.profiles.forEach(checkProfile);
  data.readings.forEach(checkReading);
  const known = new Set(data.profiles.map((p: Row) => p.id));
  if (new Set(known).size !== data.profiles.length || data.readings.some((r: Row) => !known.has(r.profile)))
    throw new Error("Readings refer to profiles missing from the export");

  const scales = new Map(
    (await db.prepare("SELECT id,mac FROM scales").all<{ id: number; mac: string }>()).results.map((s) => [String(s.mac).toLowerCase(), s.id]),
  );
  const ids = new Map<number, number>();
  for (const profile of data.profiles as Row[]) {
    const id = await createProfile(profile);
    ids.set(profile.id, id);
    if (profile.body_type)
      await db.prepare("UPDATE users SET body_type=? WHERE id=?").bind(profile.body_type, id).run();
    if (profile.goal !== null)
      await db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)").bind(`goal:${id}`, profile.goal).run();
  }
  const result: AccountImportResult = { profiles: ids.size, inserted: 0, existing: 0, unknownScale: 0 };
  const statements: D1PreparedStatement[] = [];
  const isReading: boolean[] = [];
  for (const r of data.readings as Row[]) {
    const scale = scales.get(String(r.scale_mac).toLowerCase());
    if (!scale) {
      result.unknownScale++;
      continue;
    }
    const user = ids.get(r.profile)!;
    statements.push(
      db
        .prepare(
          `INSERT INTO readings(scale_id,user_id,candidate_ids,attribstatus,${READING_FIELDS.join(",")}) VALUES(?,?,'[]',0,${READING_FIELDS.map(() => "?").join(",")}) ON CONFLICT(payload_hash) DO NOTHING`,
        )
        .bind(scale, user, ...READING_FIELDS.map((f) => r[f] ?? null)),
    );
    isReading.push(true);
    if (r.synced_at) {
      statements.push(
        db
          .prepare(
            "INSERT OR IGNORE INTO health_sync_receipts(user_id,reading_id,synced_at) SELECT user_id,id,? FROM readings WHERE payload_hash=? AND user_id=?",
          )
          .bind(r.synced_at, r.payload_hash, user),
      );
      isReading.push(false);
    }
  }
  // Chunks keep D1 batches within their limits.
  for (let i = 0; i < statements.length; i += 500) {
    const results = await db.batch(statements.slice(i, i + 500));
    results.forEach((res, j) => {
      if (!isReading[i + j]) return;
      if (res.meta.changes) result.inserted++;
      else result.existing++;
    });
  }
  return result;
}
