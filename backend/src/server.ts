/**
 * Composition root.
 *
 * Builds the Fastify app, registers modules, and starts whichever roles this
 * process is configured for. Nothing else in the codebase imports Fastify —
 * business logic takes plain arguments and returns plain values, so the
 * transport can change without touching it.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';

import { config, runsSync, servesHttp } from './config.ts';
import { close as closeDb, pool } from './db/index.ts';
import { migrate } from './db/migrate.ts';
import { AppError } from './lib/errors.ts';
import { authRoutes, requireAuth, sessionRoutes } from './modules/auth/index.ts';
import { accountRoutes } from './modules/accounts/routes.ts';
import { domainRoutes } from './modules/domains/routes.ts';
import { messageRoutes } from './modules/messages/routes.ts';
import {
  draftRoutes,
  eventRoutes,
  folderRoutes,
  preferenceRoutes,
  syncRoutes,
  viewRoutes,
} from './modules/misc/routes.ts';
import { unsubscribeRoutes } from './modules/unsubscribe/routes.ts';
import { pushRoutes } from './modules/push/routes.ts';
import { filterRoutes } from './modules/filter/routes.ts';
import { assistRoutes } from './modules/assist/routes.ts';
import { hookRoutes } from './modules/hooks/routes.ts';
import { stopMailHook } from './sync/mail-hook.ts';
import { startStudyLoop, stopStudyLoop } from './filter/study.ts';
import { startSyncLoop, stopSyncLoop } from './sync/engine.ts';
import { startIdle, stopIdle } from './sync/idle.ts';

/**
 * CSP sources for the inline scripts in the page this process serves.
 *
 * There is one, which paints the stored theme before the first frame. Naming it
 * by hash rather than allowing `'unsafe-inline'` is what makes the policy worth
 * sending: a script or `javascript:` link that got through the mail sanitiser
 * does not run. Read from the built file, so an edit to it needs no change here.
 */
function inlineScriptHashes(indexHtml: string): string[] {
  return [...indexHtml.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (m) => `'sha256-${createHash('sha256').update(m[1]!).digest('base64')}'`,
  );
}

export async function build() {
  const app = Fastify({
    logger: {
      level: config.logLevel,
      // Never let a credential or a message body reach the log.
      // `*.password` matches a key called exactly that. The password-change
      // body names neither field that, so both are listed explicitly.
      redact: [
        'req.headers.cookie',
        'req.headers.authorization',
        'req.body.password',
        '*.password',
        '*.currentPassword',
        '*.newPassword',
        // The SSH key a domain is connected with. Same reasoning as the
        // passwords above, and easier to miss because it arrives on one
        // endpoint rather than three.
        '*.privateKey',
      ],
    },
    /* Not `true`. See config.ts — `true` lets any caller pick their own
       `req.ip`, which turns every rate limit into one bucket per forged
       header. `TRUST_PROXY` opts in when a proxy really is in front. */
    trustProxy: config.trustProxy,
    bodyLimit: 25 * 1024 * 1024, // attachments
  });

  /* Does this process also serve the built SPA?
     Checked once, here, because three separate decisions depend on it: the
     CSP, the 404 handler, and whether @fastify/static is registered at all. */
  const webRoot =
    config.webRoot && existsSync(join(config.webRoot, 'index.html')) ? config.webRoot : null;
  if (config.webRoot && !webRoot) {
    app.log.warn(
      `WEB_ROOT=${config.webRoot} has no index.html — serving the API only. ` +
        'Build the frontend (npm run build in frontend/) or unset WEB_ROOT.',
    );
  }

  /* An https origin with no proxy declared is the shape that silently loses the
     client's IP: every request looks like it came from the proxy, so the login
     limiter throttles everyone as one caller. Worth one line at boot. */
  if (config.appOrigin.startsWith('https://') && config.trustProxy === false) {
    app.log.warn(
      'APP_ORIGIN is https but TRUST_PROXY is unset, so rate limits key on the ' +
        "proxy's address rather than the client's. Set TRUST_PROXY=1 if exactly " +
        'one reverse proxy sits in front of this process.',
    );
  }

  /* Headers that only mean anything over TLS are sent only when there is TLS.
     HSTS, COOP and origin-keying are inert on an insecure origin — sending them
     there just fills the console with warnings that they were ignored. */
  const httpsOrigin = config.appOrigin.startsWith('https://');

  await app.register(helmet, {
    // A CSP is worth having only when this process serves the HTML. As an API
    // it answers JSON, and the policy would apply to nothing.
    contentSecurityPolicy: webRoot
      ? {
          directives: {
            defaultSrc: ["'self'"],
            // Message bodies are sanitised server-side, but they still carry
            // author styling, and the theme is applied through inline custom
            // properties before first paint.
            styleSrc: ["'self'", "'unsafe-inline'"],
            scriptSrc: ["'self'", ...inlineScriptHashes(readFileSync(join(webRoot, 'index.html'), 'utf8'))],
            scriptSrcAttr: ["'none'"],
            // Remote images in mail are blocked by the app until the reader
            // asks for them; once asked, they come from anywhere.
            imgSrc: ["'self'", 'data:', 'https:'],
            fontSrc: ["'self'", 'data:'],
            connectSrc: ["'self'"],
            frameAncestors: ["'none'"],
            objectSrc: ["'none'"],
            baseUri: ["'self'"],
            /* Never. helmet adds `upgrade-insecure-requests` to every CSP by
               default, and it rewrites every stylesheet, script and font on the
               page to https:// — which a plaintext install does not serve, so
               the document loads and everything on it fails with
               ERR_SSL_PROTOCOL_ERROR. It buys nothing here either way: every
               asset this page asks for is same-origin and relative, so it is
               already fetched over whatever scheme the page arrived on. An
               instance reachable both ways at once — https through a proxy,
               plain http on the LAN — needs it gone rather than merely gated.
               `null` removes a helmet default; `[]` would emit it. */
            upgradeInsecureRequests: null,
          },
        }
      : false,
    strictTransportSecurity: httpsOrigin && { maxAge: 31536000, includeSubDomains: true },
    crossOriginOpenerPolicy: httpsOrigin && { policy: 'same-origin' as const },
    originAgentCluster: httpsOrigin,
    crossOriginResourcePolicy: { policy: 'same-site' },
  });

  await app.register(cors, {
    // Exact origin. Never a wildcard — credentials ride on cookies.
    origin: config.appOrigin,
    credentials: true,
    exposedHeaders: ['x-csrf-token'],
  });

  await app.register(cookie, { secret: config.secrets.session });

  await app.register(rateLimit, {
    global: false,
    max: 300,
    timeWindow: '1 minute',
  });

  /* ── One error shape, everywhere ──────────────────────────────────────────
     Registered *before* the route plugins, not after. Fastify child contexts
     capture the parent's error handler when `register` creates them, so setting
     it afterwards leaves every encapsulated route on the default handler — which
     answers `{statusCode, code, error, message}` instead of the contract's
     `{error: {code, message, detail?}}`. The client reads `payload.error.code`,
     finds a status string where an object should be, and reports every failure
     as "unknown". Ordering is the whole fix. */

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send(err.toJSON());
    }
    if ((err as { statusCode?: number }).statusCode === 429) {
      return reply.code(429).send({ error: { code: 'rate_limited', message: 'Too many requests' } });
    }
    // Postgres rejecting a malformed literal means the *request* was malformed,
    // not that the server broke. Without this, a hand-edited URL with a
    // non-UUID id answers 500 and lands in the error log as if it were a bug.
    if ((err as { code?: string }).code === '22P02') {
      return reply
        .code(400)
        .send({ error: { code: 'bad_request', message: 'Malformed identifier' } });
    }
    // Fastify's own validation and parsing errors carry a 4xx and are the
    // client's fault, so they are reported rather than swallowed as a 500.
    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    const status = fastifyErr.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      return reply.code(status).send({
        error: { code: fastifyErr.code ?? 'bad_request', message: fastifyErr.message ?? 'Bad request' },
      });
    }
    req.log.error({ err }, 'unhandled error');
    // Never leak an internal message to the client in production.
    return reply.code(500).send({
      error: {
        code: 'internal',
        message: config.isProd ? 'Something went wrong' : (fastifyErr.message ?? 'Unknown error'),
      },
    });
  });

  /* ── The SPA, when this process is also the web server ────────────────────
     Registered before the routes so `/api/*` still wins: @fastify/static with
     `wildcard: false` claims only paths that exist on disk, and the 404 handler
     below decides what an unmatched path means. Client routes are not 404s;
     unmatched `/api` paths are. */

  if (webRoot) {
    await app.register(fastifyStatic, {
      root: webRoot,
      wildcard: false,
      // Vite hashes asset filenames, so those are immutable. index.html is not
      // hashed and must never be cached, or a deploy is invisible until the
      // browser feels like revalidating.
      setHeaders(reply, path) {
        if (path.endsWith('index.html')) reply.header('cache-control', 'no-cache');
        else if (path.includes('/assets/')) {
          reply.header('cache-control', 'public, max-age=31536000, immutable');
        }
      },
    });
  }

  app.setNotFoundHandler((req, reply) => {
    if (webRoot && req.method === 'GET' && !req.url.startsWith('/api/')) {
      return reply.type('text/html').header('cache-control', 'no-cache').sendFile('index.html');
    }
    return reply.code(404).send({ error: { code: 'not_found', message: 'No such endpoint' } });
  });

  /* ── Unauthenticated ────────────────────────────────────────────────────── */

  app.get('/api/health', async () => {
    await pool.query('SELECT 1');
    return { ok: true, role: config.role, version: process.env.APP_VERSION ?? 'dev' };
  });

  await app.register(async (unauthed) => authRoutes(unauthed), { prefix: '/api' });

  // A mail server's change notices. Its own bearer token, checked in the route.
  await app.register(async (hooks) => hookRoutes(hooks), { prefix: '/api' });

  /* ── Authenticated ──────────────────────────────────────────────────────── */

  await app.register(
    async (authed) => {
      authed.addHook('preHandler', requireAuth);
      await sessionRoutes(authed);
      await accountRoutes(authed);
      await domainRoutes(authed);
      await folderRoutes(authed);
      await messageRoutes(authed);
      await unsubscribeRoutes(authed);
      await draftRoutes(authed);
      await viewRoutes(authed);
      await preferenceRoutes(authed);
      await pushRoutes(authed);
      await filterRoutes(authed);
      await assistRoutes(authed);
      await syncRoutes(authed);
      await eventRoutes(authed);
    },
    { prefix: '/api' },
  );

  return app;
}

/**
 * Expired sessions are deleted, not merely ignored.
 *
 * Every lookup already filters on `expires_at > now()`, so leaving them costs
 * nothing at read time — but they are rows about who signed in and when, kept
 * forever, and they end up in every backup taken from here on. An hour is far
 * more often than the table needs and still nothing next to a sync tick.
 */
const SESSION_SWEEP_MS = 3600_000;

function startSessionSweep(): NodeJS.Timeout {
  const sweep = () => {
    void pool
      .query('DELETE FROM sessions WHERE expires_at <= now()')
      .catch((err: Error) => console.error({ err: err.message }, 'session sweep failed'));
  };
  sweep();
  const timer = setInterval(sweep, SESSION_SWEEP_MS);
  // Never the reason the process stays alive.
  timer.unref();
  return timer;
}

async function main() {
  await migrate();

  const app = servesHttp ? await build() : null;
  if (app) {
    await app.listen({ port: config.port, host: config.host });
    app.log.info(
      `${config.webRoot ? 'app' : 'api'} listening on http://${config.host}:${config.port}`,
    );
  }

  // Sessions belong to the API, so the role that serves it owns the sweep.
  const sessionSweep = servesHttp ? startSessionSweep() : null;

  if (runsSync) {
    startSyncLoop();
    // Push, on top of the poll. The poll is the floor — IDLE is bounded and not
    // every account gets a connection, so the interval still has to catch up on
    // the ones that do not.
    startIdle();
    // The filter's daily look at each user's Filtered folder, for users with
    // the language model on. Belongs to sync: it reads mail, not requests.
    startStudyLoop();
  }

  const shutdown = async (signal: string) => {
    console.log(`${signal} received, shutting down`);
    if (sessionSweep) clearInterval(sessionSweep);
    stopStudyLoop();
    stopMailHook();
    await stopSyncLoop();
    await stopIdle();
    // Drain in-flight requests before closing the pool underneath them.
    if (app) await app.close();
    await closeDb();
    process.exit(0);
  };

  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
