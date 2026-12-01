/**
 * OpenID Connect sign-in (Authorization Code flow with PKCE, confidential
 * client), written for Authentik but provider-neutral. Uses only fetch and
 * WebCrypto (through `jose`), so it runs on Workers and Node alike.
 *
 * This module proves who the browser is. Linking the identity to an account
 * and creating the session happen in app.ts.
 */
import {
  createRemoteJWKSet,
  customFetch,
  errors,
  jwtVerify,
  type JWTPayload,
} from "jose";

export type OidcConfig = {
  issuer: string;
  clientId: string;
  clientSecret: string;
  /** Members of this group are admins (devices and firmware); checked on every login. */
  adminGroup?: string;
  /** When set, only members of this group may sign in. */
  allowedGroup?: string;
  /** Keep the password sign-in as an emergency access for account 1. */
  localLogin: boolean;
  /** Shown on the sign-in button. */
  providerName: string;
  /** Requested scopes; providers ignore unknown ones (OIDC Core 3.1.2.1). */
  scopes?: string;
  /** Test hook; defaults to the global fetch. */
  fetch?: typeof fetch;
};

export type OidcIdentity = {
  issuer: string;
  sub: string;
  email: string | null;
  name: string;
  groups: string[];
};

type Discovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
};

export const OIDC_COOKIE = "yow_oidc";
const COOKIE_PATH = "/login/oidc";
const FLOW_SECONDS = 600;
const DISCOVERY_TTL = 3600;

/** Reads the OIDC settings from Worker vars or process.env; undefined when OIDC is off. */
export function oidcConfigFromEnv(env: object): OidcConfig | undefined {
  const text = (key: string) => {
    const value = (env as Record<string, unknown>)[key];
    return typeof value === "string" && value.trim() ? value.trim() : undefined;
  };
  const issuer = text("OIDC_ISSUER");
  if (!issuer) return undefined;
  const clientId = text("OIDC_CLIENT_ID");
  const clientSecret = text("OIDC_CLIENT_SECRET");
  if (!clientId || !clientSecret)
    throw new Error("OIDC_ISSUER is set, so OIDC_CLIENT_ID and OIDC_CLIENT_SECRET are required");
  return {
    issuer,
    clientId,
    clientSecret,
    adminGroup: text("OIDC_ADMIN_GROUP"),
    allowedGroup: text("OIDC_ALLOWED_GROUP"),
    localLogin: text("YOW_LOCAL_LOGIN") === "1",
    providerName: text("OIDC_PROVIDER_NAME") ?? "Authentik",
    scopes: text("OIDC_SCOPES"),
  };
}

// Per isolate / process. Keyed by issuer so tests with several issuers do not collide.
const discoveryCache = new Map<string, { at: number; doc: Discovery }>();
const jwksCache = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

const nowSeconds = () => Math.floor(Date.now() / 1000);

async function discover(config: OidcConfig): Promise<Discovery> {
  const cached = discoveryCache.get(config.issuer);
  if (cached && nowSeconds() - cached.at < DISCOVERY_TTL) return cached.doc;
  const fetcher = config.fetch ?? fetch;
  const url = `${config.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`;
  const response = await fetcher(url, { headers: { Accept: "application/json" } });
  if (!response.ok) throw new Error(`OIDC discovery failed (${response.status})`);
  const doc = (await response.json()) as Partial<Discovery>;
  for (const key of ["issuer", "authorization_endpoint", "token_endpoint", "jwks_uri"] as const)
    if (typeof doc[key] !== "string" || !doc[key]) throw new Error(`OIDC discovery lacks ${key}`);
  // The issuer in the document must be the configured one (trailing slash aside).
  if (doc.issuer!.replace(/\/$/, "") !== config.issuer.replace(/\/$/, ""))
    throw new Error("OIDC discovery issuer does not match OIDC_ISSUER");
  for (const key of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    const endpoint = new URL(doc[key]!);
    if (endpoint.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname))
      throw new Error(`OIDC ${key} must use HTTPS`);
  }
  discoveryCache.set(config.issuer, { at: nowSeconds(), doc: doc as Discovery });
  return doc as Discovery;
}

function jwks(config: OidcConfig, uri: string) {
  const key = `${config.issuer} ${uri}`;
  let set = jwksCache.get(key);
  if (!set) {
    set = createRemoteJWKSet(new URL(uri), config.fetch ? { [customFetch]: config.fetch } : {});
    jwksCache.set(key, set);
  }
  return set;
}

/** Test hook: forget cached discovery documents and key sets. */
export function resetOidcCaches(): void {
  discoveryCache.clear();
  jwksCache.clear();
}

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const randomToken = () => base64url(crypto.getRandomValues(new Uint8Array(32)));

async function challengeOf(verifier: string): Promise<string> {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))),
  );
}

export function redirectUri(origin: string): string {
  return `${origin}/login/oidc/callback`;
}

function flowCookie(value: string, secure: boolean, maxAge: number): string {
  return `${OIDC_COOKIE}=${value}; HttpOnly; ${secure ? "Secure; " : ""}SameSite=Lax; Path=${COOKIE_PATH}; Max-Age=${maxAge}`;
}

/** Redirect to the provider. state, nonce and the PKCE verifier live in a short Lax cookie. */
export async function startLogin(config: OidcConfig, origin: string): Promise<Response> {
  const doc = await discover(config);
  const state = randomToken(),
    nonce = randomToken(),
    verifier = randomToken();
  const target = new URL(doc.authorization_endpoint);
  target.search = new URLSearchParams({
    response_type: "code",
    client_id: config.clientId,
    redirect_uri: redirectUri(origin),
    // Authentik delivers the groups claim through its own "groups" scope when
    // that mapping is attached; other providers ignore the unknown scope.
    scope: config.scopes ?? "openid profile email groups",
    state,
    nonce,
    code_challenge: await challengeOf(verifier),
    code_challenge_method: "S256",
  }).toString();
  return new Response(null, {
    status: 303,
    headers: {
      Location: target.href,
      "Cache-Control": "no-store",
      "Set-Cookie": flowCookie(`${state}.${nonce}.${verifier}`, origin.startsWith("https:"), FLOW_SECONDS),
    },
  });
}

/** Clears the flow cookie; send it with every callback response. */
export function clearFlowCookie(origin: string): string {
  return flowCookie("", origin.startsWith("https:"), 0);
}

export class OidcError extends Error {}

function flowFromCookie(request: Request): { state: string; nonce: string; verifier: string } | null {
  const raw = new RegExp(`(?:^|;\\s*)${OIDC_COOKIE}=([A-Za-z0-9_-]{43})\\.([A-Za-z0-9_-]{43})\\.([A-Za-z0-9_-]{43})(?:;|$)`).exec(
    request.headers.get("Cookie") ?? "",
  );
  return raw ? { state: raw[1], nonce: raw[2], verifier: raw[3] } : null;
}

function same(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const ASYMMETRIC = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];

/**
 * Validates the callback (state, code exchange with PKCE, ID token signature,
 * iss, aud, exp, nonce) and returns the identity. Throws OidcError with a
 * message safe to show.
 */
export async function finishLogin(config: OidcConfig, request: Request): Promise<OidcIdentity> {
  const url = new URL(request.url);
  const flow = flowFromCookie(request);
  if (!flow) throw new OidcError("Sign-in expired or was started in another browser. Please try again.");
  if (!same(url.searchParams.get("state") ?? "", flow.state))
    throw new OidcError("Sign-in state does not match. Please try again.");
  const providerError = url.searchParams.get("error");
  if (providerError) throw new OidcError(`The identity provider refused the sign-in (${providerError.slice(0, 80)}).`);
  const code = url.searchParams.get("code");
  if (!code) throw new OidcError("The identity provider returned no code.");

  const doc = await discover(config);
  const fetcher = config.fetch ?? fetch;
  const basic = btoa(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`);
  const tokenResponse = await fetcher(doc.token_endpoint, {
    method: "POST",
    headers: {
      Authorization: `Basic ${basic}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(url.origin),
      code_verifier: flow.verifier,
    }).toString(),
  });
  if (!tokenResponse.ok) throw new OidcError(`Token exchange failed (${tokenResponse.status}).`);
  const tokens = (await tokenResponse.json()) as { id_token?: unknown };
  if (typeof tokens.id_token !== "string") throw new OidcError("The identity provider returned no ID token.");

  let payload: JWTPayload;
  try {
    const header = JSON.parse(new TextDecoder().decode(
      Uint8Array.from(atob(tokens.id_token.split(".")[0].replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)),
    )) as { alg?: string };
    const options = { issuer: doc.issuer, audience: config.clientId, clockTolerance: 60 };
    // Authentik signs with the client secret (HS256) when the provider has no signing key.
    payload =
      header.alg === "HS256"
        ? (await jwtVerify(tokens.id_token, new TextEncoder().encode(config.clientSecret), { ...options, algorithms: ["HS256"] })).payload
        : (await jwtVerify(tokens.id_token, jwks(config, doc.jwks_uri), { ...options, algorithms: ASYMMETRIC })).payload;
  } catch (error) {
    if (error instanceof errors.JOSEError || error instanceof SyntaxError)
      throw new OidcError("The ID token is invalid.");
    throw error;
  }
  if (typeof payload.nonce !== "string" || !same(payload.nonce, flow.nonce))
    throw new OidcError("The ID token nonce does not match.");
  if (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== config.clientId)
    throw new OidcError("The ID token was issued for another client.");
  if (typeof payload.sub !== "string" || !payload.sub) throw new OidcError("The ID token has no subject.");

  const str = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const groups = Array.isArray(payload.groups)
    ? payload.groups.filter((g): g is string => typeof g === "string")
    : [];
  const email = str(payload.email);
  return {
    issuer: doc.issuer,
    sub: payload.sub,
    email,
    name: (str(payload.name) ?? str(payload.preferred_username) ?? email ?? payload.sub).slice(0, 100),
    groups,
  };
}
