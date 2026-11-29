// Render web service: serves /public and runs the ESPN proxy at /api/espn. No dependencies, Node 20+.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import espn from './api/espn.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = process.env.PORT || 3000;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json',
};
// Clean URLs: /game/401858250 and /game?event=401858250 both open the simulator
const PAGES = { '/': 'index.html', '/game': 'game.html', '/recap': 'recap.html' };

// Static files are read and compressed once, then served from memory. The sim page is ~1 MB raw, ~150 KB gzipped.
const fileCache = new Map();
async function loadStatic(rel) {
  if (fileCache.has(rel)) return fileCache.get(rel);
  const full = path.join(ROOT, rel);
  if (!full.startsWith(ROOT + path.sep)) return null;
  let raw;
  try { raw = await readFile(full); } catch { return null; }
  const type = TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream';
  const compressible = /text|json|svg|javascript/.test(type) && raw.length > 1024;
  const entry = {
    raw, type,
    br: compressible ? zlib.brotliCompressSync(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9 } }) : null,
    gz: compressible ? zlib.gzipSync(raw, { level: 9 }) : null,
    etag: '"' + crypto.createHash('sha1').update(raw).digest('base64url').slice(0, 20) + '"',
  };
  if (process.env.NODE_ENV !== 'development') fileCache.set(rel, entry);
  return entry;
}

function pickEncoding(req, entry) {
  const ae = String(req.headers['accept-encoding'] || '');
  if (entry.br && /\bbr\b/.test(ae)) return ['br', entry.br];
  if (entry.gz && /\bgzip\b/.test(ae)) return ['gzip', entry.gz];
  return [null, entry.raw];
}

// Link previews. When a game or recap link is pasted into iMessage, WhatsApp, Slack, Discord, X and so on, their
// preview fetchers get a tiny page with the live score, win chance and a team logo instead of the 1 MB simulator.
const PREVIEW_BOTS = /facebookexternalhit|facebot|twitterbot|slackbot|discordbot|whatsapp|telegrambot|linkedinbot|skypeuripreview|applebot|redditbot|embedly|iframely|pinterest|bingpreview|googlebot|vkshare|mastodon|bluesky|cardyb/i;
const escHtml = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function servePreview(req, res, u, page, event) {
  let g = null;
  try {
    const r = await Promise.race([espn(new Request(`http://local/api/espn?kind=card&event=${event}`)), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 2500))]);
    if (r.ok) g = await r.json();
  } catch { /* fall back to a generic preview */ }
  const site = `${u.protocol}//${req.headers['x-forwarded-host'] || req.headers.host}`;
  const url = `${site}/${page}?event=${event}`;
  let title = page === 'recap' ? 'College football game recap' : 'College football live simulator';
  let desc = 'Live win probability and play-by-play simulations for every FBS game.';
  let image = null, alt = '';
  if (g && g.home && g.away) {
    const A = g.away, H = g.home, sc = `${A.abbr} ${A.score ?? ''}, ${H.abbr} ${H.score ?? ''}`;
    if (g.state === 'pre') {
      const when = g.date ? new Date(g.date).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: 'America/New_York', timeZoneName: 'short' }) : '';
      title = `${A.short} at ${H.short}${when ? ` · ${when}` : ''}`;
      desc = `${g.line ? `Line ${g.line}. ` : ''}Live win odds and next-play simulations once it kicks off.`;
    } else if (g.state === 'in') {
      title = `${sc} · ${g.detail || 'Live'}`;
      const p = g.wpHome;
      desc = (p != null ? `${(p >= 0.5 ? H : A).short} ${Math.round(Math.max(p, 1 - p) * 100)}% to win (ESPN). ` : '') +
        (page === 'recap' ? 'Biggest plays and win-probability swings so far.' : 'Simulate the next play, the drive and the rest of the game.');
    } else {
      title = `Final${/OT/.test(g.detail || '') ? ' (OT)' : ''}: ${sc}`;
      desc = page === 'recap' ? 'How the game swung, the five biggest plays, and how it went against the line.' : 'Replay it in the simulator, or open the recap.';
    }
    const logoTeam = H.logo ? H : A;
    if (logoTeam.logo) { image = logoTeam.logo; alt = `${logoTeam.name || logoTeam.short} logo`; }
  }
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escHtml(title)}</title>
<meta name="description" content="${escHtml(desc)}">
<meta property="og:type" content="website"><meta property="og:site_name" content="College football, live">
<meta property="og:title" content="${escHtml(title)}"><meta property="og:description" content="${escHtml(desc)}">
<meta property="og:url" content="${escHtml(url)}">${image ? `<meta property="og:image" content="${escHtml(image)}"><meta property="og:image:alt" content="${escHtml(alt)}">` : ''}
<meta name="twitter:card" content="summary"><meta name="twitter:title" content="${escHtml(title)}"><meta name="twitter:description" content="${escHtml(desc)}">${image ? `<meta name="twitter:image" content="${escHtml(image)}">` : ''}
<link rel="canonical" href="${escHtml(url)}"></head><body><a href="${escHtml(url)}">${escHtml(title)}</a></body></html>`;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=60' });
  res.end(req.method === 'HEAD' ? undefined : body);
}

async function serveApi(req, res, u) {
  const r = await espn(new Request(u.href));
  const body = Buffer.from(await r.arrayBuffer());
  const headers = Object.fromEntries(r.headers);
  const ae = String(req.headers['accept-encoding'] || '');
  if (body.length > 1024 && /\bgzip\b/.test(ae)) {
    headers['content-encoding'] = 'gzip'; headers.vary = 'Accept-Encoding';
    res.writeHead(r.status, headers); res.end(zlib.gzipSync(body)); return;
  }
  res.writeHead(r.status, headers); res.end(body);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (u.pathname === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
    if (u.pathname === '/api/espn' || u.pathname === '/.netlify/functions/espn') return await serveApi(req, res, u);
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }

    let rel = PAGES[u.pathname.replace(/\/+$/, '') || '/'];
    if (!rel && /^\/game\/\d+\/?$/.test(u.pathname)) rel = 'game.html';
    if (!rel && /^\/recap\/\d+\/?$/.test(u.pathname)) rel = 'recap.html';
    if (!rel) rel = decodeURIComponent(u.pathname).replace(/^\/+/, '');
    if ((rel === 'game.html' || rel === 'recap.html') && PREVIEW_BOTS.test(req.headers['user-agent'] || '')) {
      const ev = (u.searchParams.get('event') || u.pathname.split('/').pop() || '').replace(/\D/g, '');
      if (ev) return await servePreview(req, res, u, rel === 'game.html' ? 'game' : 'recap', ev);
    }
    const entry = await loadStatic(path.normalize(rel));
    if (!entry) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not found'); return; }

    const headers = {
      'content-type': entry.type, etag: entry.etag, vary: 'Accept-Encoding',
      'cache-control': entry.type.startsWith('text/html') ? 'no-cache' : 'public, max-age=3600',
    };
    if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); res.end(); return; }
    const [enc, body] = pickEncoding(req, entry);
    if (enc) headers['content-encoding'] = enc;
    headers['content-length'] = body.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : body);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain' });
    res.end('Server error');
  }
});

server.listen(PORT, () => console.log(`Listening on http://localhost:${PORT}`));
