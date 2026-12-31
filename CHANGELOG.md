# Changelog

All notable changes to YourOpenScale are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- Scale battery level: stored from every Wi-Fi session (`batterylvl`, migration 0013 `scales.battery_level`/`battery_at`), shown on the dashboard and the Scales page; green above 50 %, amber down to 21 %, red with "Replace batteries" at 20 % or less. Included in backups; older backups restore with no level. Idea from upstream PR #26. The readings page shows the same battery strip.
- Battery history (migration 0014): each reading stores the level reported in the session that uploaded it (new "Battery" column in the readings tables), and every reported level goes into `battery_log`. The Scales page shows the level over time and, since the last battery change, the drain per month and the estimated dates for 20 % and empty. Both are in backups; older backups restore without them.
- Trash button on every reading the signed-in account may delete (readings of its own profiles and unassigned readings it can see), on the readings page and the per-person raw readings. Profiles shared read-only show none. Deleting a person's latest weigh-in moves the scale's recognition weight to the newest remaining one.
- Scale screens per person (Manage → Users → Edit): choose which screens a Body+ (WBS05) or Body Cardio (WBS04) shows after a weigh-in, and in which order. The Body+ only records body composition while at least one of fat, water, bone or muscle is shown; the form says so. Migration 0015 (`scale_users.screens`), in backups. Ported from upstream PRs #49 and #81.
- Body type per person, standard or athlete, for the scale's body-fat calculation (WBS05, WBS04). Migration 0016 (`users.body_type`), in backups and account exports. Ported from upstream PR #94.
- The Firmware Bridge page shows one `uvx` command that starts the bridge without a checkout.
- Enlarge button on every chart (except the calendar): the chart fills the whole screen; closes with the button, Escape or the browser back button.

### Changed
- Year-over-year chart: one smoothed trend line per year (daily values in the tooltip), long gaps break the line. Up to three years are drawn in validated series colours (violet, orange, green; the current year always violet), the rest thin and grey; the legend toggles years and remembers the choice. New tokens `--chart-series-1..3`.
- Monthly composition: stack order fat, other lean, muscle, bone (bone next to lean failed colour-blind checks); the water line uses the text colour instead of a blue close to lean mass.
- Records are compact tiles: 12-month and all-time low/high side by side, then the other records in the same style; green with a down arrow for lower weight, red with an up arrow for higher. New `high12m` record.
- The footer version links to the YourOpenScale repository; GitHub links stay visible in the installed app.

### Fixed
- Lowest/highest records use every reading of a day and ignore the morning-only filter, so a lighter afternoon weigh-in is no longer missed.
- The synthetic dev server assigns its profiles to the admin account, so they are visible again.
- A Body+ (WBS05) that was factory reset, or never set up with Withings, measures body composition again instead of weight only: every session now carries the setup settings `imt`, `f` and `g` (also for the WBS04), from the scale's stored capture or, without one, defaults with standard gravity. The weight can shift slightly once. Ported from upstream PR #85.
- `tools/deploy.sh` retries the smoke check for about 30 seconds, so a proxy that briefly answers 404 after the restart no longer triggers a rollback.
- Bridge: Wi-Fi setup no longer fails on a scale without stored Wi-Fi, for example a Body+ after a factory reset; a failed Bluetooth connect shows its real cause; the Body+ can be probed and updated over Bluetooth Classic; the bridge starts on Intel Macs. The update progress no longer flickers between two texts. Ported from upstream PRs #17, #34, #28, #46 and #111.

### Security
- `ws` updated to 8.23.4 (CVE-2026-140009, memory exhaustion through ping floods).

## [1.3.0] - 2026-12-01

### Added
- Single sign-on with Authentik or any OpenID Connect provider (`OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`; Authorization Code flow with PKCE, ID token checked with `jose`). Accounts are created at the first sign-in and matched by issuer and subject. Members of `OIDC_ADMIN_GROUP` are admins, `OIDC_ALLOWED_GROUP` limits who may sign in. The first admin can take over the existing household data. See `docs/oidc-authentik.md`.
- Accounts own profiles (migration 0012: `accounts`, `users.account_id`, `profile_shares`). Every page, the CSV export, `/api/ui/*` and `/api/v1` show only the profiles of the signed-in account and profiles shared with it; other profiles answer 404. Admin is a device and firmware role without access to other accounts' measurements. A route matrix test checks all of this.
- The weight unit is stored per account.
- Sharing: the owner shares a profile read-only with other accounts or transfers it, in the profile's edit dialog. Grantees see shared profiles marked in the navigation and can remove them in Settings.
- Personal API tokens also work as the Sync API password (`reader:<token>`), scoped to the token's account; `YOW_LEGACY_SYNC_PASSWORD=0` turns off the household password.
- Settings → My data: export and import of the account's own profiles, measurements and goals (`YOS-account-v1`); imports always create new profiles.
- Manage → Accounts (admins with OIDC): list accounts with profile counts, disable and enable them. Disabling signs out at once and stops the account's tokens.
- Read-only app API under `/api/v1` (profiles, measurements with cursor paging, latest value per metric, metrics) with personal Bearer tokens. Tokens are created and revoked in Settings ("App API tokens") or via `/api/ui/tokens` (session + CSRF) and stored hashed in the new `api_tokens` table (migration 0011). The Sync API is unchanged. Documentation is served at `/api/v1/docs` and `/api/v1/openapi.json`. See `contracts/app-api/v1/README.md`.

### Changed
- Without OIDC nothing changes: existing profiles, sessions and API tokens belong to account 1.
- With OIDC the password login and `/setup` are off (`YOW_LOCAL_LOGIN=1` keeps the password as emergency access), the full backup is no longer offered in Settings, and the Sync API password reaches only the profiles of account 1.

## [1.2.1] - 2026-11-22

### Changed
- Overview summary redesigned: the trend weight is a large tile with its change underneath, the other tiles share one height with aligned values, and the summary sentences are a two-column card instead of one text block. The "Weigh-ins in range" tile is now just "Weigh-ins".
- README rewritten for this fork (what it adds, goal projection, screenshots with demo data, license section). Deploy settings now live in the git-ignored `tools/deploy.local.env`.

### Added
- `THIRD-PARTY-NOTICES.md` with the licenses of bundled software.
- `tools/deploy.sh`: one-command deploy with tests, DB backup, healthcheck wait, smoke check, automatic rollback and pruning, plus `rollback` and `status`.
- Container healthcheck in the Dockerfile.

## [1.2.0] - 2026-11-22

### Changed
- Goal projection for weight loss now assumes the pace eases off as you approach a healthy weight, even when the history shows no curve yet. The assumed floor depends on height, age (older: higher floor) and, when measured, body fat (leaner: floor closer to your weight). The straight line is shown as the earliest date. A curve fitted to your own data still takes precedence.

## [1.1.0] - 2026-11-22

### Changed
- Goal projection no longer assumes a straight line. Since the goal start it fits a flattening curve (fast progress first, slower later), so the predicted date is more realistic. Short or straight histories still use the linear rate.

### Added
- New projection status "levels off": when the goal lies beyond the level the curve settles at, the card shows that level instead of a date.

## [1.0.0] - 2026-11-22

First release of YourOpenScale, a fork of YourOwnWeigh by Tom Anthony (MIT).

### Added
- Redesigned web UI: new navigation (primary links plus a grouped "Manage" menu), dashboard, readings and admin pages, light and dark themes.
- Charts and analysis on each person's overview.
- Installable PWA with offline page and service worker.
- Import of Withings data exports.
- Own SemVer versioning, shown in the footer, with this changelog.
- Goal start date and start weight. The goal form has a start date (default: today or the stored one) and an optional start weight; left empty, the start weight is taken from your trend on that day (fallback: nearest weigh-in, then your reference weight). Progress is measured from there and shown as "since <date>" on the dashboard and overview.
- German interface (informal "du") next to English. The language follows the `yos_lang` cookie, then the browser's Accept-Language, then English. An EN | DE switch sits in the footer (also on the sign-in and setup pages) and in Settings. Numbers, dates, chart tooltips, analysis sentences, flash messages and the offline page follow the language; CSV exports stay machine-readable.
- Date and time format preferences in Settings (Display), independent of the language: date as automatic, 22.11.2026, 2026-11-22, 11/22/2026 or 22/11/2026; time as automatic, 24-hour or 12-hour. Stored in the `yos_datefmt` and `yos_timefmt` cookies (also usable logged out via `GET /prefs`). Tables, texts, chart tooltips and day axis labels follow them; CSV, JSON, URLs and `<time datetime>` stay ISO. Automatic keeps 22 Nov 2026 in English and 22.11.2026 in German.
- Dev server forwards the language, theme and date format cookies so the e2e suite can exercise both languages.

### Changed
- Renamed the product to YourOpenScale (short name YOS). Protocol, firmware, bridge, environment-variable and database identifiers keep their original names.

### Known gaps
- Status and error messages that firmware.js builds at runtime, and technical validation errors for scale captures, stay English.
