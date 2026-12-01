/** OpenAPI description of /api/v1 and a script-free HTML rendering of it (the CSP forbids inline scripts). */
import { METRICS } from "./metrics.ts";
import { WEB_APP_VERSION } from "./version.ts";

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const errorResponse = (description: string) => ({
  description,
  content: { "application/json": { schema: ref("Error") } },
});
const profileParam = {
  name: "profile",
  in: "path",
  required: true,
  description: "Numeric profile ID or the three-letter short name (e.g. `ALX`). An ambiguous short name returns 409.",
  schema: { type: "string", examples: ["ALX", "5"] },
};
const common = {
  "401": errorResponse("Missing, invalid or revoked token."),
  "429": errorResponse("Too many failed attempts from this IP address; wait ten minutes."),
};
const metricKeys = METRICS.map((m) => m.key);

export function openApiSpec(origin: string) {
  return {
    openapi: "3.1.0",
    info: {
      title: "YOS app API",
      version: "1",
      description:
        "Read-only access to the measurements stored in YourOpenScale. Authenticate with a personal token created in Settings, \"App API tokens\", and send it as `Authorization: Bearer <token>`. A token can read all profiles and cannot change anything.\n\nA weigh-in can produce several measurement groups at the same time (for example weight plus a separate heart-rate group), so a group may lack weight. Absent metrics are omitted, never reported as zero.",
    },
    servers: [{ url: origin }],
    security: [{ bearer: [] }],
    paths: {
      "/api/v1/profiles": {
        get: {
          operationId: "listProfiles",
          summary: "List profiles",
          description: "All scale profiles, including inactive ones.",
          responses: {
            "200": {
              description: "The profiles.",
              content: {
                "application/json": {
                  schema: { type: "object", required: ["profiles"], properties: { profiles: { type: "array", items: ref("Profile") } } },
                  example: { profiles: [{ id: 5, name: "Alex", short_name: "ALX", height_cm: 180, sex: 0, birth_date: "1985-04-02", active: true }] },
                },
              },
            },
            ...common,
          },
        },
      },
      "/api/v1/profiles/{profile}/measurements": {
        get: {
          operationId: "listMeasurements",
          summary: "List measurements",
          description:
            "Measurement groups of one profile, newest first. Page through the history by passing `next_cursor` back as `cursor` with the same filters until it is `null`; groups with equal timestamps are never skipped.",
          parameters: [
            profileParam,
            { name: "limit", in: "query", description: "Groups per page.", schema: { type: "integer", minimum: 1, maximum: 1000, default: 100 } },
            { name: "since", in: "query", description: "Inclusive start date, UTC.", schema: { type: "string", format: "date", examples: ["2026-01-01"] } },
            { name: "until", in: "query", description: "Inclusive end date, UTC.", schema: { type: "string", format: "date", examples: ["2026-06-30"] } },
            { name: "metric", in: "query", description: "Only groups that contain this metric.", schema: { type: "string", enum: metricKeys } },
            { name: "cursor", in: "query", description: "`next_cursor` of the previous page.", schema: { type: "string", pattern: "^\\d+:\\d+$" } },
          ],
          responses: {
            "200": {
              description: "One page of measurements.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["profile", "measurements", "next_cursor"],
                    properties: {
                      profile: ref("Profile"),
                      measurements: { type: "array", items: ref("Measurement") },
                      next_cursor: { type: ["string", "null"], description: "Pass as `cursor` for the next page; `null` on the last page." },
                    },
                  },
                  example: {
                    profile: { id: 5, name: "Alex", short_name: "ALX", height_cm: 180, sex: 0, birth_date: "1985-04-02", active: true },
                    measurements: [
                      {
                        id: 3,
                        timestamp: "2026-11-24T06:41:10.000Z",
                        time_quality: "trusted",
                        received_at: "2026-11-24T06:41:12.000Z",
                        metrics: { weight_kg: 79, fat_ratio_pct: 21.4 },
                        measures: [{ type: 1, value: 79000, unit: -3 }, { type: 6, value: 2140, unit: -2 }],
                      },
                    ],
                    next_cursor: "1763966470:3",
                  },
                },
              },
            },
            "400": errorResponse("Invalid `limit`, date, `metric` or `cursor`."),
            "404": errorResponse("Unknown profile."),
            "409": errorResponse("Ambiguous short name."),
            ...common,
          },
        },
      },
      "/api/v1/profiles/{profile}/measurements/latest": {
        get: {
          operationId: "latestMeasurements",
          summary: "Latest value per metric",
          description: "The newest value of every metric the profile has ever recorded, each from its own newest group. Suited to widgets and menu-bar apps.",
          parameters: [profileParam],
          responses: {
            "200": {
              description: "Latest values keyed by metric key.",
              content: {
                "application/json": {
                  schema: {
                    type: "object",
                    required: ["profile", "latest"],
                    properties: {
                      profile: ref("Profile"),
                      latest: {
                        type: "object",
                        additionalProperties: {
                          type: "object",
                          required: ["value", "unit", "timestamp", "measurement_id"],
                          properties: {
                            value: { type: "number" },
                            unit: { type: "string", examples: ["kg"] },
                            timestamp: { type: ["string", "null"], format: "date-time" },
                            measurement_id: { type: "integer" },
                          },
                        },
                      },
                    },
                  },
                  example: {
                    profile: { id: 5, name: "Alex", short_name: "ALX", height_cm: 180, sex: 0, birth_date: "1985-04-02", active: true },
                    latest: {
                      weight_kg: { value: 79, unit: "kg", timestamp: "2026-11-24T06:41:10.000Z", measurement_id: 3 },
                      heart_rate_bpm: { value: 62, unit: "bpm", timestamp: "2026-11-24T06:41:10.000Z", measurement_id: 4 },
                    },
                  },
                },
              },
            },
            "404": errorResponse("Unknown profile."),
            "409": errorResponse("Ambiguous short name."),
            ...common,
          },
        },
      },
      "/api/v1/profiles/{profile}/metrics": {
        get: {
          operationId: "listMetrics",
          summary: "List available metrics",
          description: "Metrics the profile has recorded (weight is always listed). Use `key` as the `metric` filter.",
          parameters: [profileParam],
          responses: {
            "200": {
              description: "The metrics.",
              content: {
                "application/json": {
                  schema: { type: "object", required: ["metrics"], properties: { metrics: { type: "array", items: ref("Metric") } } },
                  example: { metrics: [{ type: 1, key: "weight_kg", label: "Weight", unit: "kg" }, { type: 11, key: "heart_rate_bpm", label: "Heart Rate", unit: "bpm" }] },
                },
              },
            },
            "404": errorResponse("Unknown profile."),
            "409": errorResponse("Ambiguous short name."),
            ...common,
          },
        },
      },
    },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "Personal token (`yos_…`) from Settings, \"App API tokens\"." } },
      schemas: {
        Error: { type: "object", required: ["error"], properties: { error: { type: "string" } } },
        Profile: {
          type: "object",
          required: ["id", "name", "short_name", "height_cm", "sex", "birth_date", "active"],
          properties: {
            id: { type: "integer" },
            name: { type: "string" },
            short_name: { type: "string", description: "Three-letter short name." },
            height_cm: { type: "number" },
            sex: { type: "integer", description: "0 = male, 1 = female (as stored by the scale)." },
            birth_date: { type: ["string", "null"], format: "date" },
            active: { type: "boolean" },
          },
        },
        Measurement: {
          type: "object",
          required: ["id", "timestamp", "time_quality", "received_at", "metrics", "measures"],
          properties: {
            id: { type: "integer" },
            timestamp: { type: ["string", "null"], format: "date-time", description: "Device time; `null` when the scale clock is not trusted." },
            time_quality: { type: "string", enum: ["trusted", "untrusted"], description: "Untrusted groups are ordered by `received_at`." },
            received_at: { type: "string", format: "date-time", description: "When the server received the group." },
            metrics: {
              type: "object",
              description: "Named whole-body values as JSON numbers. Only metrics actually received are present.",
              properties: Object.fromEntries(METRICS.map((m) => [m.key, { type: "number", description: `${m.label} (${m.unit})` }])),
            },
            measures: {
              type: "array",
              description: "Raw entries. The physical value is `value × 10^unit`. Unknown types are kept as received.",
              items: {
                type: "object",
                required: ["type", "value", "unit"],
                properties: { type: { type: "integer" }, value: { type: "integer" }, unit: { type: "integer" }, position: { type: "integer" } },
              },
            },
          },
        },
        Metric: {
          type: "object",
          required: ["type", "key", "label", "unit"],
          properties: { type: { type: "integer", description: "Withings measure type." }, key: { type: "string", enum: metricKeys }, label: { type: "string" }, unit: { type: "string" } },
        },
      },
    },
  };
}

const esc = (v: unknown) =>
  String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const md = (text: string) => esc(text).replace(/`([^`]+)`/g, "<code>$1</code>").replace(/\n\n/g, "</p><p>");

type Param = { name: string; in: string; required?: boolean; description?: string; schema?: Record<string, any> };
const typeOf = (s: Record<string, any> = {}) =>
  s.enum ? `enum: ${s.enum.slice(0, 4).join(", ")}${s.enum.length > 4 ? ", …" : ""}` : [s.type].flat().join(" | ") + (s.format ? ` (${s.format})` : "") + (s.default !== undefined ? `, default ${s.default}` : "");

export function docsHtml(origin: string): string {
  const spec = openApiSpec(origin);
  const ops = Object.entries(spec.paths).map(([path, item]) => {
    const op = (item as Record<string, any>).get;
    const params: Param[] = op.parameters ?? [];
    const rows = params
      .map((p) => `<tr><td><code>${esc(p.name)}</code></td><td>${esc(p.in)}${p.required ? ", required" : ""}</td><td>${esc(typeOf(p.schema))}</td><td>${md(p.description ?? "")}</td></tr>`)
      .join("");
    const example = op.responses["200"].content["application/json"].example;
    const sample = path.replace("{profile}", "ALX") + (path.endsWith("/measurements") ? "?limit=10&metric=weight_kg" : "");
    const errors = Object.entries(op.responses)
      .filter(([code]) => code !== "200")
      .map(([code, r]) => `<li><code>${code}</code> ${esc((r as any).description)}</li>`)
      .join("");
    return `<section id="${esc(op.operationId)}"><h2><span class="verb">GET</span> <code>${esc(path)}</code></h2><p>${md(op.description)}</p>${
      rows ? `<table><thead><tr><th>Parameter</th><th>In</th><th>Type</th><th>Description</th></tr></thead><tbody>${rows}</tbody></table>` : ""
    }<h3>Example</h3><pre>curl -H "Authorization: Bearer $YOS_TOKEN" \\\n  "${esc(origin + sample)}"</pre><pre>${esc(JSON.stringify(example, null, 2))}</pre><h3>Errors</h3><ul>${errors}</ul></section>`;
  });
  const metricRows = METRICS.map((m) => `<tr><td><code>${m.key}</code></td><td>${esc(m.label)}</td><td>${esc(m.unit)}</td><td>${m.type}</td></tr>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>YOS app API</title><style>
:root{--bg:#fff;--fg:#1c2024;--muted:#5b6672;--line:#d9dee3;--code:#f3f5f7;--accent:#0b6e4f}
@media(prefers-color-scheme:dark){:root{--bg:#14171a;--fg:#e6e9ec;--muted:#9aa5b1;--line:#2c333a;--code:#1d2226;--accent:#4cc38a}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.55 system-ui,sans-serif}
main{max-width:56rem;margin:0 auto;padding:1.5rem 1rem 4rem}
h1{margin:.2rem 0}h2{margin-top:2.5rem;font-size:1.15rem}h3{font-size:.95rem;color:var(--muted);margin-bottom:.3rem}
code,pre{font:.85rem ui-monospace,monospace;background:var(--code);border-radius:4px}code{padding:.1rem .3rem}
pre{padding:.8rem;overflow-x:auto}table{border-collapse:collapse;width:100%;display:block;overflow-x:auto}
th,td{text-align:left;border-bottom:1px solid var(--line);padding:.4rem .6rem;vertical-align:top}
.verb{color:var(--accent);font-weight:700}nav a{margin-right:1rem;color:var(--accent)}.muted{color:var(--muted)}
</style></head><body><main><h1>YOS app API</h1><p class="muted">Version 1 · app ${esc(WEB_APP_VERSION)} · <nav style="display:inline"><a href="/api/v1/openapi.json">openapi.json</a></nav></p>
<p>${md(spec.info.description)}</p>
<h2>Authentication</h2><p>Create a token in <b>Settings → App API tokens</b>. It is shown once. Send it with every request: <code>Authorization: Bearer yos_…</code>. Wrong tokens are rate limited per IP address (HTTP 429). Errors are JSON: <code>{"error": "…"}</code>.</p>
${ops.join("")}
<h2>Metric keys</h2><table><thead><tr><th>Key</th><th>Label</th><th>Unit</th><th>Type</th></tr></thead><tbody>${metricRows}</tbody></table>
<p class="muted">Raw <code>measures</code> keep unknown types as received; the physical value is <code>value × 10^unit</code>.</p>
</main></body></html>`;
}
