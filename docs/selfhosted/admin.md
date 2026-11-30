---
title: "TypeRelay backend administration"
description: "Administer TypeRelay accounts, plans, limits, email templates, system settings, audit logs, and permanent deletion through the backend panel."
---

# Backend administration

Open `/admin` on the origin configured by `APP_URL`. System administrators use a separate, eight-hour session. Account owners, desktop credentials, API tokens, and MCP grants cannot authorize admin endpoints. Custom domains cannot serve the admin panel.

Development Compose, including dbh, uses `SYSADMIN_EMAIL=sysadmin@localhost` and `SYSADMIN_PASSWORD=sysadminpassword`. Production requires both variables through the deployment's environment/secret manager and has no default credentials. Rotating either invalidates existing admin sessions. Login is limited to ten attempts per fifteen minutes per IP. All admin mutations require the session's CSRF token, including requests with an Authorization header.

## Accounts

Use the left sidebar to switch account statuses. Email Templates and Settings also use left-side navigation; switching their panels preserves unsaved edits. Email templates edit directly in the right-hand pane. Audit Logs keeps its filter/table layout.

Search by name, account ID, or owner email. Filter by billing plan or active, suspended, deleting, and failed state. Results contain 50 accounts per page. User counts represent memberships; active snippet counts exclude snippets inside trashed libraries. Details include trash, groups, invitations, credentials, assets, storage bytes, members, and custom-domain state.

Create accounts with an owner name/email, a generated read-only password, and a required complimentary Free, Pro, or Team plan. Copy the password before closing the form; only its bcrypt hash is stored. Existing user emails are rejected without creating partial account data or resetting credentials. The optional signup confirmation email is off by default and uses the normal 15-minute, single-use signup template to sign the owner into the already-active account. Billing initialization and optional email delivery run after database provisioning; failures appear as warnings while password login remains available. Editing a shared owner's identity affects every account they belong to. Email changes invalidate existing browser authentication and pending verification links.

Suspension blocks account access from web, desktop, API, and MCP without canceling subscriptions. Reactivation restores access.

Complimentary plan and resource-limit overrides are separate from Stripe subscription fields. Blank inherits the normal entitlement; zero means unlimited. Overrides survive Stripe webhooks. Clearing overrides restores the ordinary billing/self-hosted entitlements. Changes do not charge, refund, or alter a Stripe subscription. Existing content remains when limits decrease; further increases are checked against the new limits.

The user export contains one row per membership and escapes CSV formula prefixes.

## Email templates and settings

Mailtwine-style defaults cover sign-in, signup verification, email changes, password resets, and invitations, with Type Relay branding and matching expiry times (15 minutes for authentication links; 7 days for invitations). Edit the subject, HTML body, and plain-text fallback. `{{url}}` is required in each non-empty body; other available variables appear below the editor. HTML variables are escaped. Leave HTML blank for plain-text-only delivery.

Preview uses sample names and an inert example URL in a sandboxed frame that blocks scripts, forms, and remote resources. Test-send uses the saved template. Reset restores built-in defaults. Genuine saved customizations remain intact; old link-only placeholder bodies automatically use the complete defaults. Token generation and expiration remain unchanged.

The Managani integration uses `@managani/node`, with base URL, public site key, enable/disable, and a masked server secret. Set `GIT_ENCRYPTION_KEY` to 32 bytes or 64 hexadecimal characters before saving a secret. Secrets use AES-256-GCM; back up the key alongside deployment secrets. A blank replacement keeps the current secret; clearing is explicit. Managani failures do not fail application requests.

Signed-in web events include the current workspace ID and stable feature and section keys, such as `libraries`, `search`, or `news`. They use the `in_app` surface. Library, snippet, personal abbreviation, conflict, move, and import forms use the context of the open form, including its Save, Move, or Import button. Opening What's new or returning to the workspace in the same browser tab records one pageview per transition.

TypeRelay signs the workspace's effective plan code with the customer identity. When billing is enabled and the account status is known, Managani can separate free, paid, and trial activity while still showing the plan code, such as `pro` during a Pro trial. Billing classification stays unknown when billing is disabled or payment status is unavailable.

Custom JavaScript and CSS execute only on the signed-in application page. Enter source without script/style tags. External origins must be listed explicitly, one HTTP(S) origin per line; production requires HTTPS. The application adds nonces and those origins to its CSP. Admin, login, signup, and OAuth pages never include this code or the Managani widget.

Audit Logs combines API audit records and admin actions. Filter by account, actor, action, result, and date. Passwords, credentials, verification URLs, and custom-code bodies are excluded. API logs retain their existing 90-day expiration. Account purge removes account-scoped audit records.

## Permanent account deletion

Deletion requires typing the exact account ID. It immediately closes account access and queues durable cleanup. The scheduler checks queued deletions every minute. The app and scheduler must share the same `WHITE_LABEL_ASSETS_DIR` filesystem; the supplied Compose files share `/data`.

Cleanup drains active writes/jobs, cancels subscriptions and schedules, expires open Checkout sessions, removes the verified Cloudflare hostname and branding directory, and hard-deletes account-owned records. This includes trash/tombstones, snippet assets, credentials and indirect OAuth tokens, sync receipts, conflicts, tickets, audit records, and historical migration payloads. Users with no remaining account membership are removed with their passkeys and security tickets. Their browser sessions stop authenticating immediately and expire under normal session retention. Shared users, other accounts, global OAuth registrations, and migration completion markers remain.

Pending hostname entries do not authorize external domain deletion. Cleanup leaves unverified Cloudflare resources untouched so it cannot remove another account's domain.

Domain cleanup checks the exact hostname, account and claim metadata before deleting a provider record. An unresolved create or delete retains its reservation and cleanup details; account purge keeps the account inaccessible until reconciliation succeeds. Retry purge after resolving the provider state. A timeout or empty hostname lookup alone does not prove that an earlier create failed.

Legacy records with a saved provider ID but no account and claim metadata require operator reconciliation. Preserve the saved ID and reservation, confirm ownership using that exact provider record, and reconcile its metadata during a maintenance window before retrying domain changes or purge. Do not adopt records from a hostname-only search, relabel another account's record, or clear pending actions solely because they are old.

Cleanup uses a renewable database lease. Crashed request/worker leases expire after five minutes; a restarted scheduler resumes unfinished work. Failures stay inaccessible and appear in Accounts with a Retry purge action. The account record is removed only after database/file verification. Repeated cleanup tolerates already-missing external resources.

Historical Helpmonks/Managani data, Stripe financial records, infrastructure backups, and offline desktop copies are outside this purge. Desktop access is revoked; no remote erasure of offline copies is promised. No production deployment or destructive cleanup of existing accounts is performed during installation.

## Private HTTP interface

These endpoints use the admin session cookie, not public API authentication. Mutations send `X-CSRF-Token`. JSON errors contain `error`; unavailable authentication returns 401, forbidden origin/CSRF returns 403, missing resources return 404, and stale account revisions return 409.

| Method | Path | Behavior |
| --- | --- | --- |
| POST | `/admin/login`, `/admin/logout` | Establish/end admin session |
| GET | `/admin/api/accounts` | `q`, `plan`, `status`, `page`; paginated accounts and counts |
| POST | `/admin/api/accounts` | `name`, `owner_name`, `owner_email`, generated `password`, `plan`, boolean `send_signup_email`; create account |
| GET / PUT | `/admin/api/accounts/:id` | Detail/update; PUT accepts `revision`, names/email, `is_active`, `override` |
| DELETE | `/admin/api/accounts/:id` | `{ confirmation: accountId }`; queue purge, HTTP 202 |
| GET | `/admin/api/accounts/:id/deletion` | Current row/progress or `{ deleted: accountId }` |
| POST | `/admin/api/accounts/:id/deletion/retry` | Requeue failed cleanup, HTTP 202 |
| GET | `/admin/api/users.csv` | User membership export |
| GET | `/admin/api/accounts/new/form`, `/admin/api/accounts/:id/form` | Pug form fragments |
| GET | `/admin/api/email-templates/:key/form` | Template form fragment |
| PUT | `/admin/api/email-templates/:key` | Save `subject`, `text`, and optional `html` |
| POST | `/admin/api/email-templates/:key/preview` | Render supplied subject/text/html with example variables and a sandboxed preview document |
| POST | `/admin/api/email-templates/:key/test` | Send saved template to `email` |
| POST | `/admin/api/email-templates/:key/reset` | Restore default |
| GET | `/admin/api/settings` | Masked integration settings, custom code, configuration status |
| PUT | `/admin/api/settings/managani` | `enabled`, `base_url`, `site_key`, optional `site_secret` / `clear_site_secret` |
| PUT | `/admin/api/settings/custom-code` | `js`, `css`, `origins` |
| GET | `/admin/api/audit-logs` | `account`, `actor`, `action`, `result`, `from`, `to`, `page` |

Account mutation responses include `id`, `revision`, `account`, and a server-rendered row `html`. The UI applies only that row and ignores stale/deleted-record responses. Account overrides use `{ plan: null | "free" | "pro" | "team", limits: { people, snippets, libraries, machines } }`, where each limit is null or a non-negative integer.
