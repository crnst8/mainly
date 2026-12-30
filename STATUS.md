---
summary: Self-hosted webmail client (React + Fastify + Postgres + MCP) that mirrors IMAP metadata into Postgres and serves every read from it.
brief: 
brief_by: user
state: active
priority: 1
updated: 2026-12-30
next: Republish the 1.7.0 demo with `./publish.sh demo` from a machine with Cloudflare credentials.
---

# mainly status

## Where it stands
Released 1.7.0 (`2a2e6d6`), a security release, and deployed it to the `mainly`
server with migration 020. All 25 accounts are ok with 25 live IMAP connections,
and message bodies fetch and clean without errors. The release passed
`./dev.sh check` (89 unit tests, 53 consistency checks) and CI. The hosted demo
is still on an older release.

## Done today
- Security review of the whole app, except the files under Loose ends. Fixes in
  `f0f298b`; `CHANGELOG.md` 1.7.0 lists them.
- Mail HTML: script injection through the sanitiser closed on the server and in
  the browser, remote-image blocking bypasses closed, CSP without
  `unsafe-inline`. Checked in Chromium with hostile mail, print included.
- Server: slow parsing of crafted mail, outbound address checks, required
  STARTTLS, recipient injection on reply, draft ownership, stream revocation.
- API tokens can no longer send drafts. The 200-message cap is in the API.
- Dependencies updated; `npm audit` is clean in all three workspaces (`ced07aa`).
- Production backup taken before the deploy:
  `backups/mainly-20261230-105348.sql.gz` on the server.

## Next
1. Republish the 1.7.0 demo with `./publish.sh demo` from a machine with Cloudflare credentials.
2. Finish the review of the files listed under Loose ends.
3. Open a wide newsletter in the installed iPhone app (fit tested only in
   headless Chromium).

## Waiting on you
- Dependabot alerts are off for the GitHub repo, though `SECURITY.md` relies on
  them. Turn on: `gh api -X PUT repos/crnst8/mainly/vulnerability-alerts`.
- A real OpenRouter key to confirm the Assist success path (from 2026-11-11).
- Running `./mainly.sh hermes <ssh-host> <email>` against production.

## Loose ends
- Not read in full in today's review: `sync/{engine,replay,folders,idle,filing,
  threading}`, `filter/{study,training,decide,model}`, `assist/{kinds,recap}`,
  the later part of `modules/messages/query.ts`, `mcp/src/index.ts`, the setup
  half of `scripts/mainly-provision`, `mainly-hook.lua` and the site scripts.
- Dovecot 2.4 is refused by the installer (untested; Debian 13 ships 2.4).
- Split `ROLE=api` / `ROLE=sync` deployments get no live SSE updates from sync
  (`modules/events/bus.ts` is in-process only). `ROLE=all` is unaffected.
- CI does not run consistency-check; it runs only in `./dev.sh check`.
- Open Dependabot PRs: #33 (`@types/mailparser`), #19 (Node image, superseded).
