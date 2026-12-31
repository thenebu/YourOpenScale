/** One HTTP application for Cloudflare Workers and the local Node listener. */
import {
  metricValue,
  namedMetrics,
  observedMetrics,
  storedMeasures,
} from "./metrics.ts";
import { activeUsers, countUnassigned, loadReadings } from "./data/readings_query.ts";
import { flagOutliers } from "./analysis/quality.ts";
import { handleForkRoute } from "./routes/index.ts";
import { handleApiV1, sha256Hex } from "./api_v1.ts";
import {
  LEGACY_ACCOUNT,
  accountUnit,
  findProfile,
  loadPrincipal,
  saveAccountUnit,
  ownProfilesSql,
  readingVisibleSql,
  visibleProfiles,
  visibleProfilesSql,
  type Principal,
} from "./access.ts";
import {
  OidcError,
  clearFlowCookie,
  finishLogin,
  startLogin,
  type OidcConfig,
  type OidcIdentity,
} from "./oidc.ts";
import { negotiateLocale, t, withDatePrefs, withLocale } from "./i18n/index.ts";
import { datePrefsFromCookie, themeFromCookie } from "./routes/util.ts";
import {
  commitWithingsImport,
  parseExportZip,
  stageWithingsImport,
  stagedMeta,
  suggestUser,
} from "./withings_import.ts";
import { refreshRecognitionWeight } from "./recognition.ts";
import type { BatteryScale } from "./views/battery.ts";
import { exportBackup, stageBackup, commitBackup } from "./backup.ts";
import { exportAccount, importAccount } from "./account_backup.ts";
import {
  firmwareObservation,
  firmwareVersion,
} from "./firmware_observation.ts";
import {
  accountsPage,
  type AccountRow,
  firmwareWorkspace,
  scalesWorkspace,
  settingsWorkspace,
  syncPage,
} from "./integrated_ui.ts";
import { bodyTypeOf, isBodyType } from "./body_type.ts";
import { scaleModel } from "./models.ts";
import { chosenScreens, type ScreenChoice } from "./screens.ts";
import {
  handleScaleRequest,
  zoneTriplet,
  roster,
  screenChoices,
  screenIds,
} from "./scale_api.ts";
import {
  escapeHtml,
  layout,
  loginPage,
  pageHref,
  readingsPage,
  setupPage,
  withingsImportPage,
  withingsPreviewPage,
  userReadingsPage,
  usersPage,
} from "./ui.ts";
import type { LayoutOpts } from "./ui.ts";

type Row = Record<string, any>;
type Value = string | number | null;
export interface AppEnv {
  bridgeRequest?: (
    request: Request,
    adminId: string | null,
  ) => Promise<Response>;
  DB: D1Database;
  ASSETS?: { fetch(request: Request): Promise<Response> };
  ALLOW_HTTP_SCALE?: boolean;
  YOW_BOOTSTRAP_TOKEN?: string;
  /** OIDC sign-in; undefined keeps the single-household password login. */
  oidc?: OidcConfig;
  /** false (YOW_LEGACY_SYNC_PASSWORD=0) turns off the household Sync API password. */
  legacySyncPassword?: boolean;
  captureWithings?: (scale: Row) => Promise<string>;
  lookupFirmwareOffer?: (identity: Row) => Promise<Row>;
}
const SCALE_PATHS = new Set([
  "/once",
  "/session",
  "/cgi-bin/once",
  "/cgi-bin/session",
  "/cgi-bin/measure",
  "/measure",
  "/v2/screen",
  "/v2/summary",
  "/v2/weather",
  "/v2/event",
  "/v2/measure",
  "/v2/feature",
]);
const SESSION_COOKIE = "yow_session";
const MAC = /^(?:[0-9a-f]{2}[:-]){5}[0-9a-f]{2}$|^[0-9a-f]{12}$/i;
const SHORT = /^[A-Za-z0-9]{1,3}$/;
const utf8 = new TextEncoder();
const now = () => Math.floor(Date.now() / 1000);
const randomHex = (bytes: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
async function digest(value: string): Promise<string> {
  return hex(
    new Uint8Array(await crypto.subtle.digest("SHA-256", utf8.encode(value))),
  );
}
function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++)
    difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}
async function pbkdf2(
  password: string,
  salt: Uint8Array<ArrayBuffer>,
  iterations: number,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    utf8.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  return hex(
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "PBKDF2", hash: "SHA-256", salt, iterations },
        key,
        256,
      ),
    ),
  );
}
async function passwordHash(password: string): Promise<string> {
  if (password.length < 8 || password.length > 1024)
    throw new Error(t("msg.passwordLength"));
  const salt = crypto.getRandomValues(new Uint8Array(16));
  // Workers WebCrypto caps PBKDF2 at 100,000 iterations. Use the same
  // password-hash format in both Node and Worker deployments.
  return `pbkdf2_sha256$100000$${hex(salt)}$${await pbkdf2(password, salt, 100000)}`;
}
async function passwordMatches(
  password: string,
  encoded: string | null,
): Promise<boolean> {
  if (!encoded || password.length > 1024) return false;
  const [algorithm, count, salt, expected] = encoded.split("$");
  const iterations = Number(count);
  if (
    algorithm !== "pbkdf2_sha256" ||
    !Number.isInteger(iterations) ||
    iterations < 100000 ||
    iterations > 1000000 ||
    !/^[0-9a-f]{32}$/i.test(salt) ||
    !/^[0-9a-f]{64}$/i.test(expected)
  )
    return false;
  const bytes = Uint8Array.from(salt.match(/../g)!, (part) =>
    parseInt(part, 16),
  );
  return equal(
    await pbkdf2(password, bytes, iterations),
    expected.toLowerCase(),
  );
}
async function one<T extends Row>(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<T | null> {
  return db
    .prepare(sql)
    .bind(...args)
    .first<T>();
}
async function rows<T extends Row>(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<T[]> {
  return (
    await db
      .prepare(sql)
      .bind(...args)
      .all<T>()
  ).results;
}
async function run(
  db: D1Database,
  sql: string,
  ...args: Value[]
): Promise<D1Result> {
  return db
    .prepare(sql)
    .bind(...args)
    .run();
}
async function setting(db: D1Database, key: string): Promise<string | null> {
  return (
    (
      await one<{ value: string }>(
        db,
        "SELECT value FROM settings WHERE key=?",
        key,
      )
    )?.value ?? null
  );
}
const saveSetting = (db: D1Database, key: string, value: string) =>
  db
    .prepare(
      "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(key, value);
function html(body: string, status = 200, cookie?: string): Response {
  const headers = new Headers({
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy":
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; manifest-src 'self'; worker-src 'self'",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(body, { status, headers });
}
function json(body: unknown, status = 200): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
function redirect(path: string, notice = "", cookie?: string): Response {
  const url = new URL(path, "https://local.invalid");
  if (notice) url.searchParams.set("notice", notice.slice(0, 250));
  const headers = new Headers({
    Location: url.pathname + url.search + url.hash,
    "Cache-Control": "no-store",
  });
  if (cookie) headers.set("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}
function cookieValue(request: Request): string | null {
  return (
    /(?:^|;\s*)yow_session=([a-f0-9]{64})(?:;|$)/.exec(
      request.headers.get("Cookie") ?? "",
    )?.[1] ?? null
  );
}
type BrowserSession = {
  token_hash: string;
  csrf: string;
  /** 1 signed in, 2 first-run bootstrap step, 0 anonymous. */
  is_admin: number;
  auth_version: number;
  expires_at: number;
  account_id?: number | null;
  auth_method?: string | null;
};
/** True when the password sign-in (and /setup) is available. */
const passwordLoginEnabled = (oidc?: OidcConfig) => !oidc || oidc.localLogin;
async function browserSession(
  db: D1Database,
  request: Request,
): Promise<{ row: BrowserSession; cookie?: string }> {
  const token = cookieValue(request);
  if (token) {
    const found = await one<BrowserSession>(
      db,
      "SELECT * FROM admin_sessions WHERE token_hash=? AND expires_at>?",
      await digest(token),
      now(),
    );
    if (found) return { row: found };
  }
  const fresh = randomHex(32);
  const row = {
    token_hash: await digest(fresh),
    csrf: randomHex(24),
    is_admin: 0,
    auth_version: 0,
    expires_at: now() + 86400,
  };
  await db.batch([
    db.prepare("DELETE FROM admin_sessions WHERE expires_at<=?").bind(now()),
    db
      .prepare(
        "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at) VALUES(?,?,?,?,?)",
      )
      .bind(
        row.token_hash,
        row.csrf,
        row.is_admin,
        row.auth_version,
        row.expires_at,
      ),
  ]);
  return {
    row,
    cookie: `${SESSION_COOKIE}=${fresh}; HttpOnly; ${new URL(request.url).protocol === "https:" ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=86400`,
  };
}
/**
 * The signed-in account of a session, read live from `accounts` (disabled
 * accounts and revoked admin rights apply immediately). Password sessions
 * belong to account 1 and stop working once OIDC replaces the password login.
 */
async function authenticated(
  db: D1Database,
  session: BrowserSession,
  oidc?: OidcConfig,
): Promise<Principal | null> {
  if (
    session.is_admin !== 1 ||
    session.auth_version !== Number((await setting(db, "auth_version")) ?? "0")
  )
    return null;
  const method = session.auth_method ?? "password";
  if (method === "password" && !passwordLoginEnabled(oidc)) return null;
  if (method === "oidc" && !oidc) return null;
  return loadPrincipal(
    db,
    method === "password" ? LEGACY_ACCOUNT : (session.account_id ?? null),
  );
}
async function rotateSession(
  db: D1Database,
  old: BrowserSession,
  accountId: number | null,
  secure: boolean,
  method: "password" | "oidc" = "password",
): Promise<string> {
  const token = randomHex(32);
  const authVersion = accountId
    ? Number((await setting(db, "auth_version")) ?? "0")
    : 0;
  await db.batch([
    db
      .prepare("DELETE FROM admin_sessions WHERE token_hash=?")
      .bind(old.token_hash),
    db
      .prepare(
        "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at,account_id,auth_method) VALUES(?,?,?,?,?,?,?)",
      )
      .bind(
        await digest(token),
        randomHex(24),
        accountId ? 1 : 0,
        authVersion,
        now() + 7 * 86400,
        accountId,
        accountId ? method : null,
      ),
  ]);
  return `${SESSION_COOKIE}=${token}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=${7 * 86400}`;
}
function formText(form: FormData, key: string): string {
  const value = form.get(key);
  return typeof value === "string" ? value : "";
}
function formInteger(form: FormData, key: string, fallback?: number): number {
  const raw = formText(form, key);
  const value = raw === "" && fallback !== undefined ? fallback : Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`Invalid ${key}`);
  return value;
}
function formNumber(form: FormData, key: string): number {
  const value = Number(formText(form, key));
  if (!Number.isFinite(value)) throw new Error(`Invalid ${key}`);
  return value;
}
function canonicalMac(value: string): string {
  if (!MAC.test(value.trim())) throw new Error(t("msg.invalidMac"));
  return value.replace(/[:-]/g, "").toUpperCase();
}
function parseJson(value: string): any {
  return JSON.parse(value);
}
function dateAge(value: string): number {
  const date = new Date(`${value}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(value) ||
    !Number.isFinite(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== value ||
    date.valueOf() > Date.now()
  ) {
    throw new Error(t("msg.invalidBirthDate"));
  }
  return (
    Math.round(((Date.now() - date.valueOf()) / 86400000 / 365.2425) * 10) / 10
  );
}
const readingOrder =
  "CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END DESC,r.id DESC";
const READINGS_PAGE_SIZE = 50;
const USER_READINGS_PAGE_SIZE = 100;
const READING_TIME =
  "(CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END)";
/**
 * Keyset page over readings, newest first (`readingOrder`): `before=<id>` returns the rows after that reading
 * (older), `after=<id>` the rows before it (newer). Ties on time break on id, so no row is skipped or repeated.
 */
async function readingsKeyset(
  db: D1Database,
  url: URL,
  size: number,
  select: string,
  where: string,
  args: (string | number)[],
): Promise<{ rows: Row[]; hasOlder: boolean; hasNewer: boolean }> {
  const idParam = (name: string) => {
    const v = url.searchParams.get(name);
    return v && /^\d{1,15}$/.test(v) ? Number(v) : null;
  };
  const before = idParam("before");
  const after = before === null ? idParam("after") : null;
  const cursorId = before ?? after;
  const cursor =
    cursorId === null
      ? null
      : await one(
          db,
          "SELECT (CASE WHEN time_quality='trusted' THEN meastime ELSE first_received_at END) AS t FROM readings WHERE id=?",
          cursorId,
        );
  const olderThan = cursor && before !== null;
  const newerThan = cursor && after !== null;
  const found = await rows(
    db,
    `${select} WHERE ${where}${
      olderThan
        ? ` AND (${READING_TIME}<? OR (${READING_TIME}=? AND r.id<?))`
        : newerThan
          ? ` AND (${READING_TIME}>? OR (${READING_TIME}=? AND r.id>?))`
          : ""
    } ORDER BY ${newerThan ? READING_TIME + " ASC,r.id ASC" : readingOrder} LIMIT ?`,
    ...args,
    ...(cursor ? [Number(cursor.t), Number(cursor.t), cursorId!] : []),
    size + 1,
  );
  const more = found.length > size;
  const page = found.slice(0, size);
  if (newerThan) page.reverse();
  return {
    rows: page,
    hasOlder: newerThan ? true : more,
    hasNewer: newerThan ? more : !!olderThan,
  };
}
function safeError(error: unknown): string {
  return error instanceof Error
    ? error.message.slice(0, 180)
    : t("msg.requestFailed");
}

async function activeMembers(db: D1Database, scaleId: number): Promise<Row[]> {
  return rows(
    db,
    "SELECT u.* FROM scale_users su JOIN users u ON u.id=su.user_id WHERE su.scale_id=? AND u.active=1 ORDER BY su.rank,u.id",
    scaleId,
  );
}
function safeRoster(scale: Row, users: Row[]): void {
  if (!scale.roster_snapshot || users.length < 1)
    throw new Error("Roster baseline or users missing");
  const baseline = parseJson(scale.roster_snapshot);
  if (
    !Array.isArray(baseline) ||
    new Set(baseline.map((item: Row) => item.id)).size !== baseline.length
  )
    throw new Error("Invalid roster baseline");
  for (const user of users)
    if (!baseline.some((item: Row) => item.id === user.id))
      throw new Error("User absent from roster baseline");
}
function validatedFixture(raw: string, endpoint: string): string | null {
  if (!raw.trim()) return null;
  const parsed = parseJson(raw);
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.status !== 0 ||
    !("body" in parsed)
  )
    throw new Error("Fixture must have status 0 and body");
  if (endpoint === "summary") {
    if (!Array.isArray(parsed.body))
      throw new Error("Summary body must be an array");
    for (const item of parsed.body) {
      const day = item?.t36?.d;
      if (
        day !== undefined &&
        (typeof day !== "string" || !/^\d{4}-\d{1,2}-\d{1,2}$/.test(day))
      )
        throw new Error("Invalid summary date");
    }
  }
  if (
    endpoint === "weather" &&
    (!Array.isArray(parsed.body?.series) || parsed.body.series.length > 8)
  )
    throw new Error("Invalid weather series");
  const compact = JSON.stringify(parsed);
  if (utf8.encode(compact).length > 16000)
    throw new Error("Fixture exceeds 16 KB");
  return compact;
}
function validatedRoster(raw: string): string | null {
  if (!raw.trim()) return null;
  const parsed = parseJson(raw);
  const required = [
    "id",
    "sn",
    "ht",
    "agt",
    "sx",
    "wt",
    "cr",
    "fm",
    "att",
    "cs",
    "ptf",
    "bd",
  ];
  if (
    !Array.isArray(parsed) ||
    parsed.length < 1 ||
    parsed.length > 8 ||
    new Set(parsed.map((item: Row) => item.id)).size !== parsed.length
  )
    throw new Error("Invalid roster baseline");
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== "object" ||
      required.some((key) => !(key in item)) ||
      !Number.isInteger(item.id) ||
      item.id < 1 ||
      item.id > 2147483647 ||
      typeof item.cs !== "string" ||
      utf8.encode(item.cs).length >= 32
    )
      throw new Error("Invalid roster record");
  }
  return JSON.stringify(parsed);
}

function parseDeviceRecord(raw: string): Row {
  if (utf8.encode(raw).length < 1 || utf8.encode(raw).length > 4096)
    throw new Error("Device record must be at most 4 KB");
  const record = parseJson(raw);
  // Early WS-50 bridges exported the product name as the model code.
  if (record.model === "WS50") record.model = "WBS02";
  const model = scaleModel(record.model);
  if (
    !model ||
    record.format !== model.exportFormat ||
    typeof record.name !== "string" ||
    !new RegExp(model.namePattern, "i").test(record.name)
  )
    throw new Error("Unsupported device enrollment record");
  record.mac = canonicalMac(record.mac);
  if (!/^[a-f0-9]{16}$/i.test(record.session_secret ?? ""))
    throw new Error("Invalid device secret");
  for (const key of [
    "hardware_version",
    "bootloader_version",
    "firmware_version",
    "rescue_version",
    "captured_at",
  ]) {
    if (
      !Number.isInteger(record[key]) ||
      record[key] < 0 ||
      record[key] > 0xffffffff
    )
      throw new Error(`Invalid device ${key}`);
  }
  if (record.captured_at < 1 || record.captured_at > now() + 300)
    throw new Error("Invalid device capture time");
  if (
    model.transport === "ble" &&
    (record.hardware_version !== 0xffffff ||
      record.bootloader_version !== model.bootloader ||
      !model.enrolledFirmware.includes(record.firmware_version))
  ) {
    throw new Error(
      `BLE identity is outside the reviewed ${record.model} profile`,
    );
  }
  if (
    model.transport === "classic" &&
    (record.bootloader_version !== model.bootloader ||
      !model.enrolledFirmware.includes(record.firmware_version))
  ) {
    throw new Error(
      `Classic identity is outside the reviewed ${model.label} profile`,
    );
  }
  if (
    record.wifi_ssid != null &&
    (typeof record.wifi_ssid !== "string" ||
      utf8.encode(record.wifi_ssid).length > 32)
  )
    throw new Error("Invalid Wi‑Fi SSID");
  if (record.owner_host != null) {
    if (
      typeof record.owner_host !== "string" ||
      !new RegExp(
        `^[a-z0-9.-]{1,${model.hostnameLimit}}$`,
        model.transport === "classic" ? "" : "i",
      ).test(record.owner_host) ||
      (model.transport === "classic"
        ? record.owner_transport !== "http" ||
          !model.ownerFirmware.includes(record.firmware_version)
        : !["http", "https"].includes(record.owner_transport))
    )
      throw new Error("Invalid owner target");
  } else if (record.owner_transport != null)
    throw new Error("Owner transport requires a host");
  return record;
}

type Capture = {
  format: string;
  mac: string;
  ctp?: Row;
  ind?: Row;
  sp?: { users: Row[] };
  screen_response?: Row;
  summary_response?: Row;
  weather_response?: Row;
};
function parseCapture(raw: string): Capture {
  if (utf8.encode(raw).length > 128000)
    throw new Error("Capture exceeds 128 KB");
  const capture = parseJson(raw) as Capture;
  if (!capture || capture.format !== "WBS06-Withings-readonly-baseline-v1")
    throw new Error("Unexpected capture format");
  capture.mac = canonicalMac(capture.mac);
  if (
    !capture.sp ||
    !Array.isArray(capture.sp.users) ||
    capture.sp.users.length < 1 ||
    capture.sp.users.length > 8
  )
    throw new Error("Capture has no valid roster");
  const ids = new Set<number>();
  for (const user of capture.sp.users) {
    if (
      !Number.isInteger(user.id) ||
      user.id < 1 ||
      user.id > 2147483647 ||
      ids.has(user.id) ||
      typeof user.sn !== "string" ||
      !SHORT.test(user.sn) ||
      ![0, 1].includes(user.sx) ||
      ![user.ht, user.agt, user.wt].every(
        (value) => typeof value === "number" && Number.isFinite(value),
      ) ||
      user.ht < 0.8 ||
      user.ht > 2.5 ||
      user.agt < 1 ||
      user.agt > 120 ||
      user.wt < 2 ||
      user.wt > 500
    ) {
      throw new Error("Capture contains an invalid user");
    }
    ids.add(user.id);
  }
  return capture;
}
async function reviewedCapture(
  db: D1Database,
  scaleId: number,
): Promise<{ digest: string; capture: Capture } | null> {
  const row = await one<{ digest: string; document: string }>(
    db,
    "SELECT digest,document FROM reviewed_captures WHERE scale_id=?",
    scaleId,
  );
  if (!row) return null;
  const capture = parseCapture(row.document);
  return { digest: row.digest, capture };
}
async function stageCapture(
  db: D1Database,
  scaleId: number,
  raw: string,
): Promise<void> {
  const scale = await one(db, "SELECT id,mac FROM scales WHERE id=?", scaleId);
  if (!scale) throw new Error(t("msg.chooseKnownScale"));
  const capture = parseCapture(raw);
  if (capture.mac !== scale.mac)
    throw new Error("Capture belongs to a different scale");
  await run(
    db,
    "INSERT INTO reviewed_captures(scale_id,digest,document,captured_at) VALUES(?,?,?,?) ON CONFLICT(scale_id) DO UPDATE SET digest=excluded.digest,document=excluded.document,captured_at=excluded.captured_at",
    scale.id,
    await digest(raw),
    raw,
    now(),
  );
}
async function importCaptureUsers(
  db: D1Database,
  scale: Row,
  stored: { digest: string; capture: Capture },
  importSettings: boolean,
  timeZone: string | null,
  selected: Set<number> | undefined,
  accountId: number,
): Promise<void> {
  const roster = stored.capture.sp!.users;
  const existing = await rows(db, "SELECT id,name,short_name,sex FROM users");
  const byId = new Map(existing.map((u) => [u.id, u]));
  const old = scale.roster_snapshot ? parseJson(scale.roster_snapshot) : [];
  if (!Array.isArray(old)) throw new Error("Saved roster is malformed");
  const currentIds = new Set(roster.map((u) => u.id));
  if (old.some((u: Row) => !currentIds.has(u.id)))
    throw new Error("Capture removes existing roster users; review separately");
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
      )
      .bind(JSON.stringify(roster), scale.id),
  ];
  for (const [index, user] of roster.entries()) {
    const prior = byId.get(user.id);
    if (!prior && selected && !selected.has(user.id)) continue;
    if (!prior)
      statements.push(
        db
          .prepare(
            "INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(?,?,?,?,?,?,?,?,?)",
          )
          .bind(
            user.id,
            String(user.fn || user.sn)
              .trim()
              .slice(0, 100),
            user.sn,
            Math.round(user.ht * 100),
            user.agt,
            user.sx,
            user.wt,
            now(),
            accountId,
          ),
      );
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO scale_users(scale_id,user_id,rank) VALUES(?,?,?)",
        )
        .bind(scale.id, user.id, index + 1),
    );
  }
  if (importSettings && scale.model === "WBS06") {
    if (
      scale.settings_ready ||
      scale.screen_response ||
      scale.summary_response ||
      scale.roster_enabled
    ) {
      throw new Error(
        "Scale settings are already active; review changes in Device Config",
      );
    }
    const { values } = captureSettings(stored.capture);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    ) {
      throw new Error(
        "Captured feature mask differs from authenticated scale request",
      );
    }
    if (timeZone) {
      if (timeZone.length > 100 || /^[./]/.test(timeZone))
        throw new Error("Invalid IANA time zone");
      zoneTriplet(timeZone);
    }
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,time_zone=?,settings_ready=1 WHERE id=? AND settings_ready=0 AND screen_response IS NULL AND summary_response IS NULL AND roster_enabled=0",
        )
        .bind(...values, timeZone, scale.id),
    );
  }
  await db.batch(statements);
}
function captureSettings(
  capture: Capture,
  requireFixtures = true,
): { values: Value[] } {
  const ctp = capture.ctp,
    ind = capture.ind;
  if (!ctp || !ind) throw new Error("Capture has no time or device settings");
  const integer = (
    value: unknown,
    lo: number,
    hi: number,
    key: string,
  ): number => {
    if (!Number.isInteger(value) || Number(value) < lo || Number(value) > hi)
      throw new Error(`Invalid ${key}`);
    return Number(value);
  };
  const goff = integer(ctp.goff, -86400, 86400, "ctp.goff");
  const dst = integer(ctp.dst, -(2 ** 31), 2 ** 31 - 1, "ctp.dst");
  const ngoff = integer(ctp.ngoff, -86400, 86400, "ctp.ngoff");
  const fm = integer(ind.fm, 0, 2147483647, "ind.fm");
  const ws = integer(ind.ws, 0, 1, "ind.ws");
  if (ws !== 0)
    throw new Error("Captured routing selector points to a Withings beta host");
  const tmp = integer(ind.tmp, 0, 255, "ind.tmp");
  const weight = integer(ind.w, 0, 255, "ind.w");
  const screen = capture.screen_response
    ? validatedFixture(JSON.stringify(capture.screen_response), "screen")
    : null;
  const summary = capture.summary_response
    ? validatedFixture(JSON.stringify(capture.summary_response), "summary")
    : null;
  const weather = capture.weather_response
    ? validatedFixture(JSON.stringify(capture.weather_response), "weather")
    : null;
  if (requireFixtures && (!screen || !summary))
    throw new Error("Capture lacks display responses");
  return {
    values: [
      goff,
      dst,
      ngoff,
      fm,
      0,
      ws,
      tmp,
      weight,
      screen,
      summary,
      weather,
    ],
  };
}

async function updateMemberships(
  db: D1Database,
  userId: number,
  requested: number[],
): Promise<D1PreparedStatement[]> {
  if (requested.length !== new Set(requested).size)
    throw new Error("Duplicate scale selection");
  const available = await rows<{ id: number }>(db, "SELECT id FROM scales");
  if (requested.some((id) => !available.some((scale) => scale.id === id)))
    throw new Error("Unknown scale");
  for (const id of requested) {
    const count = await one<{ count: number }>(
      db,
      "SELECT COUNT(*) AS count FROM scale_users su JOIN users u ON u.id=su.user_id WHERE su.scale_id=? AND su.user_id<>? AND u.active=1",
      id,
      userId,
    );
    if ((count?.count ?? 0) >= 8)
      throw new Error("A scale can have at most eight users");
  }
  const current = await rows<{ scale_id: number }>(
    db,
    "SELECT scale_id FROM scale_users WHERE user_id=?",
    userId,
  );
  const currentIds = new Set(current.map((item) => item.scale_id));
  const statements: D1PreparedStatement[] = [];
  for (const id of currentIds)
    if (!requested.includes(id))
      statements.push(
        db
          .prepare("DELETE FROM scale_users WHERE scale_id=? AND user_id=?")
          .bind(id, userId),
      );
  for (const id of requested)
    if (!currentIds.has(id))
      statements.push(
        db
          .prepare(
            "INSERT INTO scale_users(scale_id,user_id,rank) VALUES(?,?,(SELECT COALESCE(MAX(rank),0)+1 FROM scale_users WHERE scale_id=?))",
          )
          .bind(id, userId, id),
      );
  return statements;
}
/** Statements storing the screen choices submitted with the user form, for
 * the scales the person stays on. */
async function screenChoiceUpdates(
  db: D1Database,
  userId: number,
  form: FormData,
  scales: number[],
): Promise<D1PreparedStatement[]> {
  const statements: D1PreparedStatement[] = [];
  for (const scaleId of new Set(form.getAll("screens_scale").map(Number))) {
    if (!scales.includes(scaleId)) continue;
    const scale = await one(db, "SELECT * FROM scales WHERE id=?", scaleId);
    const current =
      scale && (await screenChoices({ DB: db }, scale as any)).get(userId);
    // The form was built from a list that is gone by now.
    if (!current) throw new Error(t("users.screensInvalid"));
    statements.push(
      db
        .prepare(
          "UPDATE scale_users SET screens=? WHERE scale_id=? AND user_id=?",
        )
        .bind(
          chosenScreens(
            current.base,
            form.getAll(`screens_${scaleId}`).map(Number),
            current.offer,
          ),
          scaleId,
          userId,
        ),
    );
  }
  return statements;
}
/** People a Withings import lists as athletes, with the scales it was for. */
async function importedAthletes(
  db: D1Database,
): Promise<Map<number, number[]>> {
  const athletes = new Map<number, number[]>();
  for (const scale of await rows(
    db,
    "SELECT id,model,roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
  )) {
    const model = scaleModel(scale.model);
    // A scale with local users ignores a stored import.
    if (!model?.bodyTypes || model.localRoster) continue;
    const entries = parseJson(scale.roster_snapshot);
    for (const entry of Array.isArray(entries) ? entries : [])
      if (bodyTypeOf(entry?.fm) === "athlete")
        athletes.set(Number(entry.id), [
          ...(athletes.get(Number(entry.id)) ?? []),
          scale.id,
        ]);
  }
  return athletes;
}
/** People with the body type to show: their own choice, else athlete when a
 * scale they are on imported them as one. */
async function withBodyTypes(
  db: D1Database,
  users: Row[],
  memberships: Map<number, Set<number>>,
): Promise<Row[]> {
  const athletes = await importedAthletes(db);
  return users.map((user) => ({
    ...user,
    body_type:
      user.body_type ??
      (athletes.get(user.id)?.some((id) => memberships.get(user.id)?.has(id))
        ? "athlete"
        : "standard"),
  }));
}
/** Statement storing the submitted body type. None when the form left the field
 * out because no scale uses it, or for a standard that nothing contradicts: any
 * other imported value then stays as it is. */
async function bodyTypeUpdate(
  db: D1Database,
  userId: number,
  form: FormData,
): Promise<D1PreparedStatement[]> {
  if (!form.has("body_type")) return [];
  const type = formText(form, "body_type");
  if (!isBodyType(type)) throw new Error(t("msg.invalidProfile"));
  if (type === "standard" && !(await importedAthletes(db)).has(userId)) {
    const user = await one(db, "SELECT body_type FROM users WHERE id=?", userId);
    if (!user?.body_type) return [];
  }
  return [
    db.prepare("UPDATE users SET body_type=? WHERE id=?").bind(type, userId),
  ];
}
function parsedUser(form: FormData): {
  name: string;
  short: string;
  height: number;
  age: number;
  dob: string | null;
  sex: number;
  weight: number;
  scales: number[];
} {
  const name = formText(form, "name").trim();
  const short = formText(form, "short_name").trim().toUpperCase();
  const height = Math.round(formNumber(form, "height_cm"));
  const dob = formText(form, "birth_date") || null;
  const age = dob ? dateAge(dob) : formNumber(form, "age_years");
  const sex = formInteger(form, "sex");
  const weight = formNumber(form, "reference_weight_kg");
  const scales = form.getAll("scales").map((value) => Number(value));
  if (
    !name ||
    name.length > 100 ||
    !SHORT.test(short) ||
    height < 80 ||
    height > 250 ||
    age < 1 ||
    age > 120 ||
    ![0, 1].includes(sex) ||
    weight < 2 ||
    weight > 500 ||
    scales.some((id) => !Number.isInteger(id) || id < 1)
  )
    throw new Error(t("msg.invalidProfile"));
  return { name, short, height, age, dob, sex, weight, scales };
}

async function createUser(
  db: D1Database,
  user: ReturnType<typeof parsedUser>,
  accountId: number,
  form?: FormData,
): Promise<number> {
  const highest = await one<{ id: number }>(
    db,
    "SELECT COALESCE(MAX(id),0)+1 AS id FROM users",
  );
  const id = Math.max(
    highest?.id ?? 1,
    Number((await setting(db, "next_local_user_id")) ?? "1"),
  );
  if (id > 2147483647) throw new Error("No user IDs remain");
  const memberships = await updateMemberships(db, id, user.scales);
  await db.batch([
    db
      .prepare(
        "INSERT INTO users(id,name,short_name,height_cm,age_years,birth_date,sex,reference_weight_kg,created_at,account_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
      )
      .bind(
        id,
        user.name,
        user.short,
        user.height,
        user.age,
        user.dob,
        user.sex,
        user.weight,
        now(),
        accountId,
      ),
    ...(form ? await bodyTypeUpdate(db, id, form) : []),
    ...memberships,
    saveSetting(db, "next_local_user_id", String(id + 1)),
  ]);
  return id;
}

// Failed attempts only: ordinary household polling never consumes this budget.
async function authLimit(
  db: D1Database,
  request: Request,
  purpose: string,
  failed?: boolean,
): Promise<boolean> {
  const ip =
    request.headers.get("X-YOW-Peer-IP") ??
    request.headers.get("CF-Connecting-IP") ??
    "unknown";
  const key = await digest(`${purpose}:${ip}`),
    timestamp = now(),
    cutoff = timestamp - 600;
  if (failed === false) {
    await run(db, "DELETE FROM browser_auth_limits WHERE key=?", key);
    return false;
  }
  if (failed === true) {
    await db.batch([
      db
        .prepare("DELETE FROM browser_auth_limits WHERE window_start<?")
        .bind(cutoff),
      db
        .prepare(
          "INSERT INTO browser_auth_limits(key,window_start,attempts) VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET attempts=CASE WHEN window_start<? THEN 1 ELSE attempts+1 END,window_start=CASE WHEN window_start<? THEN excluded.window_start ELSE window_start END",
        )
        .bind(key, timestamp, cutoff, cutoff),
    ]);
  }
  const row = await one(
    db,
    "SELECT attempts FROM browser_auth_limits WHERE key=? AND window_start>=?",
    key,
    cutoff,
  );
  return (row?.attempts ?? 0) >= 20;
}
/**
 * Sync API caller (Basic auth, user `reader`). The password is either a
 * personal API token (`yos_…`, the account's profiles and those shared with
 * it) or the household Sync API password, which predates accounts and reaches
 * only the profiles of the legacy account 1.
 */
async function syncCaller(
  db: D1Database,
  request: Request,
  legacyAllowed: boolean,
): Promise<Principal | null> {
  if (await authLimit(db, request, "sync")) return null;
  const authorization = request.headers.get("Authorization") ?? "";
  let caller: Principal | null = null;
  if (/^Basic /i.test(authorization)) {
    try {
      const decoded = atob(authorization.slice(6));
      const colon = decoded.indexOf(":");
      const secret = decoded.slice(colon + 1);
      if (colon > 0 && decoded.slice(0, colon) === "reader") {
        if (secret.startsWith("yos_")) {
          const token = await one<{ id: number; account_id: number | null }>(
            db,
            "SELECT id,account_id FROM api_tokens WHERE token_hash=? AND revoked_at IS NULL",
            await sha256Hex(secret),
          );
          caller = token ? await loadPrincipal(db, token.account_id) : null;
          if (caller) await run(db, "UPDATE api_tokens SET last_used_at=? WHERE id=?", now(), token!.id);
        } else if (legacyAllowed) {
          const separate =
            (await setting(db, "sync_password_mode")) === "separate" ||
            ((await setting(db, "sync_password_mode")) === null &&
              !!(await setting(db, "api_password")));
          const encoded = await setting(
            db,
            separate ? "api_password" : "admin_password",
          );
          if (await passwordMatches(secret, encoded)) {
            const legacy = await loadPrincipal(db, LEGACY_ACCOUNT);
            caller = legacy && { accountId: legacy.accountId, isAdmin: false };
          }
        }
      }
    } catch {
      /* Invalid base64 is unauthenticated. */
    }
  }
  await authLimit(db, request, "sync", caller === null ? true : false);
  return caller;
}
function readingsUnauthorized(): Response {
  return Response.json(
    { error: "readings API password required" },
    {
      status: 401,
      headers: {
        "WWW-Authenticate": 'Basic realm="WBS06 readings"',
        "Cache-Control": "no-store",
      },
    },
  );
}
/** Ids and short names resolve among the profiles the caller may read (write: own only). */
async function resolveApiUser(
  db: D1Database,
  caller: Principal,
  userRef: string,
  mode: "read" | "write" = "read",
): Promise<{ id: number; name: string } | Response> {
  const allowed = mode === "write" ? ownProfilesSql(caller) : visibleProfilesSql(caller);
  if (/^\d+$/.test(userRef)) {
    const id = Number(userRef);
    if (!Number.isSafeInteger(id) || id < 1 || id > 2147483647)
      return json({ error: "Unknown user" }, 404);
    return (
      (await one<{ id: number; name: string }>(
        db,
        `SELECT id,name FROM users WHERE id=? AND id IN ${allowed}`,
        id,
      )) ?? json({ error: "Unknown user" }, 404)
    );
  }
  const matches = await rows<{ id: number; name: string }>(
    db,
    `SELECT id,name FROM users WHERE UPPER(short_name)=? AND active=1 AND id IN ${allowed} ORDER BY id LIMIT 2`,
    userRef.toUpperCase(),
  );
  if (matches.length > 1)
    return json(
      { error: "ambiguous short name; use the numeric user ID" },
      409,
    );
  return matches[0] ?? json({ error: "Unknown user" }, 404);
}
async function readingsApi(
  db: D1Database,
  request: Request,
  url: URL,
  userRef: string,
  includeMetrics: boolean,
  legacyAllowed: boolean,
): Promise<Response> {
  const caller = await syncCaller(db, request, legacyAllowed);
  if (!caller) return readingsUnauthorized();
  const user = await resolveApiUser(db, caller, userRef);
  if (user instanceof Response) return user;
  const userId = user.id;
  const limit = Number(url.searchParams.get("limit") ?? "100");
  const before = Number(
    url.searchParams.get("before") ?? String(Number.MAX_SAFE_INTEGER),
  );
  if (
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 1000 ||
    !Number.isSafeInteger(before) ||
    before < 0
  )
    return json({ error: "invalid pagination" }, 400);
  const since = url.searchParams.get("since") ?? "1970-01-01",
    date = new Date(`${since}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !Number.isFinite(date.valueOf()) ||
    date.toISOString().slice(0, 10) !== since
  )
    return json({ error: "invalid since date" }, 400);
  const cursor = url.searchParams.get("cursor");
  const parts = cursor?.match(/^(\d+):(\d+)$/);
  if (
    cursor &&
    (!parts || !parts.slice(1).every((v) => Number.isSafeInteger(Number(v))))
  )
    return json({ error: "invalid cursor" }, 400);
  const cursorTime = parts ? Number(parts[1]) : Number.MAX_SAFE_INTEGER;
  const cursorId = parts ? Number(parts[2]) : Number.MAX_SAFE_INTEGER;
  const ordering =
    "(CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END)";
  const matches = await rows(
    db,
    `SELECT r.*,s.label AS scale_label,h.synced_at AS health_sync_acknowledged_at
    FROM readings r JOIN scales s ON s.id=r.scale_id
    LEFT JOIN health_sync_receipts h ON h.reading_id=r.id AND h.user_id=r.user_id
    WHERE r.user_id=? ${includeMetrics ? "" : "AND r.weight_value IS NOT NULL"} AND ${ordering}<?
    AND ${ordering}>=? AND (${ordering}<? OR (${ordering}=? AND r.id<?))
    ORDER BY ${readingOrder} LIMIT ?`,
    userId,
    before,
    Math.floor(date.valueOf() / 1000),
    cursorTime,
    cursorTime,
    cursorId,
    limit + (includeMetrics ? 1 : 0),
  );
  const page = matches.slice(0, limit);
  const last = page.at(-1);
  return json({
    user,
    ...(includeMetrics
      ? {
          available_metrics: await observedMetrics(db, userId),
          next_cursor:
            matches.length > limit && last
              ? `${last.time_quality === "trusted" ? last.meastime : last.first_received_at}:${last.id}`
              : null,
        }
      : {}),
    readings: page.map((r) => ({
      id: r.id,
      scale: r.scale_label,
      meastime: r.meastime,
      timestamp:
        r.time_quality === "trusted"
          ? new Date(r.meastime * 1000).toISOString()
          : null,
      time_quality: r.time_quality,
      received_at: new Date(r.first_received_at * 1000).toISOString(),
      ordering_time:
        r.time_quality === "trusted" ? r.meastime : r.first_received_at,
      weight_kg:
        r.weight_value === null
          ? null
          : metricValue(Number(r.weight_value), Number(r.weight_unit)),
      ...(includeMetrics
        ? {
            metrics: namedMetrics(r),
            measures: storedMeasures(r),
            group: r.group_json
              ? JSON.parse(r.group_json)
              : { meastime: r.meastime, measures: storedMeasures(r) },
          }
        : {}),
      value: r.weight_value,
      unit: r.weight_unit,
      attribution: r.attribution,
      candidate_ids: parseJson(r.candidate_ids),
      health_sync_acknowledged_at: r.health_sync_acknowledged_at
        ? new Date(Number(r.health_sync_acknowledged_at) * 1000).toISOString()
        : null,
    })),
  });
}

async function healthSyncApi(
  db: D1Database,
  request: Request,
  url: URL,
  userRef: string,
  operation: string,
  legacyAllowed: boolean,
): Promise<Response> {
  const caller = await syncCaller(db, request, legacyAllowed);
  if (!caller) return readingsUnauthorized();
  // Acknowledging writes a receipt: only for own profiles.
  const user = await resolveApiUser(db, caller, userRef, operation === "ack" ? "write" : "read");
  if (user instanceof Response) return user;
  const userId = user.id;
  if (operation === "ack") {
    const readingId = Number(url.searchParams.get("reading_id"));
    if (!Number.isSafeInteger(readingId) || readingId < 1)
      return json({ error: "invalid reading_id" }, 400);
    const reading = await one<{ id: number }>(
      db,
      "SELECT id FROM readings WHERE id=? AND user_id=? AND weight_value IS NOT NULL",
      readingId,
      userId,
    );
    if (!reading) return json({ error: "Unknown reading" }, 404);
    await run(
      db,
      "INSERT OR IGNORE INTO health_sync_receipts(user_id,reading_id,synced_at) VALUES(?,?,?)",
      userId,
      readingId,
      now(),
    );
    return json({ ok: true, reading_id: readingId });
  }
  const since = url.searchParams.get("since") ?? "1970-01-01";
  const sinceDate = new Date(`${since}T00:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(since) ||
    !Number.isFinite(sinceDate.valueOf()) ||
    sinceDate.toISOString().slice(0, 10) !== since
  )
    return json({ error: "invalid since date" }, 400);
  const row = await one<Row>(
    db,
    `SELECT r.*,s.label AS scale_label FROM readings r JOIN scales s ON s.id=r.scale_id
    LEFT JOIN health_sync_receipts h ON h.user_id=? AND h.reading_id=r.id
    WHERE r.user_id=? AND r.weight_value IS NOT NULL AND h.reading_id IS NULL AND r.first_received_at>=? ORDER BY r.id ASC LIMIT 1`,
    userId,
    userId,
    Math.floor(sinceDate.valueOf() / 1000),
  );
  return json({
    user,
    reading: row
      ? {
          id: row.id,
          scale: row.scale_label,
          // Shortcuts must receive a JSON number: parsing decimal text as a
          // Health quantity depends on the phone's decimal/thousands separators.
          weight_kg: metricValue(
            Number(row.weight_value),
            Number(row.weight_unit),
          ),
          date: new Date(
            (row.time_quality === "trusted"
              ? row.meastime
              : row.first_received_at) * 1000,
          ).toISOString(),
          time_quality: row.time_quality,
        }
      : null,
  });
}

/** Apply the imported profile automatically, never copy Body display fields to WS-30. */
async function fetchAndApplyProfile(
  db: D1Database,
  scale: Row,
  fetcher: (scale: Row) => Promise<string>,
  zone: string | null,
) {
  if (scaleModel(scale.model)?.localRoster)
    throw new Error(
      `${scale.model} uses local users; choose them in Scales → Edit Settings`,
    );
  const raw = await fetcher(scale);
  const capture = parseCapture(raw),
    statements: D1PreparedStatement[] = [];
  // WBS04 builds its screen config from each user's `cs` screen IDs, so a
  // baseline without them would break every later screen request.
  if (
    scale.model === "WBS04" &&
    capture.sp!.users.some((user) => screenIds(user.cs) === null)
  )
    throw new Error("Capture is missing valid screen IDs (cs) for a user");
  await stageCapture(db, scale.id, raw);
  // Preserve an established local roster and locally edited users on refresh.
  if (!scale.roster_snapshot)
    statements.push(
      db
        .prepare("UPDATE scales SET roster_snapshot=? WHERE id=?")
        .bind(JSON.stringify(capture.sp!.users), scale.id),
    );
  if (zone) {
    zoneTriplet(zone);
    statements.push(
      db
        .prepare("UPDATE scales SET time_zone=? WHERE id=?")
        .bind(zone, scale.id),
    );
  }
  if (scale.model === "WBS06" && !scale.settings_ready) {
    const { values } = captureSettings(capture);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    )
      throw new Error(
        "Captured settings do not match this scale's reported feature mask",
      );
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        )
        .bind(...values, scale.id),
    );
  }
  if (scale.model === "WBS04" && !scale.settings_ready) {
    // Body Cardio: import the captured clock + device settings (ctp/ind) so the
    // session sends the real offsets, unit codes and feature flags — but mark
    // ready without the WBS06 screen/summary display fixtures, which Withings
    // does not supply for this model (confirmed on hardware after flashing).
    const { values } = captureSettings(capture, false);
    if (
      scale.reported_feature_mask != null &&
      scale.reported_feature_mask !== values[3]
    )
      throw new Error(
        "Captured settings do not match this scale's reported feature mask",
      );
    statements.push(
      db
        .prepare(
          "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        )
        .bind(...values, scale.id),
    );
  }
  // Existing IDs mean the same person. Associate them without replacing edits.
  for (const [rank, user] of capture.sp!.users.entries())
    statements.push(
      db
        .prepare(
          "INSERT OR IGNORE INTO scale_users(scale_id,user_id,rank) SELECT ?,id,? FROM users WHERE id=?",
        )
        .bind(scale.id, rank + 1, user.id),
    );
  if (statements.length) await db.batch(statements);
  return previewProfile(db, scale.id);
}
async function previewProfile(db: D1Database, id: number) {
  const scale = await one(db, "SELECT * FROM scales WHERE id=?", id),
    stored = await reviewedCapture(db, id);
  const known = new Set(
    (await rows(db, "SELECT id FROM users")).map((u) => u.id),
  );
  return {
    scaleId: id,
    model: scale?.model,
    settingsReady:
      !!scaleModel(scale?.model)?.classicGates || scale?.settings_ready === 1,
    digest: stored?.digest,
    users:
      stored?.capture
        .sp!.users.filter((u) => !known.has(u.id))
        .map((u) => ({
          id: u.id,
          name: u.fn || u.sn,
          shortName: u.sn,
          sex: u.sx,
          heightCm: Math.round(u.ht * 100),
          age: u.agt,
          weightKg: u.wt,
        })) ?? [],
  };
}
async function enrollDevice(
  db: D1Database,
  record: Row,
  label: string,
  zone: string | null,
): Promise<Row> {
  label =
    label.trim() ||
    `${scaleModel(record.model)?.label.replace(/ \(.*\)$/, "") ?? record.model} ${record.mac.slice(-4)}`;
  if (label.length > 80) throw new Error(t("msg.scaleLabelLong"));
  if (zone) zoneTriplet(zone);
  const existing = await one(
    db,
    "SELECT * FROM scales WHERE mac=?",
    record.mac,
  );
  if (existing && !equal(existing.secret, record.session_secret))
    throw new Error("Enrolled scale has a different secret");
  if (
    existing?.ble_captured_at &&
    record.captured_at < existing.ble_captured_at
  )
    throw new Error("Device export is older than the saved one");
  const meta: Value[] = [
    record.name,
    record.probe_identifier ?? "",
    record.hardware_version,
    record.bootloader_version,
    record.firmware_version,
    record.rescue_version,
    record.wifi_ssid ?? null,
    record.owner_host ?? null,
    record.owner_transport ?? null,
    record.captured_at,
  ];
  if (existing) {
    await run(
      db,
      "UPDATE scales SET model=?,ble_name=?,ble_probe_identifier=?,ble_hardware_version=?,ble_bootloader_version=?,ble_firmware_version=?,ble_rescue_version=?,ble_wifi_ssid=?,ble_owner_host=?,ble_owner_transport=?,ble_captured_at=?,time_zone=COALESCE(time_zone,?) WHERE id=?",
      record.model,
      ...meta,
      zone,
      existing.id,
    );
  } else
    await run(
      db,
      "INSERT INTO scales(label,model,mac,secret,ble_name,ble_probe_identifier,ble_hardware_version,ble_bootloader_version,ble_firmware_version,ble_rescue_version,ble_wifi_ssid,ble_owner_host,ble_owner_transport,ble_captured_at,time_zone,feature_mask,temp_code,weight_code) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
      label,
      record.model,
      record.mac,
      record.session_secret,
      ...meta,
      zone,
      // Body+ defaults observed in its stock v1651 vendor session: ordinary
      // features, Celsius and kilograms. No prior owner's roster is imported.
      ...(record.model === "WBS05" ? [3, 11, 1] : [0, 0, 0]),
    );
  const saved = (await one(
    db,
    "SELECT * FROM scales WHERE mac=?",
    record.mac,
  ))!;
  await firmwareObservation(
    db,
    saved.id,
    record.firmware_version,
    record.captured_at,
    "bluetooth",
  ).run();
  return saved;
}
async function queueRosterEdits(db: D1Database, userId: number) {
  for (const scale of await rows(
    db,
    "SELECT * FROM scales WHERE model IN ('WBS06','WBS04') AND settings_ready=1 AND roster_snapshot IS NOT NULL",
  )) {
    const baseline = JSON.parse(scale.roster_snapshot);
    if (!baseline.some((u: Row) => u.id === userId)) continue;
    try {
      await roster({ DB: db }, scale as any);
      await run(db, "UPDATE scales SET roster_enabled=1 WHERE id=?", scale.id);
    } catch {
      await run(db, "UPDATE scales SET roster_enabled=0 WHERE id=?", scale.id);
    }
  }
}
async function integratedApi(
  request: Request,
  env: AppEnv,
  principal: Principal,
): Promise<Response> {
  const url = new URL(request.url),
    path = url.pathname,
    db = env.DB;
  if (path === "/api/devices" && request.method === "GET")
    return json({
      devices: await rows(
        db,
        "SELECT id,model,mac,label,last_session_at,settings_ready,time_zone,firmware_version,firmware_confirmed_at,firmware_source,battery_level,battery_at FROM scales ORDER BY id",
      ),
    });
  if (path === "/api/config/time" && request.method === "GET") {
    const zone = url.searchParams.get("zone") || "UTC";
    return json({ utcSeconds: now(), ...zoneTriplet(zone) });
  }
  const status = /^\/api\/scales\/(\d+)\/connection-status$/.exec(path);
  if (status && request.method === "GET") {
    const scale = await one(
      db,
      "SELECT id,last_session_at FROM scales WHERE id=?",
      Number(status[1]),
    );
    if (!scale) return json({ error: "Unknown scale" }, 404);
    const reading = await one(
      db,
      "SELECT MAX(first_received_at) AS lastReadingAt FROM readings WHERE scale_id=?",
      scale.id,
    );
    return json({ ...scale, ...reading });
  }
  if (request.method !== "POST") return json({ error: "Not found" }, 404);
  const body = (await request.json()) as Row;
  if (path === "/api/firmware/offer") {
    if (!env.lookupFirmwareOffer)
      return json({ error: "Firmware lookup is unavailable" }, 503);
    return json(await env.lookupFirmwareOffer(body));
  }
  const observation = /^\/api\/scales\/(\d+)\/firmware-observation$/.exec(path);
  if (observation) {
    const scale = await one(
      db,
      "SELECT id,mac,model FROM scales WHERE id=?",
      Number(observation[1]),
    );
    if (!scale) return json({ error: "Unknown scale" }, 404);
    if (
      typeof body.mac !== "string" ||
      canonicalMac(body.mac) !== scale.mac ||
      body.model !== scale.model
    )
      throw new Error("Probe identity does not match the registered scale");
    const version = firmwareVersion(body.firmwareVersion);
    const observedAt =
      typeof body.observedAt === "string"
        ? Math.floor(Date.parse(body.observedAt) / 1000)
        : NaN;
    if (version === null) throw new Error("Invalid firmware version");
    await firmwareObservation(
      db,
      scale.id,
      version,
      observedAt,
      "bluetooth",
    ).run();
    return json({ saved: true });
  }
  const timezone = /^\/api\/scales\/(\d+)\/time-zone$/.exec(path);
  if (timezone) {
    if (typeof body.timeZone !== "string" || !body.timeZone)
      throw new Error("Choose a time zone");
    zoneTriplet(body.timeZone);
    const id = Number(timezone[1]);
    if (!(await one(db, "SELECT id FROM scales WHERE id=?", id)))
      return json({ error: "Unknown scale" }, 404);
    await run(
      db,
      "UPDATE scales SET time_zone=? WHERE id=?",
      body.timeZone,
      id,
    );
    return json({ saved: true, timeZone: body.timeZone });
  }
  if (path === "/api/scales/enroll") {
    const record = parseDeviceRecord(JSON.stringify(body.device));
    const zone = typeof body.timeZone === "string" ? body.timeZone : null;
    const scale = await enrollDevice(
      db,
      record,
      String(body.label ?? ""),
      zone,
    );
    if (scaleModel(scale.model)?.localRoster)
      return json({
        scaleId: scale.id,
        localRoster: true,
        message:
          "Device saved. Choose its users in Scales → Edit Settings before its first sync.",
      });
    try {
      if (!env.captureWithings) throw new Error("Withings import unavailable");
      return json(
        await fetchAndApplyProfile(db, scale, env.captureWithings, zone),
      );
    } catch {
      return json({
        ...(await previewProfile(db, scale.id)),
        migrationIncomplete: true,
        message:
          "Device saved. Withings profile import is incomplete. Use Finish Device Import to retry.",
      });
    }
  }
  const migration = /^\/api\/scales\/(\d+)\/migration$/.exec(path);
  if (migration) {
    const scale = await one(
      db,
      "SELECT * FROM scales WHERE id=?",
      Number(migration[1]),
    );
    if (!scale || !env.captureWithings)
      throw new Error("Scale or Withings import unavailable");
    return json(
      await fetchAndApplyProfile(
        db,
        scale,
        env.captureWithings,
        scale.time_zone,
      ),
    );
  }
  const confirm = /^\/api\/scales\/(\d+)\/import-users$/.exec(path);
  if (confirm) {
    const scale = await one(
      db,
      "SELECT * FROM scales WHERE id=?",
      Number(confirm[1]),
    );
    const stored = scale ? await reviewedCapture(db, scale.id) : null;
    if (!scale || !stored || body.digest !== stored.digest)
      throw new Error("Imported profile changed; fetch it again");
    if (
      !Array.isArray(body.userIds) ||
      body.userIds.some(
        (id: unknown) =>
          !Number.isInteger(id) ||
          !stored.capture.sp!.users.some((u) => u.id === id),
      )
    )
      throw new Error("Choose users from this imported profile");
    await importCaptureUsers(
      db,
      scale,
      stored,
      false,
      null,
      new Set(body.userIds),
      principal.accountId,
    );
    return json({ imported: true });
  }
  return json({ error: "Not found" }, 404);
}

/** Largest accepted request body: backups 10 MiB, Withings export ZIPs 32 MiB (the
 * Health Mate export is ~10 MiB because of raw tracker CSVs), everything else 256 kB. */
export const WITHINGS_IMPORT_LIMIT = 32 * 1024 * 1024;
export const DEFAULT_BODY_LIMIT = 256000;
export function bodyLimit(path: string): number {
  if (path === "/api/backup/import" || path === "/api/account/import")
    return 10 * 1024 * 1024;
  if (path === "/import/withings") return WITHINGS_IMPORT_LIMIT;
  return DEFAULT_BODY_LIMIT;
}

/** Read-only session lookup (never creates a session): the valid admin session for the request cookie, or null. */
async function adminSession(
  db: D1Database,
  request: Request,
  oidc?: OidcConfig,
): Promise<BrowserSession | null> {
  const token = cookieValue(request);
  if (!token) return null;
  const found = await one<BrowserSession>(
    db,
    "SELECT * FROM admin_sessions WHERE token_hash=? AND expires_at>?",
    await digest(token),
    now(),
  );
  return found && (await authenticated(db, found, oidc)) ? found : null;
}

/** True when the request carries a valid admin session cookie (DB-backed). Used to gate large body limits before the body is read. */
export async function hasAdminSession(
  db: D1Database,
  request: Request,
  oidc?: OidcConfig,
): Promise<boolean> {
  return (await adminSession(db, request, oidc)) !== null;
}

/** Body limit for a request before its body is read: large limits only for signed-in sessions. */
export async function allowedBodyLimit(
  db: D1Database,
  request: Request,
  oidc?: OidcConfig,
): Promise<number> {
  const path = new URL(request.url).pathname;
  const limit = bodyLimit(path);
  return limit > DEFAULT_BODY_LIMIT && (await hasAdminSession(db, request, oidc)) ? limit : DEFAULT_BODY_LIMIT;
}

/** 413 response: a translated styled page for an authenticated import request, plain text otherwise. */
export function requestTooLarge(request: Request, env: AppEnv): Promise<Response> {
  return withLocale(negotiateLocale(request), () => withDatePrefs(datePrefsFromCookie(request), async () => {
    const path = new URL(request.url).pathname;
    const session =
      path === "/import/withings" ||
      path === "/api/backup/import" ||
      path === "/api/account/import"
        ? await adminSession(env.DB, request, env.oidc)
        : null;
    if (!session) return new Response("Request too large", { status: 413 });
    const limitMb = bodyLimit(path) / (1024 * 1024);
    const title = t("page.importNotCompleted");
    const back = path === "/import/withings" ? "/import/withings" : "/settings";
    return html(
      layout(title, `<section><h1>${escapeHtml(title)}</h1><p>${escapeHtml(t("msg.requestTooLarge", { limit: limitMb }))}</p><a href="${back}">${escapeHtml(t("page.back"))}</a></section>`, session.csrf, true, "", "", { theme: themeFromCookie(request), back }),
      413,
    );
  }));
}

/** Entry point: resolves the UI language once (cookie, Accept-Language, English) and runs the whole request in it. */
export function handleApp(request: Request, env: AppEnv): Promise<Response> {
  return withLocale(negotiateLocale(request), () => withDatePrefs(datePrefsFromCookie(request), () => handleAppInner(request, env)));
}

async function handleAppInner(
  request: Request,
  env: AppEnv,
): Promise<Response> {
  const db = env.DB;
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (
    ([
      "/app.css",
      "/app.js",
      "/firmware.js",
      "/favicon.png",
      "/YourOwnWeigh-Sync.shortcut",
      "/sw.js",
      "/manifest.webmanifest",
      "/offline",
    ].includes(path) ||
      path.startsWith("/icons/") ||
      path.startsWith("/assets/")) &&
    method === "GET"
  ) {
    return env.ASSETS
      ? env.ASSETS.fetch(request)
      : new Response("Not Found", { status: 404 });
  }
  if (SCALE_PATHS.has(path)) {
    if (method !== "POST") return new Response("Not Found", { status: 404 });
    if (
      url.protocol !== "https:" &&
      !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      !env.ALLOW_HTTP_SCALE
    )
      return new Response("HTTPS required", { status: 403 });
    return (
      (await handleScaleRequest(request, env)) ??
      new Response("Not Found", { status: 404 })
    );
  }
  if (
    url.protocol !== "https:" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  ) {
    const target = new URL(request.url);
    target.protocol = "https:";
    target.port = "";
    return new Response(null, {
      status: 308,
      headers: { Location: target.href },
    });
  }
  if (path === "/health" && method === "GET") {
    try {
      await db.prepare("SELECT 1 AS ready FROM admin_sessions LIMIT 1").first();
      return json({ ok: true, database: "ready" });
    } catch {
      return json({ ok: false, database: "migration required" }, 503);
    }
  }
  if (path.startsWith("/api/v1/"))
    return handleApiV1(db, request, url, (failed) =>
      authLimit(db, request, "api", failed),
    );
  const api = /^\/api\/users\/(\d+|[A-Za-z]{3})\/(weights|readings)$/.exec(
    path,
  );
  if (api && method === "GET")
    return readingsApi(
      db,
      request,
      url,
      api[1],
      api[2] === "readings",
      env.legacySyncPassword !== false,
    );
  const healthSync =
    /^\/api\/users\/(\d+|[A-Za-z]{3})\/health-sync\/(next|ack)$/.exec(path);
  if (
    healthSync &&
    ((healthSync[2] === "next" && method === "GET") ||
      (healthSync[2] === "ack" && method === "POST"))
  )
    return healthSyncApi(
      db,
      request,
      url,
      healthSync[1],
      healthSync[2],
      env.legacySyncPassword !== false,
    );
  if (
    request.headers.has("Content-Length") &&
    Number(request.headers.get("Content-Length")) >
      bodyLimit(path)
  ) {
    return requestTooLarge(request, env);
  }

  if (["/api/bridge/exchange", "/api/bridge/socket"].includes(path)) {
    return env.bridgeRequest
      ? env.bridgeRequest(request, null)
      : json({ error: "Bridge is unavailable" }, 503);
  }
  if (
    env.oidc &&
    method === "GET" &&
    (path === "/login/oidc" || path === "/login/oidc/callback")
  )
    return oidcRoute(request, db, env.oidc, path);
  // With OIDC there is no first-run password: the identity provider decides.
  const adminConfigured =
    !!env.oidc || !!(await setting(db, "admin_password"));
  if (
    !cookieValue(request) &&
    path !== "/setup" &&
    path !== "/login" &&
    path !== "/theme" &&
    path !== "/lang" &&
    path !== "/prefs"
  ) {
    return redirect(adminConfigured ? "/login" : "/setup");
  }
  if (
    !adminConfigured &&
    path === "/setup" &&
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    (!env.YOW_BOOTSTRAP_TOKEN || env.YOW_BOOTSTRAP_TOKEN.length < 24)
  ) {
    return new Response(
      "Set YOW_BOOTSTRAP_TOKEN before public first-run setup",
      { status: 503 },
    );
  }
  const { row: browser, cookie } = await browserSession(db, request);
  const csrf = browser.csrf;
  const principal = await authenticated(db, browser, env.oidc);
  const loggedIn = principal !== null;
  // Admin is a device and firmware role; it grants no access to other accounts' data.
  const isAdmin = principal?.isAdmin === true;
  if (path.startsWith("/api/bridge/")) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!isAdmin) return json({ error: "Admins only" }, 403);
    if (
      request.headers.get("Origin") !== url.origin &&
      (method === "POST" || path.endsWith("/ui/socket"))
    )
      return json({ error: "Invalid request origin" }, 403);
    if (
      method === "POST" &&
      !equal(request.headers.get("X-CSRF-Token") ?? "", csrf)
    )
      return json({ error: "Invalid CSRF token" }, 403);
    return env.bridgeRequest
      ? env.bridgeRequest(request, browser.token_hash)
      : json({ error: "Bridge is unavailable" }, 503);
  }
  if (
    path.startsWith("/api/scales/") ||
    path === "/api/firmware/offer" ||
    path === "/api/devices" ||
    path === "/api/config/time"
  ) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!isAdmin) return json({ error: "Admins only" }, 403);
    if (
      method === "POST" &&
      (!equal(request.headers.get("X-CSRF-Token") ?? "", csrf) ||
        request.headers.get("Origin") !== url.origin)
    )
      return json({ error: "Invalid request origin or CSRF token" }, 403);
    try {
      return await integratedApi(request, env, principal);
    } catch (error) {
      return json({ error: safeError(error) }, 400);
    }
  }
  const notice = (url.searchParams.get("notice") ?? "").slice(0, 250);
  // Nav data (People dropdown, unassigned badge) is only needed for HTML pages.
  const navData: LayoutOpts =
    loggedIn &&
    method === "GET" &&
    !path.startsWith("/api/") &&
    !path.endsWith("/export.csv")
      ? {
          users: await activeUsers(db, principal),
          unassigned: await countUnassigned(db, principal),
          admin: isAdmin,
          accounts: isAdmin && !!env.oidc,
        }
      : {};
  const page = (
    title: string,
    body: string,
    active = "",
    opts: LayoutOpts = {},
  ) =>
    html(
      layout(title, body, csrf, loggedIn, notice, active, {
        theme: themeFromCookie(request),
        ...navData,
        back: url.pathname + url.search,
        ...opts,
      }),
      200,
      cookie,
    );
  const go = (location: string, message = "") =>
    redirect(location, message, cookie);
  // The web backup is a full household dump, so it exists only in the
  // single-household mode. With OIDC the operator backs up the database.
  const householdBackup =
    !env.oidc && isAdmin && principal?.accountId === LEGACY_ACCOUNT;
  if (path.startsWith("/api/backup/")) {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (!householdBackup) return json({ error: "Not found" }, 404);
    try {
      if (path === "/api/backup/export" && method === "GET")
        return new Response(JSON.stringify(await exportBackup(db), null, 2), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Content-Disposition": `attachment; filename="yow-${new Date().toISOString().slice(0, 10)}.json"`,
          },
        });
      if (method !== "POST") return json({ error: "Not found" }, 404);
      const form = await request.formData();
      if (!equal(formText(form, "_csrf"), csrf))
        return json({ error: "Invalid CSRF token" }, 403);
      if (path === "/api/backup/import") {
        const file = form.get("backup");
        if (!(file instanceof File) || file.size > 10 * 1024 * 1024)
          throw new Error(t("msg.chooseBackup"));
        const staged = await stageBackup(
          db,
          await file.text(),
          browser.token_hash,
        );
        return page(
          t("page.reviewBackup"),
          `<section><h1>${escapeHtml(t("bk.review"))}</h1><dl>${Object.entries(
            staged.counts,
          )
            .map(
              ([name, count]) =>
                `<dt>${escapeHtml(name.replaceAll("_", " "))}</dt><dd>${count}</dd>`,
            )
            .join(
              "",
            )}</dl><form action="/api/backup/commit" method="post"><input type="hidden" name="_csrf" value="${csrf}"><input type="hidden" name="import_id" value="${staged.id}"><input type="hidden" name="digest" value="${staged.digest}"><label><input type="radio" name="mode" value="merge" checked> ${escapeHtml(t("bk.merge"))}</label><label><input type="radio" name="mode" value="replace"> ${escapeHtml(t("bk.replace"))}</label><p>${escapeHtml(t("bk.replaceText"))} <a href="/api/backup/export">${escapeHtml(t("bk.exportFirst"))}</a>.</p>${staged.hasAccess ? `<label><input type="checkbox" name="restore_access" value="1"> ${escapeHtml(t("bk.restoreAccess"))}</label>` : ""}<label><input type="checkbox" name="confirmed" value="1" required> ${escapeHtml(t("bk.confirm"))}</label><div class="dialog-actions"><button>${escapeHtml(t("bk.import"))}</button><a href="/settings">${escapeHtml(t("bk.cancel"))}</a></div></form></section>`,
          "/settings",
        );
      }
      if (path === "/api/backup/commit") {
        if (formText(form, "confirmed") !== "1")
          throw new Error(t("msg.confirmReviewed"));
        const restore = formText(form, "restore_access") === "1";
        await commitBackup(
          db,
          formText(form, "import_id"),
          formText(form, "digest"),
          browser.token_hash,
          formText(form, "mode") as "merge" | "replace",
          restore,
        );
        if (restore && env.bridgeRequest)
          await env.bridgeRequest(
            new Request(new URL("/api/bridge/revoke", url), { method: "POST" }),
            browser.token_hash,
          );
        return go(
          restore ? "/login" : "/settings",
          restore
            ? t("msg.backupRestored")
            : t("msg.backupImported"),
        );
      }
    } catch (error) {
      return page(
        t("page.importNotCompleted"),
        `<section><h1>${escapeHtml(t("page.importNotCompleted"))}</h1><p>${escapeHtml(safeError(error))}</p><a href="/settings">${escapeHtml(t("page.backToSettings"))}</a></section>`,
        "/settings",
      );
    }
    return json({ error: "Not found" }, 404);
  }
  // Every account's own data (profiles it owns), for OIDC installations.
  if (path === "/api/account/export" || path === "/api/account/import") {
    if (!loggedIn) return json({ error: "Sign in first" }, 401);
    if (path === "/api/account/export" && method === "GET")
      return new Response(
        JSON.stringify(await exportAccount(db, principal), null, 2),
        {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
            "Content-Disposition": `attachment; filename="yos-account-${new Date().toISOString().slice(0, 10)}.json"`,
          },
        },
      );
    if (path !== "/api/account/import" || method !== "POST")
      return json({ error: "Not found" }, 404);
    try {
      const form = await request.formData();
      if (!equal(formText(form, "_csrf"), csrf))
        return json({ error: "Invalid CSRF token" }, 403);
      const file = form.get("export");
      if (!(file instanceof File) || file.size > 10 * 1024 * 1024)
        throw new Error(t("acct.chooseFile"));
      if (formText(form, "confirmed") !== "1")
        throw new Error(t("msg.confirmReviewed"));
      const result = await importAccount(db, await file.text(), (p) =>
        createUser(
          db,
          {
            name: String(p.name).trim(),
            short: String(p.short_name).toUpperCase(),
            height: p.height_cm,
            age: p.age_years,
            dob: p.birth_date,
            sex: p.sex,
            weight: p.reference_weight_kg,
            scales: [],
          },
          principal.accountId,
        ),
      );
      return go("/settings", t("acct.imported", result));
    } catch (error) {
      return page(
        t("page.importNotCompleted"),
        `<section><h1>${escapeHtml(t("page.importNotCompleted"))}</h1><p>${escapeHtml(safeError(error))}</p><a href="/settings">${escapeHtml(t("page.backToSettings"))}</a></section>`,
        "/settings",
      );
    }
  }
  if (path.startsWith("/import/withings") && method === "POST") {
    if (!loggedIn) return go("/login");
    try {
      const form = await request.formData();
      if (!equal(formText(form, "_csrf"), csrf))
        return new Response("Invalid CSRF token", { status: 403 });
      if (path === "/import/withings") {
        const file = form.get("export");
        if (!(file instanceof File) || file.size > WITHINGS_IMPORT_LIMIT)
          throw new Error(t("msg.chooseZip", { limit: WITHINGS_IMPORT_LIMIT / (1024 * 1024) }));
        const parsed = await parseExportZip(
          new Uint8Array(await file.arrayBuffer()),
        );
        const { id, meta } = await stageWithingsImport(
          db,
          parsed,
          file.name.slice(0, 120),
          browser.token_hash,
        );
        const users = await visibleProfiles(db, principal!, {
          columns: "id,name,short_name",
          own: true,
          order: "name",
        });
        const scales = await rows(
          db,
          "SELECT id,label,mac FROM scales ORDER BY label,id",
        );
        const match = scales.find(
          (s) => meta.mac && String(s.mac).toLowerCase() === meta.mac,
        );
        return page(
          t("page.reviewWithings"),
          withingsPreviewPage(
            csrf,
            id,
            meta,
            users,
            scales,
            suggestUser(users as any, file.name, meta.firstname),
            match ? Number(match.id) : null,
          ),
          "/users",
        );
      }
      if (path === "/import/withings/commit") {
        if (formText(form, "confirmed") !== "1")
          throw new Error(t("msg.confirmReviewed"));
        const importId = formText(form, "import_id");
        await stagedMeta(db, importId, browser.token_hash);
        const choice = formText(form, "user_id");
        let user = { id: 0, name: "" };
        const resolveUser = async () => {
          if (choice === "new") {
            // Same validation as Users > Add User. No scale membership is
            // granted, so the scale's roster does not change.
            const profile = parsedUser(form);
            user = {
              id: await createUser(db, profile, principal!.accountId),
              name: profile.name,
            };
            return user.id;
          }
          const existing = await findProfile(
            db,
            principal!,
            Number(choice),
            "write",
          );
          if (!existing) throw new Error(t("msg.chooseUser"));
          user = { id: Number(existing.id), name: String(existing.name) };
          return user.id;
        };
        const result = await commitWithingsImport(
          db,
          importId,
          browser.token_hash,
          resolveUser,
          formInteger(form, "scale_id"),
          formText(form, "time_zone"),
        );
        return go(
          `/users/${user.id}/overview?range=all`,
          t("msg.imported", { inserted: result.inserted, name: user.name, existing: result.existing, invalid: result.invalid }),
        );
      }
    } catch (error) {
      return page(
        t("page.importNotCompleted"),
        `<section><h1>${escapeHtml(t("page.importNotCompleted"))}</h1><p>${escapeHtml(safeError(error))}</p><a href="/import/withings">${escapeHtml(t("page.back"))}</a></section>`,
        "/users",
      );
    }
    return json({ error: "Not found" }, 404);
  }
  const fork = await handleForkRoute({
    request,
    db,
    url,
    path,
    method,
    csrf,
    loggedIn,
    principal,
    adminConfigured,
    page,
    go,
    cookie,
  });
  if (fork) return fork;
  if (method === "POST") {
    const submitted = await request.formData();
    if (!equal(formText(submitted, "_csrf"), csrf))
      return new Response("Invalid CSRF token", { status: 403 });
    return browserPost(
      request,
      db,
      path,
      submitted,
      browser,
      principal,
      cookie,
      env.YOW_BOOTSTRAP_TOKEN,
      env.captureWithings,
      env.oidc,
    );
  }
  if (method !== "GET")
    return new Response("Method Not Allowed", { status: 405 });
  if (!adminConfigured) {
    if (path !== "/setup") return go("/setup");
    return page(
      t("page.setup"),
      setupPage(csrf, !!env.YOW_BOOTSTRAP_TOKEN, browser.is_admin === 2),
    );
  }
  if (path === "/setup") return go("/login");
  if (path === "/login")
    return loggedIn
      ? go("/")
      : page(
          t("page.login"),
          loginPage(csrf, {
            password: passwordLoginEnabled(env.oidc),
            oidcProvider: env.oidc?.providerName,
          }),
        );
  if (!loggedIn) return go("/login");
  const me = principal!;
  if (path === "/readings") {
    const metrics = await observedMetrics(db);
    const metric =
      metrics.find((m) => m.type === Number(url.searchParams.get("metric")))
        ?.type ?? 1;
    const users = await visibleProfiles(db, me);
    const userParam = url.searchParams.get("user") ?? "all";
    const userFilter =
      userParam === "unassigned" || users.some((u) => String(u.id) === userParam)
        ? userParam
        : "all";
    const unassignedCount = await countUnassigned(db, me);
    const metricWhere =
      metric === 1
        ? "r.weight_value IS NOT NULL"
        : "EXISTS (SELECT 1 FROM json_each(r.measures_json) m WHERE json_extract(m.value,'$.type')=?)";
    const keyset = await readingsKeyset(
      db,
      url,
      READINGS_PAGE_SIZE,
      `SELECT r.*,s.label AS scale_label,u.name AS user_name,
      h.synced_at AS health_sync_acknowledged_at FROM readings r JOIN scales s ON s.id=r.scale_id
      LEFT JOIN users u ON u.id=r.user_id LEFT JOIN health_sync_receipts h ON h.reading_id=r.id AND h.user_id=r.user_id`,
      `${readingVisibleSql(me)} AND ${metricWhere}${userFilter === "unassigned" ? " AND r.user_id IS NULL" : userFilter === "all" ? "" : " AND r.user_id=?"}`,
      [
        ...(metric === 1 ? [] : [metric]),
        ...(userFilter === "all" || userFilter === "unassigned" ? [] : [Number(userFilter)]),
      ],
    );
    const link = (cursor: string) =>
      pageHref("/readings", {
        metric: metric === 1 ? null : metric,
        user: userFilter === "all" ? null : userFilter,
        ...Object.fromEntries([cursor.split("=")]),
      });
    const first = keyset.rows[0];
    const last = keyset.rows.at(-1);
    return page(
      t("page.readings"),
      readingsPage(
        keyset.rows,
        await visibleProfiles(db, me, { own: true }),
        await accountUnit(db, me),
        csrf,
        metrics,
        metric,
        {
          filter: {
            value: userFilter,
            items: [
              { value: "all", label: t("common.all") },
              ...users.map((u) => ({ value: String(u.id), label: String(u.name) })),
              { value: "unassigned", label: t("common.unassigned"), count: unassignedCount },
            ],
          },
          newer: keyset.hasNewer && first ? link(`after=${first.id}`) : undefined,
          older: keyset.hasOlder && last ? link(`before=${last.id}`) : undefined,
          back: url.pathname + url.search,
          scales: await rows<BatteryScale>(db, "SELECT id,label,battery_level,battery_at FROM scales ORDER BY label,id"),
        },
      ),
      "/readings",
    );
  }
  if (path === "/import/withings")
    return page(t("page.importWithings"), withingsImportPage(csrf), "/users");
  const userReadings = /^\/users\/(\d+)\/readings$/.exec(path);
  if (userReadings) {
    const id = Number(userReadings[1]);
    const user = await findProfile(db, me, id, "read");
    if (!user) return new Response("Not Found", { status: 404 });
    const metrics = await observedMetrics(db, id);
    const metric =
      metrics.find((m) => m.type === Number(url.searchParams.get("metric")))
        ?.type ?? 1;
    const outliersOnly = url.searchParams.get("outliers") === "1";
    // Same quality.ts function as the overview, run on the user's full history so edge rows keep their context.
    const flagged = flagOutliers(await loadReadings(db, id, 0), metric);
    const flagIds = [...flagged.keys()].filter((v) => Number.isSafeInteger(v));
    const metricWhere =
      metric === 1
        ? "r.weight_value IS NOT NULL"
        : "EXISTS (SELECT 1 FROM json_each(r.measures_json) m WHERE json_extract(m.value,'$.type')=?)";
    const keyset = await readingsKeyset(
      db,
      url,
      USER_READINGS_PAGE_SIZE,
      `SELECT r.*,s.label AS scale_label,h.synced_at AS health_sync_acknowledged_at
      FROM readings r JOIN scales s ON s.id=r.scale_id
      LEFT JOIN health_sync_receipts h ON h.reading_id=r.id AND h.user_id=r.user_id`,
      `r.user_id=? AND ${metricWhere}${outliersOnly ? ` AND r.id IN (${flagIds.length ? flagIds.join(",") : "NULL"})` : ""}`,
      [id, ...(metric === 1 ? [] : [metric])],
    );
    const link = (cursor: string) =>
      pageHref(`/users/${id}/readings`, {
        metric: metric === 1 ? null : metric,
        outliers: outliersOnly ? 1 : null,
        ...Object.fromEntries([cursor.split("=")]),
      });
    const first = keyset.rows[0];
    const last = keyset.rows.at(-1);
    return page(
      t("page.rawReadings", { name: String(user.name) }),
      userReadingsPage(
        user,
        keyset.rows,
        await accountUnit(db, me),
        metrics,
        metric,
        {
          csrf: (await findProfile(db, me, id, "write")) ? csrf : undefined,
          back: url.pathname + url.search,
          flags: flagged,
          outliersOnly,
          newer: keyset.hasNewer && first ? link(`after=${first.id}`) : undefined,
          older: keyset.hasOlder && last ? link(`before=${last.id}`) : undefined,
        },
      ),
      "/readings",
    );
  }
  if (
    !isAdmin &&
    (path === "/firmware" || path === "/scales" || /^\/scales\/\d+$/.test(path))
  )
    return new Response("Not Found", { status: 404 });
  if (path === "/accounts") {
    if (!isAdmin || !env.oidc) return new Response("Not Found", { status: 404 });
    return page(
      t("page.accounts"),
      accountsPage(
        await rows<AccountRow>(
          db,
          "SELECT a.id,a.display_name,a.email,a.is_admin,a.oidc_sub,a.last_login_at,a.disabled_at,(SELECT COUNT(*) FROM users u WHERE u.account_id=a.id) AS profiles FROM accounts a ORDER BY a.disabled_at IS NOT NULL,a.display_name,a.id",
        ),
        csrf,
        me.accountId,
      ),
      "/accounts",
    );
  }
  if (path === "/firmware") {
    return page(t("page.firmware"), firmwareWorkspace(csrf), "/firmware");
  }
  if (path === "/scales" || /^\/scales\/\d+$/.test(path)) {
    const scales = await rows(db, "SELECT * FROM scales ORDER BY label,id");
    const captures = new Map<number, Row>();
    for (const scale of scales) {
      const capture = await reviewedCapture(db, scale.id);
      if (capture)
        captures.set(scale.id, {
          ctp: capture.capture.ctp,
          ind: capture.capture.ind,
        });
    }
    const localUsers = await rows(
      db,
      "SELECT id,name FROM users WHERE active=1 ORDER BY name,id",
    );
    for (const scale of scales)
      scale.userIds = (
        await rows(
          db,
          "SELECT user_id FROM scale_users WHERE scale_id=?",
          scale.id,
        )
      ).map((r) => r.user_id);
    for (const scale of scales)
      scale.battery_log = await rows(
        db,
        "SELECT at,level FROM battery_log WHERE scale_id=? ORDER BY at",
        scale.id,
      );
    return page(t("page.scales"), scalesWorkspace(scales, csrf, localUsers), "/scales");
  }
  if (path === "/users" || /^\/users\/\d+$/.test(path)) {
    // Profiles of this account; shared profiles are read-only and live in the overviews.
    const users = await visibleProfiles<Row>(db, me, {
      columns: "*",
      own: true,
      activeOnly: false,
      order: "active DESC,name,id",
    });
    // Everyone may put their own profile on a scale; only admins see device details.
    const scales = await rows(
      db,
      isAdmin
        ? "SELECT * FROM scales ORDER BY label,id"
        : "SELECT id,label,model FROM scales ORDER BY label,id",
    );
    const memberships = new Map<number, Set<number>>();
    for (const user of users)
      memberships.set(
        user.id,
        new Set(
          (
            await rows<{ scale_id: number }>(
              db,
              "SELECT scale_id FROM scale_users WHERE user_id=?",
              user.id,
            )
          ).map((item) => item.scale_id),
        ),
      );
    let preview:
      | {
          scale: Row;
          users: Row[];
          digest: string;
          settingsStatus: "available" | "configured" | "unavailable";
          settings?: {
            goff: number;
            dst: number;
            ngoff: number;
            featureMask: number;
            temperatureCode: number;
            weightCode: number;
            hasWeather: boolean;
          };
        }
      | undefined;
    const requested = Number(url.searchParams.get("preview_scale"));
    if (isAdmin && Number.isInteger(requested) && requested > 0) {
      const scale = scales.find((item) => item.id === requested);
      if (scale) {
        const reviewed = await reviewedCapture(db, scale.id);
        const taken = new Set(
          (await rows(db, "SELECT id FROM users")).map((u) => Number(u.id)),
        );
        if (reviewed) {
          preview = {
            scale,
            // Scale-side ids are global: hide ids already taken by any account.
            users: reviewed.capture.sp!.users.filter(
              (item) => !taken.has(item.id),
            ),
            digest: reviewed.digest,
            settingsStatus: "unavailable",
          };
          if (
            scale.settings_ready ||
            scale.screen_response ||
            scale.summary_response ||
            scale.roster_enabled
          ) {
            preview.settingsStatus = "configured";
          } else {
            try {
              const { values } = captureSettings(reviewed.capture);
              if (
                scale.reported_feature_mask != null &&
                scale.reported_feature_mask !== values[3]
              ) {
                throw new Error("Captured feature mask differs from scale");
              }
              preview.settingsStatus = "available";
              preview.settings = {
                goff: Number(values[0]),
                dst: Number(values[1]),
                ngoff: Number(values[2]),
                featureMask: Number(values[3]),
                temperatureCode: Number(values[6]),
                weightCode: Number(values[7]),
                hasWeather: values[10] !== null,
              };
            } catch {
              /* Users can still be imported from an incomplete settings capture. */
            }
          }
        }
      }
    }
    const importScaleId = Number(url.searchParams.get("import_scale"));
    // Only this account's own people: others may share the scale.
    const screens = new Map<number, Map<number, ScreenChoice>>();
    for (const scale of await rows(db, "SELECT * FROM scales"))
      for (const [userId, { choice }] of await screenChoices({ DB: db }, scale as any))
        if (memberships.has(userId))
          screens.set(userId, (screens.get(userId) ?? new Map()).set(scale.id, choice));
    return page(
      t("page.users"),
      usersPage(
        await withBodyTypes(db, users, memberships),
        scales,
        memberships,
        csrf,
        preview,
        env.captureWithings ? "verified-tls" : undefined,
        scales.some((scale) => scale.id === importScaleId)
          ? importScaleId
          : undefined,
        isAdmin,
        env.oidc ? await sharingData(db, me) : undefined,
        screens,
      ),
      "/users",
    );
  }
  if (path === "/sync")
    return page(
      t("page.sync"),
      syncPage(
        url.origin,
        await visibleProfiles<Row>(db, me, { columns: "*", order: "name" }),
      ),
      "/sync",
    );
  if (path === "/preferences" || path === "/settings") {
    const mode = await setting(db, "sync_password_mode");
    return page(
      t("page.settings"),
      settingsWorkspace(
        csrf,
        await accountUnit(db, me),
        mode === "separate" ||
          (mode === null && !!(await setting(db, "api_password"))),
        themeFromCookie(request),
        await rows(
          db,
          "SELECT id,name,created_at,last_used_at,revoked_at FROM api_tokens WHERE account_id=? ORDER BY id DESC",
          me.accountId,
        ),
        {
          received: await rows<{ id: number; name: string; owner: string }>(
            db,
            "SELECT u.id,u.name,a.display_name AS owner FROM profile_shares s JOIN users u ON u.id=s.user_id JOIN accounts a ON a.id=u.account_id WHERE s.grantee_account_id=? ORDER BY u.name,u.id",
            me.accountId,
          ),
          accountExport: !!env.oidc,
          backup: householdBackup,
          passwords:
            isAdmin &&
            me.accountId === LEGACY_ACCOUNT &&
            passwordLoginEnabled(env.oidc),
        },
      ),
      "/settings",
    );
  }
  return new Response("Not Found", { status: 404 });
}

/** Shown after a successful OIDC callback instead of a redirect: the session
 * cookie is SameSite=Strict, and a redirect that is still part of the
 * cross-site navigation from the identity provider would arrive without it. */
function withCookies(response: Response, cookies: (string | undefined)[]): Response {
  for (const cookie of cookies)
    if (cookie) response.headers.append("Set-Cookie", cookie);
  return response;
}

function oidcLanding(cookies: string[], target = "/"): Response {
  return withCookies(
    html(
      `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${escapeHtml(target)}"><title>${escapeHtml(t("auth.signingIn"))}</title><p><a href="${escapeHtml(target)}">${escapeHtml(t("auth.continue"))}</a></p>`,
    ),
    cookies,
  );
}

function oidcFailure(message: string, origin: string): Response {
  return withCookies(
    html(
      layout(
        t("page.login"),
        `<section class="card"><h1>${escapeHtml(t("auth.oidcFailed"))}</h1><p>${escapeHtml(message)}</p><p><a href="/login">${escapeHtml(t("auth.tryAgain"))}</a></p></section>`,
        "",
        false,
      ),
      403,
    ),
    [clearFlowCookie(origin)],
  );
}

/** GET /login/oidc and /login/oidc/callback. */
async function oidcRoute(
  request: Request,
  db: D1Database,
  oidc: OidcConfig,
  path: string,
): Promise<Response> {
  const url = new URL(request.url);
  if (path === "/login/oidc") {
    try {
      return await startLogin(oidc, url.origin);
    } catch (error) {
      console.error("OIDC start failed", error);
      return oidcFailure(t("auth.oidcUnavailable"), url.origin);
    }
  }
  let identity: OidcIdentity;
  try {
    identity = await finishLogin(oidc, request);
  } catch (error) {
    if (error instanceof OidcError) return oidcFailure(error.message, url.origin);
    console.error("OIDC callback failed", error);
    return oidcFailure(t("auth.oidcUnavailable"), url.origin);
  }
  if (oidc.allowedGroup && !identity.groups.includes(oidc.allowedGroup))
    return oidcFailure(t("auth.notAllowed"), url.origin);
  const isAdmin = !!oidc.adminGroup && identity.groups.includes(oidc.adminGroup);
  const secure = url.protocol === "https:";
  const { row: session, cookie } = await browserSession(db, request);
  const existing = await one<{ id: number; disabled_at: number | null }>(
    db,
    "SELECT id,disabled_at FROM accounts WHERE oidc_issuer=? AND oidc_sub=?",
    identity.issuer,
    identity.sub,
  );
  let accountId: number;
  if (existing) {
    if (existing.disabled_at !== null)
      return oidcFailure(t("auth.accountDisabled"), url.origin);
    accountId = Number(existing.id);
    // Admin follows the group on every sign-in, so removing it in the provider takes effect.
    await run(
      db,
      "UPDATE accounts SET is_admin=?,email=?,display_name=?,last_login_at=? WHERE id=?",
      isAdmin ? 1 : 0,
      identity.email,
      identity.name,
      now(),
      accountId,
    );
  } else {
    const legacy = await one(
      db,
      "SELECT id FROM accounts WHERE id=? AND oidc_sub IS NULL AND disabled_at IS NULL",
      LEGACY_ACCOUNT,
    );
    const legacyHasData = legacy
      ? !!(await one(db, "SELECT 1 AS x FROM users WHERE account_id=? LIMIT 1", LEGACY_ACCOUNT))
      : false;
    if (isAdmin && legacy && legacyHasData) {
      // First admin sign-in on an existing installation: ask before linking.
      await db.batch([
        db.prepare("DELETE FROM oidc_pending WHERE expires_at<=?").bind(now()),
        db
          .prepare(
            "INSERT OR REPLACE INTO oidc_pending(token_hash,oidc_issuer,oidc_sub,email,display_name,expires_at) VALUES(?,?,?,?,?,?)",
          )
          .bind(
            session.token_hash,
            identity.issuer,
            identity.sub,
            identity.email,
            identity.name,
            now() + 600,
          ),
      ]);
      return withCookies(
        html(
        layout(
          t("auth.takeoverTitle"),
          `<section class="card"><h1>${escapeHtml(t("auth.takeoverTitle"))}</h1><p>${escapeHtml(t("auth.takeoverText", { name: identity.name }))}</p><form action="/login/oidc/takeover" method="post" class="form-stack"><input type="hidden" name="_csrf" value="${session.csrf}"><div class="form-actions"><button name="choice" value="takeover">${escapeHtml(t("auth.takeoverYes"))}</button><button name="choice" value="new" class="secondary">${escapeHtml(t("auth.takeoverNo"))}</button></div></form></section>`,
          session.csrf,
          false,
        ),
        ),
        [clearFlowCookie(url.origin), cookie],
      );
    }
    accountId = await createAccount(db, identity, isAdmin);
  }
  return oidcLanding([
    clearFlowCookie(url.origin),
    await rotateSession(db, session, accountId, secure, "oidc"),
  ]);
}

/** Accounts a profile can be shared with, and the current grantees of the principal's profiles. */
async function sharingData(db: D1Database, me: Principal) {
  const accounts = await rows<{ id: number; name: string; email: string | null }>(
    db,
    "SELECT id,display_name AS name,email FROM accounts WHERE id<>? AND disabled_at IS NULL AND oidc_sub IS NOT NULL ORDER BY display_name,id",
    me.accountId,
  );
  const grantees = new Map<number, { id: number; name: string }[]>();
  for (const row of await rows<{ user_id: number; id: number; name: string }>(
    db,
    "SELECT s.user_id,a.id,a.display_name AS name FROM profile_shares s JOIN accounts a ON a.id=s.grantee_account_id JOIN users u ON u.id=s.user_id WHERE u.account_id=? ORDER BY a.display_name",
    me.accountId,
  ))
    grantees.set(row.user_id, [...(grantees.get(row.user_id) ?? []), { id: row.id, name: row.name }]);
  return { accounts, grantees };
}

async function createAccount(
  db: D1Database,
  identity: Pick<OidcIdentity, "issuer" | "sub" | "email" | "name">,
  isAdmin: boolean,
): Promise<number> {
  // ON CONFLICT: a parallel first sign-in of the same identity reuses that row.
  await run(
    db,
    "INSERT INTO accounts(oidc_issuer,oidc_sub,email,display_name,is_admin,created_at,last_login_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(oidc_issuer,oidc_sub) DO NOTHING",
    identity.issuer,
    identity.sub,
    identity.email,
    identity.name,
    isAdmin ? 1 : 0,
    now(),
    now(),
  );
  const row = await one<{ id: number }>(
    db,
    "SELECT id FROM accounts WHERE oidc_issuer=? AND oidc_sub=?",
    identity.issuer,
    identity.sub,
  );
  if (!row) throw new Error("Account could not be created");
  return Number(row.id);
}

/** POST /login/oidc/takeover: link account 1 (all existing profiles) or start empty. */
async function oidcTakeover(
  db: D1Database,
  session: BrowserSession,
  form: FormData,
  secure: boolean,
): Promise<Response> {
  const pending = await one<{
    oidc_issuer: string;
    oidc_sub: string;
    email: string | null;
    display_name: string;
  }>(
    db,
    "SELECT * FROM oidc_pending WHERE token_hash=? AND expires_at>?",
    session.token_hash,
    now(),
  );
  if (!pending) return redirect("/login", t("auth.takeoverExpired"));
  await run(db, "DELETE FROM oidc_pending WHERE token_hash=?", session.token_hash);
  const identity = {
    issuer: pending.oidc_issuer,
    sub: pending.oidc_sub,
    email: pending.email,
    name: pending.display_name,
  };
  let accountId: number | null = null;
  if (formText(form, "choice") === "takeover") {
    // Only while account 1 is still unlinked; a parallel takeover loses.
    const linked = await run(
      db,
      "UPDATE accounts SET oidc_issuer=?,oidc_sub=?,email=?,display_name=?,is_admin=1,last_login_at=? WHERE id=? AND oidc_sub IS NULL AND disabled_at IS NULL",
      identity.issuer,
      identity.sub,
      identity.email,
      identity.name,
      now(),
      LEGACY_ACCOUNT,
    );
    if (linked.meta.changes === 1) accountId = LEGACY_ACCOUNT;
  }
  accountId ??= await createAccount(db, identity, true);
  return redirect(
    "/",
    t("msg.signedIn"),
    await rotateSession(db, session, accountId, secure, "oidc"),
  );
}

async function browserPost(
  request: Request,
  db: D1Database,
  path: string,
  form: FormData,
  session: BrowserSession,
  principal: Principal | null,
  cookie?: string,
  bootstrapToken?: string,
  captureWithings?: (scale: Row) => Promise<string>,
  oidc?: OidcConfig,
): Promise<Response> {
  const go = (location: string, message = "", replacement = cookie) =>
    redirect(location, message, replacement);
  const secure = new URL(request.url).protocol === "https:";
  const loggedIn = principal !== null;
  const isAdmin = principal?.isAdmin === true;
  if (path === "/login/oidc/takeover") {
    if (!oidc) return new Response("Not Found", { status: 404 });
    return oidcTakeover(db, session, form, secure);
  }
  if (path === "/setup") {
    if (oidc || (await setting(db, "admin_password"))) return go("/login");
    if (bootstrapToken && session.is_admin !== 2) {
      if (await authLimit(db, request, "bootstrap"))
        return go("/setup", t("msg.tooManyAttempts"));
      if (!equal(formText(form, "bootstrap_token"), bootstrapToken)) {
        await authLimit(db, request, "bootstrap", true);
        return go("/setup", t("msg.invalidBootstrap"));
      }
      await authLimit(db, request, "bootstrap", false);
      if (formText(form, "step") === "bootstrap") {
        const token = randomHex(32);
        await db.batch([
          db
            .prepare("DELETE FROM admin_sessions WHERE token_hash=?")
            .bind(session.token_hash),
          db
            .prepare(
              "INSERT INTO admin_sessions(token_hash,csrf,is_admin,auth_version,expires_at) VALUES(?,?,2,0,?)",
            )
            .bind(await digest(token), randomHex(24), now() + 600),
        ]);
        return go(
          "/setup",
          "",
          `${SESSION_COOKIE}=${token}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Strict; Path=/; Max-Age=600`,
        );
      }
    }
    if (formText(form, "password") !== formText(form, "confirm"))
      return go("/setup", t("msg.passwordsMismatch"));
    try {
      const encoded = await passwordHash(formText(form, "password"));
      const separate = formText(form, "separate_sync") === "1";
      if (
        separate &&
        formText(form, "sync_password") !== formText(form, "sync_confirm")
      )
        throw new Error(t("msg.syncPasswordsMismatch"));
      const syncHash = separate
        ? await passwordHash(formText(form, "sync_password"))
        : null;
      const inserted = await db.batch([
        db
          .prepare(
            "INSERT OR IGNORE INTO settings(key,value) VALUES('admin_password',?)",
          )
          .bind(encoded),
        db.prepare(
          "INSERT OR IGNORE INTO settings(key,value) VALUES('auth_version','1')",
        ),
        db
          .prepare(
            "INSERT OR IGNORE INTO settings(key,value) SELECT 'sync_password_mode',? WHERE (SELECT value FROM settings WHERE key='admin_password')=?",
          )
          .bind(separate ? "separate" : "shared", encoded),
        ...(syncHash
          ? [
              db
                .prepare(
                  "INSERT OR IGNORE INTO settings(key,value) SELECT 'api_password',? WHERE (SELECT value FROM settings WHERE key='admin_password')=?",
                )
                .bind(syncHash, encoded),
            ]
          : []),
      ]);
      if (inserted[0].meta.changes !== 1) return go("/login");
      return go(
        "/",
        t("msg.passwordSet"),
        await rotateSession(db, session, LEGACY_ACCOUNT, secure),
      );
    } catch (error) {
      return go("/setup", safeError(error));
    }
  }
  if (path === "/login") {
    if (!passwordLoginEnabled(oidc)) return go("/login");
    const encoded = await setting(db, "admin_password");
    if (!encoded) return go(oidc ? "/login" : "/setup", oidc ? t("msg.invalidPassword") : "");
    if (await authLimit(db, request, "login"))
      return go("/login", t("msg.tooManyAttempts"));
    if (!(await passwordMatches(formText(form, "password"), encoded))) {
      await authLimit(db, request, "login", true);
      return go("/login", t("msg.invalidPassword"));
    }
    await authLimit(db, request, "login", false);
    return go(
      "/",
      t("msg.signedIn"),
      await rotateSession(db, session, LEGACY_ACCOUNT, secure),
    );
  }
  if (!loggedIn) return go("/login");
  const me = principal!;
  if (path === "/logout")
    return go(
      "/login",
      t("msg.signedOut"),
      await rotateSession(db, session, null, secure),
    );
  // Devices, captures and scale settings are the admin's job.
  if (
    !isAdmin &&
    (path.startsWith("/scales") ||
      path === "/users/fetch-withings" ||
      path.startsWith("/users/import-withings"))
  )
    return new Response("Not Found", { status: 404 });

  try {
    if (path === "/settings") {
      // The household passwords belong to the legacy admin account only.
      if (
        !isAdmin ||
        me.accountId !== LEGACY_ACCOUNT ||
        !passwordLoginEnabled(oidc)
      )
        return new Response("Not Found", { status: 404 });
      const purpose = formText(form, "purpose");
      if (purpose === "sync_password") {
        if (
          !(await passwordMatches(
            formText(form, "current_admin"),
            await setting(db, "admin_password"),
          ))
        )
          throw new Error(t("msg.currentAdminWrong"));
        const separate = formText(form, "separate") === "1";
        if (separate && formText(form, "new") !== formText(form, "confirm"))
          throw new Error(t("msg.passwordsMismatch"));
        const encoded = separate
          ? await passwordHash(formText(form, "new"))
          : null;
        await db.batch([
          saveSetting(
            db,
            "sync_password_mode",
            separate ? "separate" : "shared",
          ),
          encoded
            ? saveSetting(db, "api_password", encoded)
            : db.prepare("DELETE FROM settings WHERE key='api_password'"),
        ]);
        return go(
          "/settings",
          separate
            ? t("msg.syncSeparateSaved")
            : t("msg.syncUsesAdmin"),
        );
      }
      if (!["admin_password", "api_password"].includes(purpose))
        return new Response("Bad Request", { status: 400 });
      const old = await setting(db, "admin_password");
      const current = formText(
        form,
        purpose === "admin_password" ? "current" : "current_admin",
      );
      if (!(await passwordMatches(current, old)))
        throw new Error(t("msg.currentAdminWrong"));
      if (formText(form, "new") !== formText(form, "confirm"))
        throw new Error(t("msg.newPasswordsMismatch"));
      const encoded = await passwordHash(formText(form, "new"));
      if (purpose === "admin_password") {
        const nextVersion =
          Number((await setting(db, "auth_version")) ?? "0") + 1;
        await db.batch([
          saveSetting(db, "admin_password", encoded),
          saveSetting(db, "auth_version", String(nextVersion)),
          db
            .prepare(
              "UPDATE admin_sessions SET auth_version=? WHERE token_hash=?",
            )
            .bind(nextVersion, session.token_hash),
        ]);
        return go(
          "/settings",
          t("msg.adminChanged"),
        );
      }
      await db.batch([
        saveSetting(db, "api_password", encoded),
        saveSetting(db, "sync_password_mode", "separate"),
      ]);
      return go("/settings", t("msg.readingsPasswordSet"));
    }
    if (path === "/preferences") {
      const unit = formText(form, "weight_unit");
      if (unit !== "kg" && unit !== "lb" && unit !== "st")
        throw new Error(t("msg.invalidUnit"));
      await saveAccountUnit(db, me, unit);
      return go("/settings", t("msg.unitSaved"));
    }
    if (path === "/scales") {
      const label = formText(form, "label").trim();
      const mac = canonicalMac(formText(form, "mac"));
      const secret = formText(form, "secret");
      if (!label || label.length > 80 || !secret || secret.length > 256)
        throw new Error(t("msg.needLabelSecret"));
      const result = await run(
        db,
        "INSERT INTO scales(label,model,mac,secret) VALUES(?,?,?,?)",
        label,
        "WBS06",
        mac,
        secret,
      );
      return go(
        `/scales#scale-${result.meta.last_row_id}`,
        t("msg.scaleAdded"),
      );
    }
    if (path === "/scales/import-ble") {
      const file = form.get("record");
      if (!(file instanceof File))
        throw new Error(t("msg.chooseDeviceJson"));
      const record = parseDeviceRecord(await file.text());
      const scale = await enrollDevice(
        db,
        record,
        formText(form, "label"),
        formText(form, "time_zone") || null,
      );
      if (scaleModel(scale.model)?.localRoster)
        return go(
          `/scales#scale-${scale.id}`,
          t("msg.scaleSavedChooseUsers"),
        );
      try {
        if (!captureWithings) throw new Error(t("msg.withingsUnavailable"));
        await fetchAndApplyProfile(db, scale, captureWithings, scale.time_zone);
        return go(
          `/users?preview_scale=${scale.id}`,
          t("msg.scaleImported"),
        );
      } catch {
        return go(
          `/scales#scale-${scale.id}`,
          t("msg.scaleSavedIncomplete"),
        );
      }
    }

    if (path === "/users/fetch-withings") {
      if (!captureWithings)
        throw new Error(t("msg.directCaptureUnavailable"));
      const id = formInteger(form, "scale_id");
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) throw new Error(t("msg.chooseKnownScale"));
      await fetchAndApplyProfile(db, scale, captureWithings, scale.time_zone);
      return go(
        `/users?preview_scale=${id}`,
        t("msg.settingsFetched"),
      );
    }
    const scaleCapture = /^\/scales\/(\d+)\/capture$/.exec(path);
    if (scaleCapture) {
      const file = form.get("capture");
      if (!(file instanceof File))
        throw new Error(t("msg.chooseCaptureJson"));
      const id = Number(scaleCapture[1]);
      await stageCapture(db, id, await file.text());
      return go(
        `/users?preview_scale=${id}`,
        t("msg.captureStaged"),
      );
    }
    if (path === "/users/import-withings") {
      const id = formInteger(form, "scale_id");
      const file = form.get("capture");
      if (!(file instanceof File))
        throw new Error(t("msg.chooseCaptureJson"));
      await stageCapture(db, id, await file.text());
      return go(
        `/users?preview_scale=${id}`,
        t("msg.captureStaged"),
      );
    }
    const scaleSettings = /^\/scales\/(\d+)\/capture-settings$/.exec(path);
    if (scaleSettings) {
      const id = Number(scaleSettings[1]);
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) return new Response("Not Found", { status: 404 });
      if (
        scale.settings_ready ||
        scale.screen_response ||
        scale.summary_response ||
        scale.roster_enabled
      )
        throw new Error("Scale already has active settings or fixtures");
      const stored = await reviewedCapture(db, id);
      if (!stored || stored.capture.mac !== scale.mac)
        throw new Error("No reviewed capture for this scale");
      const { values } = captureSettings(stored.capture);
      if (
        scale.reported_feature_mask != null &&
        scale.reported_feature_mask !== values[3]
      )
        throw new Error(
          "Captured feature mask differs from authenticated scale request",
        );
      await run(
        db,
        "UPDATE scales SET goff=?,dst=?,ngoff=?,feature_mask=?,debug_mask=?,beta_ws=?,temp_code=?,weight_code=?,screen_response=?,summary_response=?,weather_response=?,settings_ready=1 WHERE id=? AND settings_ready=0",
        ...values,
        id,
      );
      return go(`/scales#scale-${id}`, t("msg.capturedSettingsImported"));
    }
    const scalePath = /^\/scales\/(\d+)$/.exec(path);
    if (scalePath) {
      const id = Number(scalePath[1]);
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      if (!scale) return new Response("Not Found", { status: 404 });
      const purpose = formText(form, "purpose");
      if (purpose === "device_config") {
        const label = formText(form, "label").trim();
        const zone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error(t("msg.invalidScaleName"));
        if (zone) zoneTriplet(zone);
        // Preserve imported readiness, roster state and response fixtures.
        // Advanced fields are editable only for the model that consumes them.
        if (scaleModel(scale.model)?.localRoster) {
          const ids = [
            ...new Set(form.getAll("user_ids").map((v) => Number(v))),
          ];
          if (
            !ids.length ||
            ids.length > 8 ||
            ids.some((v) => !Number.isSafeInteger(v) || v < 1)
          )
            throw new Error(t("msg.chooseUsersRange"));
          const available = await rows(
            db,
            `SELECT id FROM users WHERE active=1 AND id IN (${ids.map(() => "?").join(",")})`,
            ...ids,
          );
          if (available.length !== ids.length)
            throw new Error(t("msg.chooseActiveUsers"));
          // The list is rebuilt in the submitted order; people who stay on
          // the scale keep their screen choice.
          const kept = new Map(
            (
              await rows<{ user_id: number; screens: string | null }>(
                db,
                "SELECT user_id,screens FROM scale_users WHERE scale_id=?",
                id,
              )
            ).map((item) => [item.user_id, item.screens]),
          );
          await db.batch([
            db.prepare("DELETE FROM scale_users WHERE scale_id=?").bind(id),
            ...ids.map((user, rank) =>
              db
                .prepare(
                  "INSERT INTO scale_users(scale_id,user_id,rank,screens) VALUES(?,?,?,?)",
                )
                .bind(id, user, rank, kept.get(user) ?? null),
            ),
            db
              .prepare(
                "UPDATE scales SET label=?,time_zone=?,settings_ready=1 WHERE id=?",
              )
              .bind(label, zone || "UTC", id),
          ]);
        } else if (scaleModel(scale.model)?.classicGates) {
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=? WHERE id=?",
            label,
            zone,
            id,
          );
        } else {
          const goff = formInteger(form, "goff"),
            dst = formInteger(form, "dst"),
            ngoff = formInteger(form, "ngoff");
          const fm = formInteger(form, "feature_mask"),
            beta = formInteger(form, "beta_ws");
          const temp = formInteger(form, "temp_code"),
            weight = formInteger(form, "weight_code");
          if (
            Math.abs(goff) > 86400 ||
            Math.abs(ngoff) > 86400 ||
            dst < 0 ||
            dst > 0xffffffff ||
            fm < 0 ||
            fm > 0x7fffffff ||
            ![0, 1].includes(beta) ||
            temp < 0 ||
            temp > 255 ||
            weight < 0 ||
            weight > 255
          )
            throw new Error("Invalid internal device settings");
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=?,goff=?,dst=?,ngoff=?,feature_mask=?,beta_ws=?,temp_code=?,weight_code=? WHERE id=?",
            label,
            zone,
            goff,
            dst,
            ngoff,
            fm,
            beta,
            temp,
            weight,
            id,
          );
        }
        return go(
          `/scales#scale-${id}`,
          t("msg.deviceSaved"),
        );
      }
      if (purpose === "basic_config") {
        const label = formText(form, "label").trim(),
          zone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error(t("msg.invalidScaleName"));
        if (zone) zoneTriplet(zone);
        await run(
          db,
          "UPDATE scales SET label=?,time_zone=? WHERE id=?",
          label,
          zone,
          id,
        );
        return go(
          `/scales#scale-${id}`,
          t("msg.settingsSavedWifi"),
        );
      }
      if (purpose === "config") {
        const label = formText(form, "label").trim();
        const timeZone = formText(form, "time_zone").trim() || null;
        if (!label || label.length > 80) throw new Error(t("msg.invalidScaleName"));
        if (timeZone) {
          if (timeZone.length > 100 || /^[./]/.test(timeZone))
            throw new Error("Invalid IANA time zone");
          zoneTriplet(timeZone);
        }
        if (scaleModel(scale.model)?.classicGates) {
          if (formText(form, "roster_enabled") === "1")
            throw new Error(
              "On-scale roster delivery is not implemented for this model",
            );
          await run(
            db,
            "UPDATE scales SET label=?,time_zone=? WHERE id=?",
            label,
            timeZone,
            id,
          );
          return go(
            `/scales#scale-${id}`,
            t("msg.nameTimeZoneSaved"),
          );
        }
        const goff = formInteger(form, "goff"),
          dst = formInteger(form, "dst"),
          ngoff = formInteger(form, "ngoff");
        const fm = formInteger(form, "feature_mask"),
          ws = formInteger(form, "beta_ws");
        const tmp = formInteger(form, "temp_code"),
          weight = formInteger(form, "weight_code");
        if (
          Math.abs(goff) > 86400 ||
          Math.abs(ngoff) > 86400 ||
          dst < -(2 ** 31) ||
          dst >= 2 ** 31 ||
          fm < 0 ||
          fm > 2147483647 ||
          ![0, 1].includes(ws) ||
          tmp < 0 ||
          tmp > 255 ||
          weight < 0 ||
          weight > 255
        )
          throw new Error("Invalid scale settings");
        const roster = formText(form, "roster_enabled") === "1" ? 1 : 0;
        if (roster) safeRoster(scale, await activeMembers(db, id));
        await run(
          db,
          "UPDATE scales SET label=?,goff=?,dst=?,ngoff=?,time_zone=?,feature_mask=?,debug_mask=0,beta_ws=?,temp_code=?,weight_code=?,settings_ready=?,roster_enabled=? WHERE id=?",
          label,
          goff,
          dst,
          ngoff,
          timeZone,
          fm,
          ws,
          tmp,
          weight,
          formText(form, "settings_ready") === "1" ? 1 : 0,
          roster,
          id,
        );
        return go(`/scales#scale-${id}`, t("msg.scaleConfigSaved"));
      }
      if (purpose === "secret") {
        const secret = formText(form, "secret");
        if (!secret || secret.length > 256)
          throw new Error(t("msg.secretLength"));
        await db.batch([
          db.prepare("UPDATE scales SET secret=? WHERE id=?").bind(secret, id),
          db
            .prepare("UPDATE device_sessions SET deleted_at=? WHERE scale_id=?")
            .bind(now(), id),
        ]);
        return go(
          `/scales#scale-${id}`,
          t("msg.secretReplaced"),
        );
      }
      if (purpose === "fixture") {
        const endpoint = formText(form, "endpoint");
        const column = {
          screen: "screen_response",
          summary: "summary_response",
          weather: "weather_response",
        }[endpoint as "screen" | "summary" | "weather"];
        if (!column) throw new Error("Unknown fixture endpoint");
        const raw = validatedFixture(formText(form, "fixture"), endpoint);
        await run(db, `UPDATE scales SET ${column}=? WHERE id=?`, raw, id);
        return go(`/scales#scale-${id}`, t("msg.fixtureSaved", { endpoint }));
      }
      if (purpose === "roster_snapshot") {
        await run(
          db,
          "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
          validatedRoster(formText(form, "roster_snapshot")),
          id,
        );
        return go(
          `/scales#scale-${id}`,
          t("msg.rosterBaselineSaved"),
        );
      }
      return new Response("Bad Request", { status: 400 });
    }
    if (path === "/users/import-withings/confirm") {
      const id = formInteger(form, "scale_id");
      const scale = await one(db, "SELECT * FROM scales WHERE id=?", id);
      const stored = await reviewedCapture(db, id);
      if (
        !scale ||
        !stored ||
        stored.capture.mac !== scale.mac ||
        !equal(stored.digest, formText(form, "capture_digest"))
      )
        throw new Error("Reviewed capture has changed");
      const selected = form.getAll("user_ids").map(Number);
      if (
        selected.some(
          (value) => !stored.capture.sp!.users.some((u) => u.id === value),
        )
      )
        throw new Error("Unknown imported user");
      await importCaptureUsers(
        db,
        scale,
        stored,
        false,
        null,
        new Set(selected),
        me.accountId,
      );
      return go("/users", t("msg.selectedUsersImported"));
    }

    if (path === "/users") {
      const user = parsedUser(form);
      const id = await createUser(db, user, me.accountId, form);
      return go("/users", t("msg.userAdded", { name: user.name, id }));
    }
    const userDelete = /^\/users\/(\d+)\/delete$/.exec(path);
    if (userDelete) {
      const id = Number(userDelete[1]);
      const user = await findProfile(db, me, id, "write");
      if (!user) return new Response("Not Found", { status: 404 });
      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            "UPDATE scales SET roster_enabled=0 WHERE id IN (SELECT scale_id FROM scale_users WHERE user_id=?)",
          )
          .bind(id),
      ];
      for (const scale of await rows(
        db,
        "SELECT id,roster_snapshot FROM scales WHERE roster_snapshot IS NOT NULL",
      )) {
        const roster = parseJson(scale.roster_snapshot);
        if (!Array.isArray(roster))
          throw new Error("Saved scale roster is malformed");
        const updated = roster.filter((entry: Row) => entry.id !== id);
        if (updated.length !== roster.length)
          statements.push(
            db
              .prepare(
                "UPDATE scales SET roster_snapshot=?,roster_enabled=0 WHERE id=?",
              )
              .bind(JSON.stringify(updated), scale.id),
          );
      }
      for (const reading of await rows(
        db,
        "SELECT id,candidate_ids FROM readings WHERE candidate_ids LIKE ?",
        `%${id}%`,
      )) {
        const candidates = parseJson(reading.candidate_ids);
        if (!Array.isArray(candidates))
          throw new Error("Reading candidate list is malformed");
        const updated = candidates.filter(
          (candidate: number) => candidate !== id,
        );
        if (updated.length !== candidates.length)
          statements.push(
            db
              .prepare("UPDATE readings SET candidate_ids=? WHERE id=?")
              .bind(JSON.stringify(updated), reading.id),
          );
      }
      statements.push(
        db
          .prepare(
            "UPDATE readings SET user_id=NULL,attribution='unassigned' WHERE user_id=?",
          )
          .bind(id),
        db.prepare("UPDATE events SET user_id=NULL WHERE user_id=?").bind(id),
        db.prepare("DELETE FROM scale_users WHERE user_id=?").bind(id),
        db.prepare("DELETE FROM users WHERE id=?").bind(id),
        db.prepare("DELETE FROM settings WHERE key=?").bind(`goal:${id}`),
        saveSetting(
          db,
          "next_local_user_id",
          String(
            Math.max(
              Number((await setting(db, "next_local_user_id")) ?? "1"),
              id + 1,
            ),
          ),
        ),
      );
      await db.batch(statements);
      return go(
        "/users",
        t("msg.userDeleted"),
      );
    }
    const shareAdd = /^\/users\/(\d+)\/shares$/.exec(path);
    const shareRevoke = /^\/users\/(\d+)\/shares\/(\d+)\/revoke$/.exec(path);
    if (shareAdd || shareRevoke) {
      // Owners decide who reads their profiles; only OIDC accounts can receive a share.
      const id = Number((shareAdd ?? shareRevoke)![1]);
      if (!oidc || !(await findProfile(db, me, id, "write")))
        return new Response("Not Found", { status: 404 });
      if (shareRevoke) {
        await run(
          db,
          "DELETE FROM profile_shares WHERE user_id=? AND grantee_account_id=?",
          id,
          Number(shareRevoke[2]),
        );
        return go("/users", t("share.revoked"));
      }
      const grantee = await one<{ id: number; display_name: string }>(
        db,
        "SELECT id,display_name FROM accounts WHERE id=? AND id<>? AND disabled_at IS NULL AND oidc_sub IS NOT NULL",
        formInteger(form, "account_id", 0),
        me.accountId,
      );
      if (!grantee) throw new Error(t("share.unknownAccount"));
      await run(
        db,
        "INSERT OR IGNORE INTO profile_shares(user_id,grantee_account_id,created_at) VALUES(?,?,?)",
        id,
        grantee.id,
        now(),
      );
      return go("/users", t("share.added", { name: grantee.display_name }));
    }
    const accountState = /^\/accounts\/(\d+)\/(disable|enable)$/.exec(path);
    if (accountState) {
      if (!isAdmin || !oidc) return new Response("Not Found", { status: 404 });
      const id = Number(accountState[1]);
      if (id === me.accountId) throw new Error(t("acc.notSelf"));
      if (accountState[2] === "disable") {
        // loadPrincipal refuses disabled accounts at once; the session rows go as well.
        await db.batch([
          db.prepare("UPDATE accounts SET disabled_at=? WHERE id=? AND disabled_at IS NULL").bind(now(), id),
          db.prepare("DELETE FROM admin_sessions WHERE account_id=?").bind(id),
        ]);
        return go("/accounts", t("acc.disabledNotice"));
      }
      await run(db, "UPDATE accounts SET disabled_at=NULL WHERE id=?", id);
      return go("/accounts", t("acc.enabledNotice"));
    }
    const transfer = /^\/users\/(\d+)\/transfer$/.exec(path);
    if (transfer) {
      const id = Number(transfer[1]);
      if (!oidc || !(await findProfile(db, me, id, "write")))
        return new Response("Not Found", { status: 404 });
      const target = await one<{ id: number; display_name: string }>(
        db,
        "SELECT id,display_name FROM accounts WHERE id=? AND id<>? AND disabled_at IS NULL AND oidc_sub IS NOT NULL",
        formInteger(form, "account_id", 0),
        me.accountId,
      );
      if (!target) throw new Error(t("share.unknownAccount"));
      await db.batch([
        db.prepare("UPDATE users SET account_id=? WHERE id=? AND account_id=?").bind(target.id, id, me.accountId),
        // The new owner does not need a share of their own profile.
        db.prepare("DELETE FROM profile_shares WHERE user_id=? AND grantee_account_id=?").bind(id, target.id),
      ]);
      return go("/users", t("share.transferred", { name: target.display_name }));
    }
    const shareLeave = /^\/shares\/(\d+)\/leave$/.exec(path);
    if (shareLeave) {
      await run(
        db,
        "DELETE FROM profile_shares WHERE user_id=? AND grantee_account_id=?",
        Number(shareLeave[1]),
        me.accountId,
      );
      return go("/settings", t("share.left"));
    }
    const userPath = /^\/users\/(\d+)$/.exec(path);
    if (userPath) {
      const id = Number(userPath[1]);
      if (!(await findProfile(db, me, id, "write")))
        return new Response("Not Found", { status: 404 });
      if (formText(form, "purpose") === "retire") {
        await db.batch([
          db.prepare("UPDATE users SET active=0 WHERE id=?").bind(id),
          db.prepare("DELETE FROM scale_users WHERE user_id=?").bind(id),
        ]);
        await queueRosterEdits(db, id);
        return go("/users", t("msg.userRetired"));
      }
      const user = parsedUser(form);
      const memberships = await updateMemberships(db, id, user.scales);
      const screens = await screenChoiceUpdates(db, id, form, user.scales);
      await db.batch([
        db
          .prepare(
            "UPDATE users SET name=?,short_name=?,height_cm=?,age_years=?,birth_date=?,sex=?,reference_weight_kg=? WHERE id=?",
          )
          .bind(
            user.name,
            user.short,
            user.height,
            user.age,
            user.dob,
            user.sex,
            user.weight,
            id,
          ),
        ...(await bodyTypeUpdate(db, id, form)),
        ...memberships,
        ...screens,
      ]);
      await queueRosterEdits(db, id);
      return go(
        "/users",
        t("msg.userUpdated"),
      );
    }
    const readingAssign = /^\/readings\/(\d+)\/assign$/.exec(path);
    if (readingAssign) {
      const id = Number(readingAssign[1]),
        userId = formInteger(form, "user_id");
      if (!(await findProfile(db, me, userId, "write")))
        throw new Error(t("msg.unknownUser"));
      const [result] = await db.batch([
        db
          .prepare(
            `UPDATE readings SET user_id=?,attribution='manual' WHERE id=? AND user_id IS NULL AND ${readingVisibleSql(me, "readings")}`,
          )
          .bind(userId, id),
        refreshRecognitionWeight(db, userId),
      ]);
      if (result.meta.changes !== 1)
        throw new Error(t("msg.readingMissingAssigned"));
      await queueRosterEdits(db, userId);
      return go("/readings", t("msg.readingAssigned"));
    }
    const readingDelete = /^\/readings\/(\d+)\/delete$/.exec(path);
    if (readingDelete) {
      // Unassigned readings the caller can see, or readings of the caller's own profiles.
      // Profiles shared read-only with the caller cannot lose readings.
      const back = String(form.get("back") ?? "");
      const target = /^\/(?!\/)[\w\/?=&%.-]*$/.test(back) && (back === "/readings" || back.startsWith("/readings?") || /^\/users\/\d+\/readings(\?|$)/.test(back)) ? back : "/readings";
      const reading = await one<{ user_id: number | null; meastime: number }>(
        db,
        `SELECT user_id,meastime FROM readings WHERE id=? AND ((user_id IS NULL AND ${readingVisibleSql(me, "readings")}) OR user_id IN ${ownProfilesSql(me)})`,
        Number(readingDelete[1]),
      );
      if (!reading) return go(target, t("msg.readingMissing"));
      await run(db, "DELETE FROM readings WHERE id=?", Number(readingDelete[1]));
      if (reading.user_id !== null) {
        // The scale recognises people by their latest weight: if that was the deleted one, fall back to the newest remaining.
        await db.batch([
          db.prepare("UPDATE users SET reference_weight_at=NULL WHERE id=? AND reference_weight_at=?").bind(reading.user_id, reading.meastime),
          refreshRecognitionWeight(db, reading.user_id),
        ]);
        await queueRosterEdits(db, reading.user_id);
      }
      return go(target, t("msg.readingDeleted"));
    }
    return new Response("Not Found", { status: 404 });
  } catch (error) {
    const destination = path.startsWith("/scales")
      ? "/scales"
      : path.startsWith("/users")
        ? "/users"
        : path.startsWith("/readings")
          ? "/readings"
          : path.startsWith("/accounts")
            ? "/accounts"
            : path.startsWith("/shares")
              ? "/settings"
              : path;
    return go(destination, safeError(error));
  }
}
