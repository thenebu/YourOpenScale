/** OIDC sign-in against a fake identity provider (own keys, mocked fetch). */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { handleApp, type AppEnv } from "../app.ts";
import { resetOidcCaches, type OidcConfig } from "../oidc.ts";
import { LocalSqlite } from "../sqlite.ts";

const ISSUER = "https://idp.test/application/o/yos/";
const keys = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256", use: "sig" };

type Claims = Record<string, unknown>;
type Idp = {
  /** Claims for the next token; nonce defaults to the one from the authorize request. */
  claims: Claims;
  audience: string;
  expiresIn: string;
  tokenStatus: number;
  pending: Map<string, { nonce: string; challenge: string; redirect: string }>;
};

function fakeIdp(idp: Idp): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}.well-known/openid-configuration`)
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: "https://idp.test/application/o/authorize/",
        token_endpoint: "https://idp.test/application/o/token/",
        jwks_uri: `${ISSUER}jwks/`,
      });
    if (url === `${ISSUER}jwks/`) return Response.json({ keys: [jwk] });
    if (url === "https://idp.test/application/o/token/") {
      assert.equal(init?.method, "POST");
      assert.match(String((init?.headers as Record<string, string>).Authorization), /^Basic /);
      const body = new URLSearchParams(String(init?.body));
      const flow = idp.pending.get(body.get("code") ?? "");
      if (!flow || idp.tokenStatus !== 200) return new Response("bad", { status: idp.tokenStatus === 200 ? 400 : idp.tokenStatus });
      const challenge = createHash("sha256").update(body.get("code_verifier") ?? "").digest("base64url");
      assert.equal(challenge, flow.challenge, "PKCE verifier matches the challenge");
      assert.equal(body.get("redirect_uri"), flow.redirect);
      const idToken = await new SignJWT({ nonce: flow.nonce, ...idp.claims })
        .setProtectedHeader({ alg: "RS256", kid: "k1" })
        .setIssuer(ISSUER)
        .setAudience(idp.audience)
        .setIssuedAt()
        .setExpirationTime(idp.expiresIn)
        .sign(keys.privateKey);
      return Response.json({ access_token: "a", token_type: "Bearer", id_token: idToken });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
}

async function harness(options: Partial<OidcConfig> = {}) {
  resetOidcCaches();
  const dir = mkdtempSync(join(tmpdir(), "yow-oidc-"));
  const db = new LocalSqlite(join(dir, "a.db")).asD1();
  const idp: Idp = { claims: {}, audience: "yos", expiresIn: "5m", tokenStatus: 200, pending: new Map() };
  const env: AppEnv = {
    DB: db,
    oidc: {
      issuer: ISSUER,
      clientId: "yos",
      clientSecret: "secret",
      adminGroup: "yos-admins",
      localLogin: false,
      providerName: "Authentik",
      fetch: fakeIdp(idp),
      ...options,
    },
  };
  const request = (path: string, init: { cookie?: string; form?: Record<string, string> } = {}) =>
    handleApp(
      new Request(`http://localhost${path}`, {
        method: init.form ? "POST" : "GET",
        headers: {
          Origin: "http://localhost",
          ...(init.cookie ? { Cookie: init.cookie } : {}),
          ...(init.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        },
        body: init.form ? new URLSearchParams(init.form).toString() : undefined,
      }),
      env,
    );
  const cookieOf = (response: Response, name: string) =>
    response.headers.getSetCookie().map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1);

  /** Runs the redirect dance; `tamper` may change the callback query. Returns the callback response. */
  const signIn = async (claims: Claims, tamper: (query: URLSearchParams) => void = () => {}) => {
    idp.claims = claims;
    const start = await request("/login/oidc");
    assert.equal(start.status, 303);
    const authorize = new URL(start.headers.get("Location")!);
    assert.equal(authorize.origin + authorize.pathname, "https://idp.test/application/o/authorize/");
    assert.equal(authorize.searchParams.get("code_challenge_method"), "S256");
    assert.equal(authorize.searchParams.get("scope"), "openid profile email groups");
    const flowCookie = cookieOf(start, "yow_oidc");
    assert.ok(flowCookie);
    assert.match(start.headers.getSetCookie()[0], /HttpOnly; SameSite=Lax; Path=\/login\/oidc; Max-Age=600/);
    const code = `code-${idp.pending.size + 1}`;
    idp.pending.set(code, {
      nonce: authorize.searchParams.get("nonce")!,
      challenge: authorize.searchParams.get("code_challenge")!,
      redirect: authorize.searchParams.get("redirect_uri")!,
    });
    const query = new URLSearchParams({ code, state: authorize.searchParams.get("state")! });
    tamper(query);
    // The identity provider's redirect is cross-site: only the Lax flow cookie arrives.
    return request(`/login/oidc/callback?${query}`, { cookie: flowCookie });
  };
  const session = (callback: Response) => {
    const cookie = cookieOf(callback, "yow_session");
    assert.ok(cookie, "callback sets the session cookie");
    return cookie!;
  };
  const account = (sub: string) =>
    db.prepare("SELECT * FROM accounts WHERE oidc_sub=?").bind(sub).first<Record<string, any>>();
  return { db, env, idp, request, signIn, session, account, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("first sign-in creates the account; the landing page avoids the SameSite=Strict redirect trap", async () => {
  const h = await harness();
  try {
    const callback = await h.signIn({ sub: "u-1", name: "Robin", email: "robin@example.test", groups: ["family"] });
    assert.equal(callback.status, 200);
    assert.match(await callback.text(), /http-equiv="refresh" content="0;url=\/"/);
    assert.ok(callback.headers.getSetCookie().some((c) => /^yow_oidc=;/.test(c)), "flow cookie is cleared");
    const cookie = h.session(callback);
    const row = await h.account("u-1");
    assert.equal(row?.display_name, "Robin");
    assert.equal(row?.is_admin, 0);
    assert.equal((await h.request("/", { cookie })).status, 200);
    assert.equal((await h.request("/firmware", { cookie })).status, 404);
    // Signing in again reuses the account.
    h.session(await h.signIn({ sub: "u-1", name: "Robin B." }));
    assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE oidc_sub='u-1'").first<{ n: number }>())!.n, 1);
    assert.equal((await h.account("u-1"))?.display_name, "Robin B.");
  } finally {
    h.cleanup();
  }
});

test("admin follows the group on every sign-in", async () => {
  const h = await harness();
  try {
    const admin = h.session(await h.signIn({ sub: "a-1", name: "Op", groups: ["yos-admins"] }));
    assert.equal((await h.request("/firmware", { cookie: admin })).status, 200);
    h.session(await h.signIn({ sub: "a-1", name: "Op", groups: [] }));
    assert.equal((await h.account("a-1"))?.is_admin, 0);
    // The older session follows the account at once.
    assert.equal((await h.request("/firmware", { cookie: admin })).status, 404);
  } finally {
    h.cleanup();
  }
});

test("OIDC_ALLOWED_GROUP and disabled accounts refuse the sign-in", async () => {
  const h = await harness({ allowedGroup: "yos-users" });
  try {
    const refused = await h.signIn({ sub: "x", groups: ["other"] });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers.getSetCookie().some((c) => /^yow_session=[a-f0-9]/.test(c)), false);
    assert.equal(await h.account("x"), null);
    h.session(await h.signIn({ sub: "y", groups: ["yos-users"] }));
    await h.db.prepare("UPDATE accounts SET disabled_at=1 WHERE oidc_sub='y'").run();
    assert.equal((await h.signIn({ sub: "y", groups: ["yos-users"] })).status, 403);
  } finally {
    h.cleanup();
  }
});

test("state, nonce, audience, expiry, signature and token errors are rejected", async () => {
  const cases: [string, (h: Awaited<ReturnType<typeof harness>>) => Promise<Response>][] = [
    ["wrong state", (h) => h.signIn({ sub: "s" }, (q) => q.set("state", "A".repeat(43)))],
    ["provider error", (h) => h.signIn({ sub: "s" }, (q) => { q.delete("code"); q.set("error", "access_denied"); })],
    ["wrong nonce", (h) => h.signIn({ sub: "s", nonce: "B".repeat(43) })],
    ["wrong audience", (h) => { h.idp.audience = "other-app"; return h.signIn({ sub: "s" }); }],
    ["expired", (h) => { h.idp.expiresIn = "-10m"; return h.signIn({ sub: "s" }); }],
    ["token endpoint fails", (h) => { h.idp.tokenStatus = 401; return h.signIn({ sub: "s" }); }],
    ["no flow cookie", async (h) => {
      await h.request("/login/oidc");
      return h.request("/login/oidc/callback?code=x&state=y");
    }],
  ];
  for (const [name, run] of cases) {
    const h = await harness();
    try {
      const response = await run(h);
      assert.equal(response.status, 403, name);
      assert.equal(response.headers.getSetCookie().some((c) => /^yow_session=[a-f0-9]/.test(c)), false, name);
      assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE oidc_sub IS NOT NULL").first<{ n: number }>())!.n, 0, name);
    } finally {
      h.cleanup();
    }
  }
});

test("a forged ID token signed with another key is rejected", async () => {
  const h = await harness();
  const other = await generateKeyPair("RS256");
  try {
    const realFetch = h.env.oidc!.fetch!;
    h.env.oidc!.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await realFetch(input, init);
      if (!String(input).endsWith("/token/") || !response.ok) return response;
      const { id_token } = (await response.json()) as { id_token: string };
      const payload = JSON.parse(Buffer.from(id_token.split(".")[1], "base64url").toString());
      const forged = await new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: "k1" }).sign(other.privateKey);
      return Response.json({ id_token: forged });
    }) as typeof fetch;
    assert.equal((await h.signIn({ sub: "f" })).status, 403);
  } finally {
    h.cleanup();
  }
});

test("the first admin can take over the existing household data, or start empty", async () => {
  for (const choice of ["takeover", "new"]) {
    const h = await harness();
    try {
      await h.db
        .prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(5,'Household Person','HHP',180,40,0,80,1,1)")
        .run();
      const page = await h.signIn({ sub: "boss", name: "Boss", groups: ["yos-admins"] });
      assert.equal(page.status, 200);
      const html = await page.text();
      assert.match(html, /action="\/login\/oidc\/takeover"/);
      const cookie = h.session(page);
      const csrf = /name="_csrf" value="([a-f0-9]+)"/.exec(html)![1];
      const done = await h.request("/login/oidc/takeover", { cookie, form: { _csrf: csrf, choice } });
      assert.equal(done.status, 303);
      const signedIn = h.session(done);
      const home = await (await h.request("/", { cookie: signedIn })).text();
      const linked = await h.db.prepare("SELECT oidc_sub FROM accounts WHERE id=1").first<{ oidc_sub: string | null }>();
      if (choice === "takeover") {
        assert.equal(linked?.oidc_sub, "boss");
        assert.ok(home.includes("Household Person"));
        // Later sign-ins go straight in.
        assert.equal((await h.signIn({ sub: "boss", groups: ["yos-admins"] })).status, 200);
        assert.match(await (await h.signIn({ sub: "boss", groups: ["yos-admins"] })).text(), /http-equiv="refresh"/);
      } else {
        assert.equal(linked?.oidc_sub, null);
        assert.equal(home.includes("Household Person"), false);
      }
      // The pending choice is single-use (the old session is gone, too).
      const replay = await h.request("/login/oidc/takeover", { cookie, form: { _csrf: csrf, choice } });
      assert.equal(replay.status, 403);
      assert.equal((await h.db.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n, choice === "takeover" ? 1 : 2);
    } finally {
      h.cleanup();
    }
  }
});

test("non-admins never get the takeover offer", async () => {
  const h = await harness();
  try {
    await h.db
      .prepare("INSERT INTO users(id,name,short_name,height_cm,age_years,sex,reference_weight_kg,created_at,account_id) VALUES(5,'Household Person','HHP',180,40,0,80,1,1)")
      .run();
    const cookie = h.session(await h.signIn({ sub: "kid", groups: [] }));
    assert.equal((await h.request("/", { cookie }).then((r) => r.text())).includes("Household Person"), false);
    assert.equal((await h.db.prepare("SELECT oidc_sub FROM accounts WHERE id=1").first<{ oidc_sub: string | null }>())?.oidc_sub, null);
  } finally {
    h.cleanup();
  }
});

test("with OIDC the password login and /setup are off unless YOW_LOCAL_LOGIN is set", async () => {
  const h = await harness();
  try {
    const login = await h.request("/login");
    // No cookie yet: the first request only creates the browser session.
    const cookie = login.headers.getSetCookie()[0]?.split(";")[0];
    const page = await (await h.request("/login", { cookie })).text();
    assert.match(page, /href="\/login\/oidc"/);
    assert.match(page, /Sign in with Authentik/);
    assert.equal(/type="password"/.test(page), false);
    // Without a password form the page carries no CSRF field; take it from the session.
    const token = cookie!.split("=")[1];
    const csrf = (await h.db
      .prepare("SELECT csrf FROM admin_sessions WHERE token_hash=?")
      .bind(createHash("sha256").update(token).digest("hex"))
      .first<{ csrf: string }>())!.csrf;
    const setup = await h.request("/setup", { cookie, form: { _csrf: csrf, password: "long-password", confirm: "long-password" } });
    assert.equal(setup.headers.get("Location")?.startsWith("/login"), true);
    assert.equal(await h.db.prepare("SELECT value FROM settings WHERE key='admin_password'").first(), null);
    const posted = await h.request("/login", { cookie, form: { _csrf: csrf, password: "anything" } });
    assert.equal(posted.headers.getSetCookie().some((c) => /^yow_session=[a-f0-9]/.test(c)), false);

    h.env.oidc!.localLogin = true;
    const both = await (await h.request("/login", { cookie })).text();
    assert.match(both, /href="\/login\/oidc"/);
    assert.match(both, /type="password"/);
  } finally {
    h.cleanup();
  }
});

test("without OIDC the routes do not exist", async () => {
  const dir = mkdtempSync(join(tmpdir(), "yow-oidc-off-"));
  try {
    const env: AppEnv = { DB: new LocalSqlite(join(dir, "a.db")).asD1() };
    const response = await handleApp(new Request("http://localhost/login/oidc"), env);
    assert.notEqual(response.status, 200);
    assert.equal((response.headers.get("Location") ?? "").includes("idp"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
