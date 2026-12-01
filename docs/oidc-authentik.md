# Single sign-on with Authentik (OIDC)

YourOpenScale can use Authentik, or any other OpenID Connect provider, instead of
the shared admin password. With OIDC every person signs in with their own account
and sees only their own profiles and measurements.

## What changes

| | Without OIDC | With OIDC |
| --- | --- | --- |
| Sign-in | One admin password | Authentik account |
| Profiles | Everyone sees all | Each account sees its own (plus profiles shared with it) |
| Admin | Everything | Scales, firmware, bridge. **No** access to other accounts' measurements |
| Sharing | – | The owner shares a profile read-only with other accounts, or transfers it (*Manage → People → Edit*) |
| Backup in Settings | Full household | *My data*: export and import of the account's own profiles. Full backup: the SQLite file or the D1 database |
| Sync API (`reader:<password>`) | Household password, all profiles | Personal token as password: own and shared profiles. The household password still reaches account 1 unless `YOW_LEGACY_SYNC_PASSWORD=0` |
| App API tokens (`/api/v1`) | All profiles | Own and shared profiles of the token's account |
| Accounts | – | *Manage → Accounts* (admins): list, disable, enable |

The scale itself is unchanged. Profile short names on a shared scale's display
are visible to everyone standing in front of it, so do not use full names for
profiles on a shared scale.

## 1. Authentik

1. **Applications → Providers → Create → OAuth2/OpenID Provider**
   - Client type: *Confidential*
   - Redirect URIs: `https://<your-yos-host>/login/oidc/callback` (strict)
   - Signing key: choose a certificate (RS256). Without one Authentik signs with
     the client secret (HS256); YourOpenScale accepts both.
   - Scopes: `openid`, `email`, `profile`, and a `groups` scope mapping
     (`return {"groups": [g.name for g in request.user.all_groups()]}`).
     YourOpenScale requests the scope `groups`.
2. **Applications → Create**, slug for example `yos`, provider from step 1.
3. Groups: create `yos-admins` for the people who manage scales and firmware.
   Optionally create `yos-users` and bind it to the application, or set
   `OIDC_ALLOWED_GROUP`, so that only its members can sign in.

The issuer is `https://<authentik-host>/application/o/<slug>/` (with the trailing
slash, exactly as shown in the provider overview as "OpenID Configuration Issuer").

## 2. YourOpenScale

| Variable | Required | Meaning |
| --- | --- | --- |
| `OIDC_ISSUER` | yes | Issuer URL, turns OIDC on |
| `OIDC_CLIENT_ID` | yes | Client ID of the provider |
| `OIDC_CLIENT_SECRET` | yes | Client secret (Workers: `wrangler secret put`) |
| `OIDC_ADMIN_GROUP` | no | Members are admins. Checked at every sign-in, so removing someone from the group takes effect at their next sign-in, and the admin flag is read live for every request |
| `OIDC_ALLOWED_GROUP` | no | Only members may sign in |
| `OIDC_PROVIDER_NAME` | no | Button label, default `Authentik` |
| `OIDC_SCOPES` | no | Requested scopes, default `openid profile email groups` |
| `YOW_LOCAL_LOGIN` | no | `1` keeps the old admin password as emergency access to account 1 |
| `YOW_LEGACY_SYNC_PASSWORD` | no | `0` turns off the household Sync API password; only personal tokens work |

Docker: put them in `docker/.env`. Node: environment variables of
`npm run server:start`. Cloudflare: `vars` in `wrangler.jsonc` plus a secret for
`OIDC_CLIENT_SECRET`.

## 3. First sign-in on an existing installation

The upgrade moves all existing profiles to account 1 ("Legacy admin"). The first
person from `OIDC_ADMIN_GROUP` who signs in is asked whether to **take over the
existing data**. Taking over links account 1 to that Authentik account; starting
empty creates a new account and leaves account 1 unlinked. Everyone else gets a
new, empty account at their first sign-in and creates their profiles under
*Manage → People*.

After the takeover the admin owns every existing profile. Once the other people
have signed in once, hand each their profile with *Manage → People → Edit →
Give this profile to*. Their measurements move with it. Apple Health shortcuts
then need a personal token of the new owner as password.

Accounts are matched by issuer and subject (`sub`), never by e-mail address.

## Troubleshooting

- **"Sign-in state does not match" / "Sign-in expired"**: the sign-in took longer
  than ten minutes, or it started on another host name than the callback.
  `YOW_PUBLIC_ORIGIN` (Docker) must equal the host in the redirect URI.
- **"Token exchange failed (401)"**: wrong client secret, or the redirect URI in
  Authentik differs from `https://<host>/login/oidc/callback`.
- **Admins do not get the admin pages**: the ID token has no `groups` claim.
  Attach the `groups` scope mapping to the provider (or set `OIDC_SCOPES` to
  the scope your provider uses for groups).
