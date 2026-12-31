---
title: "Database-backed TypeRelay development"
description: "Run TypeRelay development services and isolated database tests, including DBH settings and hosted feature checks."
---

# Database-backed TypeRelay development

Run docker compose up -d --build from the repository root.
`APP_URL` and `MCP_BASE_URL` select the development endpoints. `DEV_TYPERELAY_MONGODB_URI`, `MEMCACHED_SERVERS`, and `SMTP_SERVERS` connect to the shared dbh development services; the development Compose file does not run MongoDB, Memcached, or SMTP containers. Production deployment remains separate.

## DBH hosted settings

The DBH-only `.codex/dbh-run.toml` enables the existing `TYPERELAY_HOSTED_EDITION` and `WHITE_LABEL_ENABLED` flags. `BILLING_ENABLED` remains `false`, so development accounts retain Team entitlements without Stripe configuration or account changes. Owners and admins can open White-label independently of Subscription. DNS verification still requires both CNAME and account-specific TXT proof; provider provisioning requires separately configured credentials.

After changing these values, run `dbh-run urls`, `dbh-run secrets`, and `dbh-run compose -- up -d --no-deps --build --force-recreate app`. Keep the scheduler and shared infrastructure unchanged. Check `dbh-run status` and the named app URL.

## MongoDB read defaults

Ordinary service reads inherit each model's schema `read` option, including `secondaryPreferred`. Do not repeat this preference on queries. In TypeRelay, reads inside active transactions use `.session(session).read('primary')` on the same line. Helpers with optional sessions wrap queries in `Support.transactionRead(query, session)`, which applies this exception only when `session?.inTransaction()` is true. Supplied inactive sessions stay attached and retain the schema default.

## Storage version 2

MongoDB stores library metadata/grants separately from individual snippets.
Content uses version:1, type:plain_text and text. Unknown types/versions are rejected; dynamic replacements are deferred.
The SQLite database is in the configured directory, normally ~/.config/typerelay/snippets/typerelay.sqlite.
It contains libraries, individual snippets, durable operations, cursors and recovery drafts.
Credentials remain in the private sync/credentials.json; prefix/server settings stay in settings.yml.

YAML is parsed only for import and generated only for export. Regular server editing uses structured Rust validation.
The engine no longer supports run --file: import the file, then run with --dir.
Hidden inspect/database-edit/database-replay commands support isolated integration tests.

## Migration and rollback

Before server conversion, library/account/change/conflict/operation documents are copied into migrationbackups.
Snippet extraction and removal of legacy YAML/arrays commit transactionally per library; records-v2 prevents repeated migration.
Retained deleted libraries receive a fresh 30-day Trash deadline. Previously deleted snippets cannot be recovered.

Desktop migration backs up legacy YAML and sync state under backups/database-migration-*, imports records/outbox state transactionally, then retires original files.
Interrupted v1 operations are reconciled against content-free server receipts before retrying through v2.
The installer snapshots the stopped client's config under its private installation data directory and restores it if the upgrade fails.

Old `/api/v1` and pre-protocol-5 clients receive 426 and cannot upload. Install matching current engine, TUI and panel binaries; credentials remain usable.
Keep backups until counts, IDs and text are verified. Backups and exports are outside Trash retention.

## Trash

Both apps support snippets and libraries in Trash. Restore is refused after 30 days.
The dedicated server scheduler purges expired Trash daily at 02:30 using transactions, not MongoDB TTL deletion.
Local-only cleanup runs on client startup and periodically.
Synced deadlines start at server acceptance. Offline operations remain queued until authorized.
Purge removes content, related conflicts and caches while retaining content-free IDs/receipts.
Library tombstones retain authorized reader IDs solely to distribute purge events without exposing private Trash.
Offline devices apply changes on their next successful connection.

## Verification

### In-app product updates

The web app reuses Mailtwine's news badge, archive and Bootstrap modal in hosted and self-hosted editions. Set `TYPERELAY_GHOST_CONTENT_API_KEY` in both the app and scheduler environments. On NadaMini, run `dbh-run secrets` after changing the development environment. The feature is disabled without a key and on custom-domain requests; native desktop is unchanged.

Ghost posts from `https://typerelay.com` need the `product` tag to enter `/news`. Add the internal `#modal` tag to trigger the automatic popup. Sync runs on scheduler startup and every 15 minutes; failures preserve the cached feed. Existing users receive a one-time seen baseline when enabled, so historical posts stay in the archive without opening old popups. Read state is shared per user across accounts and browser sessions.

When one post is new, **What's new** shows its full preview. When several are new, the popup shows the total and the two newest posts as cards. Select a card to read the article. If more posts are available, a row below the cards shows the remaining count and a preview of their titles and images. Select that row or **View all updates** to open the [product archive](https://typerelay.com/blog/tag/product/) in a new tab.

Focused unit/browser tests: `node --test test/product-updates-service.test.js test/product-updates-browser.test.js test/scheduler.test.js` from `apps/server`. Database coverage is in `test/product-updates-integration.test.js`, using a disposable `typerelay_product_updates_test` database. Use `dbh-run test` for Docker-dependent tests on NadaMini. Production key provisioning and deployment are separate.

### Existing suites

    docker compose run --rm --no-deps app node --test --test-force-exit test/*.test.js
    cargo test --workspace
    cargo clippy --workspace --all-targets -- -D warnings
    python3 -m unittest discover -s scripts/tests

Server tests use disposable typerelay_test, typerelay_e2e and typerelay_security databases and isolated desktop directories.
Tests cover migration, offline replay, conflicts, Trash/restore/purge, expiry, access revocation, snapshot validation collisions and incremental UI updates.
Do not run the retired file-based desktop smoke scripts against the database client.

## Move storage introduced in v0.8

SQLite `base_libraries` and `base_snippets` tables retain canonical server data while pending moves project into the working tables. They are populated on a full sync and are cleared alongside content on purge/revocation. Current desktop sync protocol is 5; protocol 3 was the historical move rollout.
The departures table keeps content-free former-location markers to prevent local resurrection when a move destination is inaccessible.
Pending enrollment remaps both source and destination references atomically.
