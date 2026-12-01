/**
 * Who may see what. Accounts own profiles (table `users`); a profile is
 * visible to its owner and to accounts it is shared with (read only). Admin is
 * a role for devices and firmware only and grants no access to other
 * accounts' measurements.
 *
 * Every route that reads `users` or `readings` for a browser or API caller
 * must go through the fragments below. The account id is always a trusted
 * integer loaded from the database, so it is inlined into SQL; `sqlId`
 * enforces that.
 */
export type Principal = { accountId: number; isAdmin: boolean };

/** The account that owns all data of a single-household installation. */
export const LEGACY_ACCOUNT = 1;

function sqlId(principal: Principal): number {
  const id = principal.accountId;
  if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid account");
  return id;
}

/** Subquery of profile ids the principal owns. */
export function ownProfilesSql(principal: Principal): string {
  return `(SELECT id FROM users WHERE account_id=${sqlId(principal)})`;
}

/** Subquery of profile ids the principal may read: own plus shared. */
export function visibleProfilesSql(principal: Principal): string {
  const id = sqlId(principal);
  return `(SELECT id FROM users WHERE account_id=${id} UNION SELECT user_id FROM profile_shares WHERE grantee_account_id=${id})`;
}

/**
 * Condition on a readings alias: readings of visible profiles, plus
 * unassigned readings the principal can claim. An unassigned reading is
 * claimable when one of its candidates is an own profile; without candidates
 * when an own profile is on that scale; and, for a scale without any profile,
 * by an admin (the device operator), because nobody else could ever claim it.
 */
export function readingVisibleSql(principal: Principal, alias = "r"): string {
  const id = sqlId(principal);
  const candidates = `(CASE WHEN json_valid(${alias}.candidate_ids) AND json_type(${alias}.candidate_ids)='array' THEN ${alias}.candidate_ids ELSE '[]' END)`;
  return `(${alias}.user_id IN ${visibleProfilesSql(principal)} OR (${alias}.user_id IS NULL AND (
    EXISTS (SELECT 1 FROM json_each(${candidates}) c WHERE c.value IN ${ownProfilesSql(principal)})
    OR (json_array_length(${candidates})=0 AND (
      EXISTS (SELECT 1 FROM scale_users su JOIN users u ON u.id=su.user_id WHERE su.scale_id=${alias}.scale_id AND u.account_id=${id})
      OR (${principal.isAdmin ? 1 : 0}=1 AND NOT EXISTS (SELECT 1 FROM scale_users su WHERE su.scale_id=${alias}.scale_id))
    ))
  )))`;
}

/** Live account state: disabled accounts have no principal, admin is read on every request. */
export async function loadPrincipal(
  db: D1Database,
  accountId: number | null | undefined,
): Promise<Principal | null> {
  if (!Number.isSafeInteger(accountId) || (accountId as number) < 1) return null;
  const row = await db
    .prepare("SELECT id,is_admin,disabled_at FROM accounts WHERE id=?")
    .bind(accountId)
    .first<{ id: number; is_admin: number; disabled_at: number | null }>();
  if (!row || row.disabled_at !== null) return null;
  return { accountId: Number(row.id), isAdmin: row.is_admin === 1 };
}

/**
 * The profile row when the principal may access it in the given mode, else
 * null. Callers answer null with 404 so foreign ids are indistinguishable
 * from missing ones.
 */
export async function findProfile<T = Record<string, any>>(
  db: D1Database,
  principal: Principal,
  id: number,
  mode: "read" | "write",
): Promise<T | null> {
  if (!Number.isSafeInteger(id) || id < 1) return null;
  const allowed = mode === "write" ? ownProfilesSql(principal) : visibleProfilesSql(principal);
  return (
    (await db
      .prepare(`SELECT * FROM users WHERE id=? AND id IN ${allowed}`)
      .bind(id)
      .first<T>()) ?? null
  );
}

/** Active (or all) profiles the principal may read, ordered by name. */
export async function visibleProfiles<T = { id: number; name: string }>(
  db: D1Database,
  principal: Principal,
  options: { columns?: string; activeOnly?: boolean; order?: string; own?: boolean } = {},
): Promise<T[]> {
  const set = options.own ? ownProfilesSql(principal) : visibleProfilesSql(principal);
  return (
    await db
      .prepare(
        `SELECT ${options.columns ?? "id,name"} FROM users WHERE id IN ${set}${options.activeOnly === false ? "" : " AND active=1"} ORDER BY ${options.order ?? "name,id"}`,
      )
      .all<T>()
  ).results;
}

export type WeightUnit = "kg" | "lb" | "st";
const isUnit = (value: unknown): value is WeightUnit =>
  value === "kg" || value === "lb" || value === "st";

/** The account's weight unit; the household setting is the default for accounts without one. */
export async function accountUnit(db: D1Database, principal: Principal): Promise<WeightUnit> {
  const row = await db
    .prepare(
      "SELECT json_extract(CASE WHEN json_valid(prefs_json) THEN prefs_json ELSE '{}' END,'$.weight_unit') AS unit FROM accounts WHERE id=?",
    )
    .bind(principal.accountId)
    .first<{ unit: string | null }>();
  if (isUnit(row?.unit)) return row.unit;
  const fallback = await db
    .prepare("SELECT value FROM settings WHERE key='display_weight_unit'")
    .first<{ value: string }>();
  return isUnit(fallback?.value) ? fallback.value : "kg";
}

export async function saveAccountUnit(
  db: D1Database,
  principal: Principal,
  unit: WeightUnit,
): Promise<void> {
  const statements = [
    db
      .prepare(
        "UPDATE accounts SET prefs_json=json_set(CASE WHEN json_valid(prefs_json) THEN prefs_json ELSE '{}' END,'$.weight_unit',?) WHERE id=?",
      )
      .bind(unit, principal.accountId),
  ];
  // The household setting stays in step with the legacy account (backups carry it).
  if (principal.accountId === LEGACY_ACCOUNT)
    statements.push(
      db
        .prepare(
          "INSERT INTO settings(key,value) VALUES('display_weight_unit',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )
        .bind(unit),
    );
  await db.batch(statements);
}
