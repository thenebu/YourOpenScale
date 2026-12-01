# App API v1 (read-only)

Live documentation: `/api/v1/docs` (HTML) and `/api/v1/openapi.json` (OpenAPI 3.1),
both readable without a token. They are generated from `server/ts/api_v1_docs.ts`.

Authentication: `Authorization: Bearer yos_...`. Create a token in the web UI under
Settings, "App API tokens" (the clear text is shown once), or via
`POST /api/ui/tokens` with form fields `name` and `_csrf`. List with `GET /api/ui/tokens`, revoke with
`POST /api/ui/tokens/{id}/revoke`. Tokens currently see all profiles. Failed
attempts are rate limited per IP (HTTP 429). Errors are `{ "error": "..." }`.

```sh
curl -H "Authorization: Bearer $YOS_TOKEN" https://YOUR_SERVER/api/v1/profiles/ALX/measurements/latest
```

| Endpoint | Result |
| --- | --- |
| `GET /api/v1/profiles` | `profiles[]`: `id`, `name`, `short_name`, `height_cm`, `sex`, `birth_date`, `active` |
| `GET /api/v1/profiles/{id\|ABC}/measurements` | `measurements[]`, `next_cursor`. Query: `limit` (1-1000, default 100), `since`/`until` (inclusive UTC `YYYY-MM-DD`), `metric` (key from `/metrics`), `cursor` |
| `GET /api/v1/profiles/{id\|ABC}/measurements/latest` | `latest{metric_key: {value, unit, timestamp, measurement_id}}` |
| `GET /api/v1/profiles/{id\|ABC}/metrics` | `metrics[]`: `type`, `key`, `label`, `unit` |

A measurement has `id`, `timestamp` (ISO, `null` when the device clock is not
trusted), `time_quality`, `received_at`, `metrics` (named JSON numbers) and
`measures` (raw `type`/`value`/`unit`; physical value is `value x 10^unit`).
Newest first. A weigh-in can produce several groups with the same time, so a
group may lack weight; absent metrics are omitted, never zero. Pass
`next_cursor` back as `cursor` until it is `null`.
