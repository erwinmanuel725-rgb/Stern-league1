'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const cfg = require('./config');
const { HttpError } = require('./errors');
const auth = require('./auth');
const S = require('./services');
const events = require('./events');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadImages() { // 0.jpg, 1.jpg… dans web/img/avatars -> { id: '/img/avatars/0.jpg?v=...' }
  const dir = path.join(cfg.STATIC_DIR, 'img', 'avatars'), out = {};
  try {
    for (const f of fs.readdirSync(dir)) {
      const m = /^(\d+)\.(jpe?g|png|webp)$/i.exec(f);
      if (m) {
        const v = crypto.createHash('md5').update(fs.readFileSync(path.join(dir, f))).digest('hex').slice(0, 8);
        out[+m[1]] = `/img/avatars/${f}?v=${v}`;
      }
    }
  } catch (_) { /* pas d'images */ }
  return out;
}
let sentry = null;
if (process.env.SENTRY_DSN) {
  try { sentry = require('@sentry/node'); sentry.init({ dsn: process.env.SENTRY_DSN, environment: cfg.prod ? 'production' : 'development' }); }
  catch (_) { console.warn('SENTRY_DSN défini mais @sentry/node n’est pas installé (npm i @sentry/node).'); }
}

// ---------- schémas de validation ----------
const id = z.number().int().min(0).max(100000);
const schemas = {
  claim: z.object({ playerId: id }).strict(),
  bet: z.object({ matchId: id, outcome: z.number().int().min(0).max(2), stake: z.number().int().min(1).max(1000), oddSeen: z.number().min(1).max(100).optional() }).strict(),
  login: z.object({ password: z.string().min(1).max(200) }).strict(),
  result: z.union([
    z.object({ matchId: id, home: z.number().int().min(0).max(99), away: z.number().int().min(0).max(99) }).strict(),
    z.object({ matchId: id, forfeit: z.union([z.literal(1), z.literal(2)]) }).strict(),
  ]),
  points: z.object({ playerId: id, newTotal: z.number().int().min(0).max(10000000).optional(), delta: z.number().int().min(-10000000).max(10000000).optional(), reason: z.string().trim().min(1).max(200) })
    .strict().refine((v) => (v.newTotal === undefined) !== (v.delta === undefined)),
  start: z.object({ start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !isNaN(Date.parse(s))) }).strict(),
  schedule: z.object({
    matchId: id,
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !isNaN(Date.parse(s))),
    hour: z.number().int().min(0).max(23),
    minute: z.number().int().min(0).max(59).optional().default(0),
    referee: z.string().trim().min(1).max(50).optional(),
  }).strict(),
  scheduleBatch: z.object({
    matches: z.array(z.object({
      matchId: id,
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((s) => !isNaN(Date.parse(s))),
      hour: z.number().int().min(0).max(23),
      minute: z.number().int().min(0).max(59).optional().default(0),
      referee: z.string().trim().min(1).max(50).optional(),
    })).min(1).max(100),
  }).strict(),
};
const parse = (schema, body) => { const r = schema.safeParse(body); if (!r.success) throw new HttpError(400, 'Requête invalide.'); return r.data; };
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

function createApp(pool, opts = {}) {
  const app = express();
  const imgs = loadImages();
  app.disable('x-powered-by');
  app.set('trust proxy', 1); // Railway : 1 proxy devant l'appli (IP réelle pour les limites de débit)

  // ---------- en-têtes HTTP & CSP restrictive ----------
  app.use(helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        scriptSrc: ["'self'"],            // aucun script inline, aucun onclick="…"
        styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        fontSrc: ['https://fonts.gstatic.com'],
        imgSrc: ["'self'"],               // images locales uniquement
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        baseUri: ["'self'"], formAction: ["'self'"], frameAncestors: ["'self'", "https://huggingface.co", "https://*.hf.space"], objectSrc: ["'none'"],
        ...(cfg.prod ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    hsts: { maxAge: 31536000, includeSubDomains: true },
    frameguard: false, // géré de manière moderne et compatible par frameAncestors ci-dessus
    // « same-origin » (et pas « no-referrer ») : avec no-referrer certains navigateurs envoient « Origin: null » sur les POST
    referrerPolicy: { policy: 'same-origin' },
    crossOriginResourcePolicy: { policy: 'same-origin' },
  }));
  // CORS fermé : aucun en-tête Access-Control-* n'est jamais émis -> même origine uniquement.

  // ---------- limitation de débit ----------
  const rl = (limit, windowMs = 60000) => rateLimit({ windowMs, limit, standardHeaders: 'draft-7', legacyHeaders: false, handler: (req, res) => res.status(429).json({ error: 'Trop de requêtes, réessaie dans un instant.' }) });
  app.use('/api', rl(opts.apiLimit || 300));
  const writeLimit = rl(opts.writeLimit || 30);
  const claimLimit = rl(opts.claimLimit || 10, 60 * 60000);
  const loginFails = new Map();
  const loginLimit = rateLimit({
    windowMs: 15 * 60000, limit: opts.loginLimit || 5, skipSuccessfulRequests: true, standardHeaders: 'draft-7', legacyHeaders: false,
    handler: (req, res) => { S.audit(pool, req.ip, 'login_blocked', false); res.status(429).json({ error: 'Trop de tentatives. Réessaie dans 15 minutes.' }); },
  });

  app.use(express.json({ limit: '10kb' }));

  // ---------- anti-CSRF : Origin (ou Referer) = notre hôte + JSON obligatoire, en plus du cookie SameSite=Strict ----------
  app.use('/api', (req, res, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
    const src = req.get('origin') || req.get('referer');
    let ok = false;
    try { ok = !!src && new URL(src).host === req.get('host'); } catch (_) { ok = false; }
    if (!ok) return res.status(403).json({ error: 'Origine refusée.' });
    if (!req.is('application/json')) return res.status(415).json({ error: 'Requête invalide.' });
    next();
  });

  app.get('/healthz', wrap(async (req, res) => { await pool.query('SELECT 1'); res.json({ ok: true }); }));

  // ---------- API publique ----------
  const api = express.Router();
  api.use((req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

  api.get('/state', wrap(async (req, res) => {
    const me = await auth.playerFromRequest(pool, req);
    res.json(await S.publicState(pool, me ? me.id : null, imgs, opts.now ? opts.now() : new Date()));
  }));
  api.get('/events', events.handler);

  api.post('/me/claim', claimLimit, wrap(async (req, res) => {
    const { playerId } = parse(schemas.claim, req.body);
    const p = await auth.claimPlayer(pool, req, res, playerId);
    events.notify();
    res.json({ ok: true, id: p.id, name: p.name });
  }));
  api.post('/me/release', writeLimit, wrap(async (req, res) => { await auth.releasePlayer(pool, req, res); events.notify(); res.json({ ok: true }); }));

  api.post('/bets', writeLimit, wrap(async (req, res) => {
    const me = await auth.playerFromRequest(pool, req);
    if (!me) throw new HttpError(401, 'Choisis d’abord ton pseudo en haut de la page.');
    const b = parse(schemas.bet, req.body);
    const out = await S.placeBet(pool, { playerId: me.id, matchId: b.matchId, outcome: b.outcome, stake: b.stake, oddSeen: b.oddSeen, now: opts.now ? opts.now() : new Date() });
    events.notify();
    res.status(201).json({ ok: true, ...out });
  }));
  api.delete('/bets/:id', writeLimit, wrap(async (req, res) => {
    const me = await auth.playerFromRequest(pool, req);
    if (!me) throw new HttpError(401, 'Choisis d\'abord ton pseudo en haut de la page.');
    if (!/^\d{1,15}$/.test(req.params.id)) throw new HttpError(400, 'Requête invalide.');
    const betId = Number(req.params.id);
    const out = await S.deleteBet(pool, { playerId: me.id, betId, now: opts.now ? opts.now() : new Date() });
    events.notify();
    res.json({ ok: true, ...out });
  }));

  // ---------- API admin ----------
  api.post('/admin/login', loginLimit, wrap(async (req, res) => {
    const { password } = parse(schemas.login, req.body);
    if (!cfg.adminPasswordHash) throw new HttpError(503, 'Administration désactivée : ADMIN_PASSWORD_HASH n’est pas défini.');
    if (!(await auth.verifyPassword(password, cfg.adminPasswordHash))) {
      const f = (loginFails.get(req.ip) || 0) + 1; loginFails.set(req.ip, f);
      await sleep(Math.min(250 * 2 ** (f - 1), 5000)); // délai croissant
      await S.audit(pool, req.ip, 'login', false);
      throw new HttpError(401, 'Mot de passe incorrect.');
    }
    loginFails.delete(req.ip);
    await auth.createAdminSession(pool, res, req.ip);
    await S.audit(pool, req.ip, 'login', true);
    res.json({ ok: true });
  }));
  const admin = express.Router();
  admin.use(auth.requireAdmin(pool));
  admin.get('/me', (req, res) => res.json({ ok: true, expires: req.admin.expires_at }));
  admin.post('/logout', wrap(async (req, res) => { await auth.destroyAdminSession(pool, req, res); await S.audit(pool, req.ip, 'logout'); res.json({ ok: true }); }));
  admin.get('/state', wrap(async (req, res) => res.json(await S.adminState(pool))));
  admin.get('/log', wrap(async (req, res) => res.json((await pool.query('SELECT id, at, ip, action, success, detail FROM admin_log ORDER BY id DESC LIMIT 200')).rows)));
  admin.get('/transactions', wrap(async (req, res) => {
    const pid = parseInt(req.query.player, 10);
    const q = Number.isInteger(pid)
      ? await pool.query('SELECT * FROM wallet_transactions WHERE player_id=$1 ORDER BY id DESC LIMIT 200', [pid])
      : await pool.query('SELECT * FROM wallet_transactions ORDER BY id DESC LIMIT 200');
    res.json(q.rows);
  }));
  admin.get('/export', wrap(async (req, res) => {
    await S.audit(pool, req.ip, 'export');
    res.set('Content-Disposition', `attachment; filename="stern-league-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(await S.exportAll(pool));
  }));
  const done = (action) => (req, res, data) => { events.notify(); S.audit(pool, req.ip, action, true, data); res.json({ ok: true, ...data }); };
  admin.post('/results', writeLimit, wrap(async (req, res) => {
    const b = parse(schemas.result, req.body);
    done('result_set')(req, res, await S.setResult(pool, { ...b, requireNew: true }));
  }));
  admin.put('/results', writeLimit, wrap(async (req, res) => {
    const b = parse(schemas.result, req.body);
    done('result_correct')(req, res, await S.setResult(pool, b));
  }));
  admin.delete('/results/:matchId', writeLimit, wrap(async (req, res) => {
    const matchId = parseInt(req.params.matchId, 10);
    if (!Number.isInteger(matchId)) throw new HttpError(400, 'Requête invalide.');
    done('result_cancel')(req, res, await S.setResult(pool, { matchId, cancel: true }));
  }));
  admin.post('/points', writeLimit, wrap(async (req, res) => {
    const b = parse(schemas.points, req.body);
    done('points_adjust')(req, res, { playerId: b.playerId, reason: b.reason, ...(await S.adjustPoints(pool, b)) });
  }));
  admin.post('/players/:id/reset', writeLimit, wrap(async (req, res) => {
    const pid = parseInt(req.params.id, 10);
    if (!Number.isInteger(pid)) throw new HttpError(400, 'Requête invalide.');
    done('player_reset')(req, res, { player: await S.resetPlayer(pool, pid) });
  }));
  admin.put('/start', writeLimit, wrap(async (req, res) => {
    const { start } = parse(schemas.start, req.body);
    await S.setStart(pool, start);
    done('start_set')(req, res, { start });
  }));
  admin.put('/matches/:id/schedule', writeLimit, wrap(async (req, res) => {
    const matchId = parseInt(req.params.id, 10);
    if (!Number.isInteger(matchId)) throw new HttpError(400, 'Requête invalide.');
    const b = parse(schemas.schedule, { ...req.body, matchId });
    const out = await S.updateMatchSchedule(pool, b);
    done('match_schedule')(req, res, out);
  }));
  admin.put('/schedule', writeLimit, wrap(async (req, res) => {
    const b = parse(schemas.scheduleBatch, req.body);
    const out = await S.updateBatchSchedule(pool, b.matches);
    done('schedule_batch')(req, res, { count: out.length, matches: out });
  }));
  api.use('/admin', admin);
  api.use((req, res) => res.status(404).json({ error: 'Introuvable.' }));
  app.use('/api', api);

  // ---------- route interne ----------
  const toggleSecret = process.env.SECRET_TOGGLE_KEY || '';
  const toggleLimit = rateLimit({
    windowMs: 15 * 60000, limit: 60, standardHeaders: false, legacyHeaders: false,
    handler: (req, res) => res.status(404).type('text/plain').send('Page introuvable.'),
  });
  const notFound = (res) => res.status(404).type('text/plain').send('Page introuvable.');
  const keyOk = (req) => {
    if (!toggleSecret) return false;
    const provided = typeof req.query.key === 'string' ? req.query.key : '';
    const a = Buffer.from(provided), b = Buffer.from(toggleSecret);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const guard = (req, res, next) => (keyOk(req) ? next() : notFound(res));
  const noStore = (res) => res.set('Cache-Control', 'no-store');

  // La CSP interdit les scripts/styles inline : page, JS et CSS sont servis comme ressources séparées (même origine).
  app.get('/internal-toggle', toggleLimit, guard, (req, res) => {
    noStore(res);
    const k = encodeURIComponent(req.query.key);
    res.type('html').send(`<!DOCTYPE html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>Toggle</title>
<link rel="stylesheet" href="/internal-toggle/style.css?key=${k}"></head>
<body><h1>Mode spécial</h1><p id="status">Chargement…</p><button id="btn" class="btn">…</button>
<script src="/internal-toggle/script.js?key=${k}"></script></body></html>`);
  });
  app.get('/internal-toggle/style.css', toggleLimit, guard, (req, res) => {
    noStore(res);
    res.type('css').send('body{font-family:system-ui,sans-serif;max-width:400px;margin:50px auto;padding:20px}h1{font-size:1.2rem}.btn{padding:10px 20px;font-size:1rem;cursor:pointer;border:none;border-radius:4px;color:#fff}.on{background:#22c55e}.off{background:#ef4444}');
  });
  app.get('/internal-toggle/script.js', toggleLimit, guard, (req, res) => {
    noStore(res);
    res.type('js').send(`const K = new URLSearchParams(location.search).get('key') || new URLSearchParams(document.currentScript.src.split('?')[1]).get('key');
const s = document.getElementById('status'), b = document.getElementById('btn');
async function call(path, method) {
  const r = await fetch(path + '?key=' + encodeURIComponent(K), { method });
  if (!r.ok) { s.textContent = 'Erreur'; return null; }
  return r.json();
}
function show(d) { if (!d) return; s.textContent = d.enabled ? 'ACTIVÉ' : 'DÉSACTIVÉ'; b.textContent = d.enabled ? 'Désactiver' : 'Activer'; b.className = 'btn ' + (d.enabled ? 'off' : 'on'); }
b.addEventListener('click', async () => show(await call('/internal-toggle/toggle', 'POST')));
call('/internal-toggle/status', 'GET').then(show);`);
  });
  app.get('/internal-toggle/status', toggleLimit, guard, wrap(async (req, res) => {
    noStore(res);
    res.json({ enabled: await S.getSpecialMode(pool) });
  }));
  app.post('/internal-toggle/toggle', toggleLimit, guard, wrap(async (req, res) => {
    noStore(res);
    res.json(await S.toggleSpecialMode(pool));
  }));

  // ---------- fichiers statiques ----------
  app.use(express.static(cfg.STATIC_DIR, {
    extensions: ['html'], // /admin -> admin.html, /legal -> legal.html
    setHeaders: (res, p) => res.set('Cache-Control', p.includes(`${path.sep}img${path.sep}`) ? 'public, max-age=86400' : 'no-cache'),
  }));
  app.use((req, res) => res.status(404).type('text/plain').send('Page introuvable.'));

  // ---------- erreurs : jamais de détail technique côté client ----------
  app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message, ...err.extra });
    if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') return res.status(400).json({ error: 'Requête invalide.' });
    console.error(JSON.stringify({ level: 'error', msg: err.message, stack: err.stack, path: req.path }));
    if (sentry) sentry.captureException(err);
    res.status(500).json({ error: 'Erreur interne. Réessaie dans un instant.' });
  });
  return app;
}
module.exports = { createApp };
