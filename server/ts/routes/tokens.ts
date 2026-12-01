/** Session-protected management of the /api/v1 Bearer tokens (JSON, for the settings UI and curl with a cookie). */
import { sha256Hex } from "../api_v1.ts";
import { t } from "../i18n/index.ts";
import { escapeHtml as e } from "../ui.ts";
import type { ForkCtx } from "./index.ts";
import { equal } from "./util.ts";

const COLLECTION = "/api/ui/tokens";
const REVOKE = /^\/api\/ui\/tokens\/(\d+)\/revoke$/;
const FORM_COLLECTION = "/settings/tokens";
const FORM_REVOKE = /^\/settings\/tokens\/(\d+)\/revoke$/;

const reply = (body: unknown, status = 200) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Only called after the sign-in check. Tokens belong to the signed-in account. */
function accountOf(ctx: ForkCtx): number {
  if (!ctx.principal) throw new Error("Signed-in route without principal");
  return ctx.principal.accountId;
}

async function mint(ctx: ForkCtx, name: string) {
  const token = `yos_${Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) => b.toString(16).padStart(2, "0")).join("")}`;
  const created = Math.floor(Date.now() / 1000);
  const result = await ctx.db
    .prepare("INSERT INTO api_tokens(name,token_hash,created_at,account_id) VALUES(?,?,?,?)")
    .bind(name, await sha256Hex(token), created, accountOf(ctx))
    .run();
  return { id: result.meta.last_row_id, name, token, created_at: created };
}

const revokeToken = async (ctx: ForkCtx, id: number) =>
  (await ctx.db
    .prepare("UPDATE api_tokens SET revoked_at=? WHERE id=? AND account_id=? AND revoked_at IS NULL")
    .bind(Math.floor(Date.now() / 1000), id, accountOf(ctx))
    .run()).meta.changes > 0;

/** Plain HTML form posts from the settings page (no client script needed). */
async function handleTokenForm(ctx: ForkCtx): Promise<Response | null> {
  const revoke = FORM_REVOKE.exec(ctx.path);
  if (ctx.method !== "POST" || (ctx.path !== FORM_COLLECTION && !revoke)) return null;
  if (!ctx.loggedIn || !ctx.adminConfigured) return ctx.go(ctx.adminConfigured ? "/login" : "/setup");
  const form = await ctx.request.formData();
  if (!equal(String(form.get("_csrf") ?? ""), ctx.csrf)) return new Response("Invalid CSRF token", { status: 403 });
  if (revoke) {
    await revokeToken(ctx, Number(revoke[1]));
    return ctx.go("/settings", t("tok.revokedNotice"));
  }
  const name = String(form.get("name") ?? "").trim().slice(0, 80);
  if (!name) return ctx.go("/settings", t("tok.nameRequired"));
  const created = await mint(ctx, name);
  const body = `<section class="card"><h1>${e(t("tok.newTitle"))}</h1><p>${e(t("tok.newText"))}</p><pre class="code" tabindex="0">${e(created.token)}</pre><p><a href="/settings">${e(t("tok.back"))}</a></p></section>`;
  const response = ctx.page(t("tok.newTitle"), body, "/settings");
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export async function handleTokenRoute(ctx: ForkCtx): Promise<Response | null> {
  const html = await handleTokenForm(ctx);
  if (html) return html;
  const revoke = REVOKE.exec(ctx.path);
  if (ctx.path !== COLLECTION && !revoke) return null;
  if (!ctx.loggedIn || !ctx.adminConfigured) return reply({ error: "sign in required" }, 401);

  if (ctx.method === "GET" && ctx.path === COLLECTION) {
    const tokens = (
      await ctx.db
        .prepare("SELECT id,name,created_at,last_used_at,revoked_at FROM api_tokens WHERE account_id=? ORDER BY id DESC")
        .bind(accountOf(ctx))
        .all()
    ).results;
    return reply({ tokens });
  }
  if (ctx.method !== "POST") return reply({ error: "Method not allowed" }, 405);
  const form = await ctx.request.formData();
  if (!equal(String(form.get("_csrf") ?? ""), ctx.csrf)) return reply({ error: "Invalid CSRF token" }, 403);

  if (revoke) {
    return (await revokeToken(ctx, Number(revoke[1]))) ? reply({ ok: true }) : reply({ error: "Unknown or already revoked token" }, 404);
  }
  const name = String(form.get("name") ?? "").trim().slice(0, 80);
  if (!name) return reply({ error: "name required" }, 400);
  // The clear text is returned exactly once.
  return reply(await mint(ctx, name), 201);
}
