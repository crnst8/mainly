---
summary: Self-hosted webmail client (React + Fastify + Postgres + MCP) that mirrors IMAP metadata into Postgres and serves every read from it.
brief: The live mail server sends folder change notices to Mainly. The hosted demo still needs the latest release.
state: active
priority: 1
updated: 2026-11-24
next: Republish the 1.6.0 demo with `./publish.sh demo` from a machine with Cloudflare credentials.
---

# mainly status

## Where it stands
Released 1.6.0 (`f4c8c32`) and deployed it to the `mainly` server with migration
019. The release passed `./dev.sh check` with 50 consistency checks.
The live app is healthy, IMAP IDLE is enabled with a 100-connection cap, and
the Dovecot hook on `vpsau` sends notices for five mail hostnames.
The hosted demo still needs the 1.6.0 update.

## Done today
- Confirmed Dovecot 2.3.21 on `vpsau` loads the hook. Its installed Lua script
  matches `scripts/mainly-hook.lua` and handles folder subscribe and unsubscribe
  events.
- Confirmed the live app received a hook notice at 14:09 AEDT on 24 November.
  The check was read-only. Production subscription latency is still unmeasured.

## Next
1. Republish the 1.6.0 demo with `./publish.sh demo` from a machine with Cloudflare credentials.
2. Open a wide newsletter in the installed iPhone app (fit tested only in
   headless Chromium).

## Waiting on you
- A real OpenRouter key to confirm the Assist success path (from 2026-11-11).
- Running `./mainly.sh hermes <ssh-host> <email>` against production.

## Loose ends
- Local status commits are ahead of `origin/main`.
- Dovecot 2.4 is refused by the installer (untested; Debian 13 ships 2.4).
- Split `ROLE=api` / `ROLE=sync` deployments get no live SSE updates from sync
  (`modules/events/bus.ts` is in-process only). `ROLE=all` is unaffected.
- CI does not run consistency-check; it runs only in `./dev.sh check`.
- Dev web and API running on :5273 / :5274.
