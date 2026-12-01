/** Read-only app API under /api/v1, authenticated with personal Bearer tokens (table api_tokens). */
import { docsHtml, openApiSpec } from "./api_v1_docs.ts";
import {
  METRICS,
  namedMetrics,
  observedMetrics,
  storedMeasures,
} from "./metrics.ts";
import { loadPrincipal, visibleProfilesSql, type Principal } from "./access.ts";

type Db = D1Database;
type Limiter = (failed?: boolean) => Promise<boolean>;

const ORDERING =
  "(CASE WHEN r.time_quality='trusted' THEN r.meastime ELSE r.first_received_at END)";
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

const reply = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...headers },
  });
const fail = (error: string, status: number) => reply({ error }, status);

export async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * The account of a valid, unrevoked token (recording its last use), or the
 * error response. A token reads what its account may read, nothing more.
 */
async function bearerAuthorized(db: Db, request: Request, limited: Limiter): Promise<Principal | Response> {
  if (await limited()) return fail("too many failed attempts", 429);
  const header = request.headers.get("Authorization") ?? "";
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  const row = token
    ? await db
        .prepare("SELECT id,account_id FROM api_tokens WHERE token_hash=? AND revoked_at IS NULL")
        .bind(await sha256Hex(token))
        .first<{ id: number; account_id: number | null }>()
    : null;
  const principal = row ? await loadPrincipal(db, row.account_id) : null;
  if (!row || !principal) {
    await limited(true);
    return reply({ error: "valid API token required" }, 401, { "WWW-Authenticate": 'Bearer realm="YOS"' });
  }
  await limited(false);
  await db
    .prepare("UPDATE api_tokens SET last_used_at=? WHERE id=?")
    .bind(Math.floor(Date.now() / 1000), row.id)
    .run();
  return principal;
}

type Profile = {
  id: number; name: string; short_name: string; height_cm: number; sex: number;
  birth_date: string | null; active: number;
};
const profileOut = (u: Profile) => ({
  id: u.id, name: u.name, short_name: u.short_name, height_cm: u.height_cm,
  sex: u.sex, birth_date: u.birth_date, active: u.active === 1,
});

/** Ids and short names resolve only among the profiles the token's account may read. */
async function resolveProfile(db: Db, principal: Principal, ref: string): Promise<Profile | Response> {
  const visible = visibleProfilesSql(principal);
  if (/^\d+$/.test(ref)) {
    const id = Number(ref);
    const user = Number.isSafeInteger(id)
      ? await db.prepare(`SELECT * FROM users WHERE id=? AND id IN ${visible}`).bind(id).first<Profile>()
      : null;
    return user ?? fail("Unknown profile", 404);
  }
  const matches = (
    await db
      .prepare(`SELECT * FROM users WHERE UPPER(short_name)=? AND active=1 AND id IN ${visible} ORDER BY id LIMIT 2`)
      .bind(ref.toUpperCase())
      .all<Profile>()
  ).results;
  if (matches.length > 1) return fail("ambiguous short name; use the numeric profile ID", 409);
  return matches[0] ?? fail("Unknown profile", 404);
}

function dayStart(value: string | null, fallback: number): number | Response {
  if (value === null) return fallback;
  const date = new Date(`${value}T00:00:00Z`);
  if (!DAY_RE.test(value) || !Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value)
    return fail("invalid date; use YYYY-MM-DD", 400);
  return Math.floor(date.valueOf() / 1000);
}

const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const orderingTime = (r: Record<string, any>) =>
  Number(r.time_quality === "trusted" ? r.meastime : r.first_received_at);

function measurement(r: Record<string, any>) {
  return {
    id: r.id,
    timestamp: r.time_quality === "trusted" ? iso(Number(r.meastime)) : null,
    time_quality: r.time_quality,
    received_at: iso(Number(r.first_received_at)),
    metrics: namedMetrics(r),
    measures: storedMeasures(r),
  };
}

async function measurements(db: Db, profile: Profile, url: URL): Promise<Response> {
  const limit = Number(url.searchParams.get("limit") ?? "100");
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) return fail("invalid limit", 400);
  const since = dayStart(url.searchParams.get("since"), 0);
  if (since instanceof Response) return since;
  const untilDay = dayStart(url.searchParams.get("until"), Number.MAX_SAFE_INTEGER - 86400);
  if (untilDay instanceof Response) return untilDay;
  const cursor = url.searchParams.get("cursor");
  const parts = cursor?.match(/^(\d+):(\d+)$/);
  if (cursor && (!parts || !parts.slice(1).every((v) => Number.isSafeInteger(Number(v)))))
    return fail("invalid cursor", 400);
  const cursorTime = parts ? Number(parts[1]) : Number.MAX_SAFE_INTEGER;
  const cursorId = parts ? Number(parts[2]) : Number.MAX_SAFE_INTEGER;

  const metricKey = url.searchParams.get("metric");
  const metric = metricKey === null ? null : METRICS.find((m) => m.key === metricKey);
  if (metricKey !== null && !metric) return fail("unknown metric", 400);
  const metricSql = !metric
    ? ""
    : metric.type === 1
      ? "AND r.weight_value IS NOT NULL"
      : "AND EXISTS (SELECT 1 FROM json_each(r.measures_json) m WHERE json_extract(m.value,'$.type')=?)";

  const matches = (
    await db
      .prepare(
        `SELECT r.* FROM readings r
         WHERE r.user_id=? ${metricSql} AND ${ORDERING}>=? AND ${ORDERING}<?
           AND (${ORDERING}<? OR (${ORDERING}=? AND r.id<?))
         ORDER BY ${ORDERING} DESC, r.id DESC LIMIT ?`,
      )
      .bind(
        profile.id,
        ...(metric && metric.type !== 1 ? [metric.type] : []),
        since,
        untilDay + 86400,
        cursorTime,
        cursorTime,
        cursorId,
        limit + 1,
      )
      .all<Record<string, any>>()
  ).results;
  const page = matches.slice(0, limit);
  const last = page.at(-1);
  return reply({
    profile: profileOut(profile),
    measurements: page.map(measurement),
    next_cursor: matches.length > limit && last ? `${orderingTime(last)}:${last.id}` : null,
  });
}

/** The newest value of every metric the profile has ever recorded. */
async function latest(db: Db, profile: Profile): Promise<Response> {
  const out: Record<string, { value: number; unit: string; timestamp: string | null; measurement_id: number }> = {};
  for (const m of await observedMetrics(db, profile.id)) {
    const row = await db
      .prepare(
        `SELECT r.* FROM readings r WHERE r.user_id=? AND ${
          m.type === 1
            ? "r.weight_value IS NOT NULL"
            : "EXISTS (SELECT 1 FROM json_each(r.measures_json) j WHERE json_extract(j.value,'$.type')=?)"
        } ORDER BY ${ORDERING} DESC, r.id DESC LIMIT 1`,
      )
      .bind(...(m.type === 1 ? [profile.id] : [profile.id, m.type]))
      .first<Record<string, any>>();
    const value = row ? namedMetrics(row)[m.key] : undefined;
    if (row && value !== undefined)
      out[m.key] = {
        value,
        unit: m.unit,
        timestamp: row.time_quality === "trusted" ? iso(Number(row.meastime)) : null,
        measurement_id: row.id,
      };
  }
  return reply({ profile: profileOut(profile), latest: out });
}

export async function handleApiV1(db: Db, request: Request, url: URL, limited: Limiter): Promise<Response> {
  if (request.method !== "GET") return fail("Method not allowed", 405);
  // The documentation contains no data, so it is readable without a token.
  if (url.pathname === "/api/v1/openapi.json") return reply(openApiSpec(url.origin));
  if (url.pathname === "/api/v1/docs")
    return new Response(docsHtml(url.origin), {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      },
    });
  const principal = await bearerAuthorized(db, request, limited);
  if (principal instanceof Response) return principal;
  const path = url.pathname;
  if (path === "/api/v1/profiles") {
    const users = (
      await db.prepare(`SELECT * FROM users WHERE id IN ${visibleProfilesSql(principal)} ORDER BY id`).all<Profile>()
    ).results;
    return reply({ profiles: users.map(profileOut) });
  }
  const match = /^\/api\/v1\/profiles\/(\d+|[A-Za-z]{3})\/(measurements\/latest|measurements|metrics)$/.exec(path);
  if (!match) return fail("Not found", 404);
  const profile = await resolveProfile(db, principal, match[1]);
  if (profile instanceof Response) return profile;
  if (match[2] === "measurements") return measurements(db, profile, url);
  if (match[2] === "measurements/latest") return latest(db, profile);
  return reply({ metrics: await observedMetrics(db, profile.id) });
}
