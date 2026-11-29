// ESPN proxy, served at /api/espn by server.mjs. The browser never calls ESPN directly, and every ESPN response is
// memoized briefly in memory, so a hundred people watching the board cost the same as one.
//   ?kind=scoreboard[&scope=top|fbs][&date=YYYYMMDD] -> this week's games, trimmed for the home page (no sims)
//   ?kind=card&event=ID[&date=YYYYMMDD]  -> one game in the same trimmed shape, for the game page's start screen
//   ?event=ID&date=YYYYMMDD           -> that game's scoreboard entry (live state, odds)       [original behavior]
//   ?kind=summary&event=ID            -> trimmed game summary: teams, line, every play, ESPN win probability
//   ?kind=list&date=YYYYMMDD          -> finished FBS games on that date (for backtesting)
//   ?kind=find&q=Michigan at Ohio State  (or &event=ID) -> the ESPN game, its date, and both teams' names and colors
//   ?kind=team&id=TEAMID              -> player usage from this season's box scores, plus the team's schedule
// ESPN_BASE lets tests point the proxy at a local stand-in for ESPN.
const BASE = process.env.ESPN_BASE || 'https://site.api.espn.com/apis/site/v2/sports/football/college-football';

export default async (req) => {
  const u = new URL(req.url);
  const kind = u.searchParams.get('kind') || 'game';
  const event = (u.searchParams.get('event') || '').replace(/\D/g, '');
  const date = (u.searchParams.get('date') || '').replace(/\D/g, '');
  try {
    if (kind === 'scoreboard') {
      const scope = u.searchParams.get('scope') === 'fbs' ? 'fbs' : 'top';
      const d = await get(`${BASE}/scoreboard?groups=80&limit=400${date ? `&dates=${date}` : ''}`, 10000, 'board', pickBoard);
      const all = (d.events || []).map(trimEvent).filter(Boolean).map(enrich);
      const top = all.filter(g => g.home.rank || g.away.rank);
      const games = scope === 'top' && top.length ? top : all;
      return json({ updated: new Date().toISOString(), scope, fallback: scope === 'top' && !top.length,
        week: d.week?.number ?? null, counts: { top: top.length, fbs: all.length }, games }, 200, 10);
    }
    if (kind === 'card') {
      if (!event) return json({ error: 'missing event' }, 400);
      let dt = date;
      if (!dt) { const h = await get(`${BASE}/summary?event=${event}`, 8000, 'header', pickHeader); dt = etDate(h?.date); }
      const d = await get(`${BASE}/scoreboard?groups=80&limit=400${dt ? `&dates=${dt}` : ''}`, 10000, 'board', pickBoard);
      const ev = (d.events || []).find(e => String(e.id) === event);
      if (!ev) return json({ error: 'game not found' }, 404);
      return json({ ...trimEvent(ev), etDate: dt }, 200, 10);
    }
    if (kind === 'summary') {
      if (!event) return json({ error: 'missing event' }, 400);
      const out = await get(`${BASE}/summary?event=${event}`, 8000, 'trim', trimSummary);
      return json(out, 200, out.state === 'post' ? 3600 : 10);
    }
    if (kind === 'find') return json(await findGame(u.searchParams.get('q') || '', event), 200, 60);
    if (kind === 'team') {
      const id = (u.searchParams.get('id') || '').replace(/\D/g, '');
      if (!id) return json({ error: 'missing id' }, 400);
      return json(await teamUsage(id), 200, 1800);
    }
    if (kind === 'list') {
      if (!date) return json({ error: 'missing date' }, 400);
      const d = await get(`${BASE}/scoreboard?groups=80&limit=300&dates=${date}`, 300000, 'board', pickBoard);
      const games = (d.events || []).filter(e => e.status?.type?.state === 'post').map(e => {
        const c = e.competitions?.[0] || {};
        const t = (c.competitors || []).map(x => ({ id: x.id, homeAway: x.homeAway, abbr: x.team?.abbreviation, score: +x.score || 0 }));
        return { id: e.id, name: e.shortName || e.name, teams: t, line: c.odds?.[0]?.details || null };
      });
      return json({ date, games }, 200, 300);
    }
    if (!event) return json({ error: 'missing event' }, 400);
    const data = await get(`${BASE}/scoreboard?groups=80&limit=300${date ? `&dates=${date}` : ''}`, 4000, 'board', pickBoard);
    const ev = (data.events || []).find(e => String(e.id) === event);
    if (!ev) return json({ error: 'game not found on that date' }, 404);
    return json(ev, 200, 3);
  } catch (e) {
    return json({ error: String(e.message || e) }, 502);
  }
};

// ---------- game finder ----------
let teamCache = null;
async function allTeams() {
  if (teamCache) return teamCache;
  teamCache = await get(`${BASE}/teams?limit=1000`, 86400000, 'teams',
    d => (d.sports?.[0]?.leagues?.[0]?.teams || []).map(x => x.team).filter(Boolean).map(teamInfo));
  return teamCache;
}
function teamInfo(t) {
  return { id: String(t.id), name: t.displayName || t.name, short: t.shortDisplayName || t.location || t.name,
    abbr: t.abbreviation, location: t.location || '', mascot: t.name || '',
    color: t.color ? '#' + t.color : null, alt: t.alternateColor ? '#' + t.alternateColor : null };
}
const norm = s => String(s || '').toLowerCase().replace(/[^a-z0-9& ]/g, ' ').replace(/\s+/g, ' ').trim();
function scoreTeam(t, q) {
  const n = norm(q); if (!n) return 0;
  const fields = [t.abbr, t.short, t.location, t.name, `${t.location} ${t.mascot}`].map(norm);
  if (fields.some(f => f === n)) return 100;
  if (norm(t.location) === n || norm(t.short) === n) return 95;
  if (fields.some(f => f.startsWith(n + ' ') || f.startsWith(n))) return 60 - Math.abs(norm(t.location).length - n.length) / 10;
  if (fields.some(f => f.includes(n))) return 30;
  return 0;
}
function bestTeams(q) {
  return teamCache.map(t => [scoreTeam(t, q), t]).filter(x => x[0] > 0).sort((a, b) => b[0] - a[0]);
}
async function findGame(q, event) {
  await allTeams();
  if (event) {
    const comp = (await get(`${BASE}/summary?event=${event}`, 8000, 'header', pickHeader)) || {};
    const cs = comp.competitors || [];
    if (cs.length < 2) throw new Error('game not found');
    const byId = id => teamCache.find(t => t.id === String(id));
    const home = cs.find(c => c.homeAway === 'home'), away = cs.find(c => c.homeAway === 'away');
    const A = byId(away.id) || teamInfo(away.team), B = byId(home.id) || teamInfo(home.team);
    return pack(event, comp.date, comp.status?.type?.state, A, B, home.id);
  }
  const parts = q.split(/\s+(?:vs\.?|v\.?|versus|at|@|and|&|-)\s+|\s*@\s*|\s*,\s*/i).map(s => s.trim()).filter(Boolean);
  if (!parts.length) throw new Error('type one or two team names');
  const ca = bestTeams(parts[0]);
  if (!ca.length) throw new Error(`no team matches "${parts[0]}"`);
  let A = ca[0][1], B = null;
  if (parts[1]) { const cb = bestTeams(parts[1]); if (!cb.length) throw new Error(`no team matches "${parts[1]}"`); B = cb[0][1]; }
  const sched = await get(`${BASE}/teams/${A.id}/schedule`, 600000, 'sched', pickSchedule);
  const evs = (sched.events || []).filter(e => {
    const cs = e.competitions?.[0]?.competitors || [];
    return !B || cs.some(c => String(c.id ?? c.team?.id) === B.id);
  });
  if (!evs.length) throw new Error(B ? `no ${A.short} game against ${B.short} this season` : `no games found for ${A.short}`);
  // Prefer a game in progress, then the next one, then the most recent
  const now = Date.now(), st = e => e.competitions?.[0]?.status?.type?.state;
  const ev = evs.find(e => st(e) === 'in')
    || evs.filter(e => st(e) === 'pre').sort((a, b) => new Date(a.date) - new Date(b.date))[0]
    || evs.sort((a, b) => Math.abs(new Date(a.date) - now) - Math.abs(new Date(b.date) - now))[0];
  const cs = ev.competitions?.[0]?.competitors || [];
  const home = cs.find(c => c.homeAway === 'home');
  if (!B) { const o = cs.find(c => String(c.id ?? c.team?.id) !== A.id); B = teamCache.find(t => t.id === String(o?.id ?? o?.team?.id)) || teamInfo(o.team); }
  const alts = ca.slice(1, 4).filter(x => x[0] >= ca[0][0] - 5).map(x => x[1].name);
  return { ...pack(ev.id, ev.date, st(ev), A, B, home?.id ?? home?.team?.id), alternatives: alts };
}
// ESPN's scoreboard is indexed by US Eastern date
const etDate = date => date ? new Date(date).toLocaleDateString('en-CA', { timeZone: 'America/New_York' }).replace(/-/g, '') : null;
function pack(id, date, state, A, B, homeId) {
  return { event: String(id), date: etDate(date), kickoff: date, state, A, B, homeId: String(homeId) };
}

// ---------- scoreboard entry -> what the home page and start screen draw ----------
function trimEvent(e) {
  const c = e.competitions?.[0]; if (!c) return null;
  const st = c.status || e.status || {}, ty = st.type || {};
  const side = x => {
    if (!x) return null; const t = x.team || {}, rk = x.curatedRank?.current;
    const logos = t.logos || [];
    const dark = logos.find(l => (l.rel || []).includes('dark'))?.href;
    return { id: String(x.id ?? t.id), abbr: t.abbreviation || t.shortDisplayName, short: t.shortDisplayName || t.location || t.name,
      name: t.displayName || t.name, logo: t.logo || logos[0]?.href || null, logoDark: dark || null,
      color: t.color ? '#' + t.color : null, alt: t.alternateColor ? '#' + t.alternateColor : null,
      rank: rk && rk <= 25 ? rk : null, record: x.records?.find(r => r.type === 'total')?.summary || x.records?.[0]?.summary || null,
      score: x.score != null && x.score !== '' ? +x.score : null, winner: !!x.winner };
  };
  const cs = c.competitors || [];
  const home = side(cs.find(x => x.homeAway === 'home')), away = side(cs.find(x => x.homeAway === 'away'));
  if (!home || !away) return null;
  const sit = c.situation; let s = null, wpHome = null;
  if (sit && ty.state === 'in') {
    const pid = String(sit.possession ?? '');
    const poss = pid === home.id ? 'home' : pid === away.id ? 'away' : null;
    let pos = null; // yards from the offense's own goal line
    const m = String(sit.possessionText || '').match(/^(\S+)\s+(\d+)/);
    if (poss && m) {
      const off = poss === 'home' ? home : away, def = poss === 'home' ? away : home, tag = m[1].toUpperCase(), yl = +m[2];
      if (tag === String(off.abbr).toUpperCase()) pos = yl; else if (tag === String(def.abbr).toUpperCase()) pos = 100 - yl;
    } else if (poss && /\b50\b/.test(sit.possessionText || '')) pos = 50;
    const down = sit.down >= 1 && sit.down <= 4 ? sit.down : null;
    s = { poss, down, dist: down && sit.distance > 0 ? sit.distance : null, pos, spot: sit.possessionText || null,
      text: sit.shortDownDistanceText || sit.downDistanceText || null, redZone: !!sit.isRedZone,
      lastPlay: sit.lastPlay?.text || null, homeTO: sit.homeTimeouts ?? null, awayTO: sit.awayTimeouts ?? null };
    const p = sit.lastPlay?.probability?.homeWinPercentage; if (typeof p === 'number') wpHome = p;
  }
  const od = c.odds?.[0] || {};
  return { id: String(e.id), date: e.date, state: ty.state || null, detail: ty.shortDetail || ty.detail || null,
    period: st.period ?? null, clock: st.displayClock ?? null, neutral: !!c.neutralSite,
    tv: c.broadcasts?.[0]?.names?.[0] || c.broadcast || null, home, away, sit: s, wpHome,
    line: od.details || null, ou: od.overUnder ?? null };
}

// ---------- what makes a game worth watching right now ----------
// The board polls the scoreboard every 30 seconds; each time, remember every live game's win probability so we can
// spot big swings, and remember the pregame line (ESPN sometimes drops it once a game starts).
const wpHist = new Map();     // game id -> [[time ms, home win prob], ...] over the last ~20 minutes
const pregame = new Map();    // game id -> { fav: 'home' | 'away', spread }
setInterval(() => {
  const cutoff = Date.now() - 3 * 3600000;
  for (const [k, v] of wpHist) if (!v.length || v[v.length - 1][0] < cutoff) wpHist.delete(k);
  if (pregame.size > 2000) pregame.clear();
}, 600000).unref();

// "OSU -7.5" -> which side is favoured, and by how much
function parseLine(g) {
  const m = String(g.line || '').match(/^\s*([A-Za-z0-9&.'\- ]+?)\s+(-\d+(?:\.\d+)?)\s*$/);
  if (!m) return null;
  const abbr = m[1].trim().toUpperCase(), spread = -parseFloat(m[2]);
  if (abbr === String(g.home.abbr).toUpperCase()) return { fav: 'home', spread };
  if (abbr === String(g.away.abbr).toUpperCase()) return { fav: 'away', spread };
  return null;
}
// Fraction of regulation played (overtime counts as 1)
function elapsed(g) {
  if (g.state === 'post') return 1;
  if (g.state !== 'in' || !g.period) return 0;
  if (g.period > 4) return 1;
  const [mm, ss] = String(g.clock || '15:00').split(':').map(Number);
  const left = (Number.isFinite(mm) ? mm : 15) + (Number.isFinite(ss) ? ss : 0) / 60;
  return Math.min(1, Math.max(0, ((g.period - 1) * 15 + (15 - left)) / 60));
}
// When ESPN has no win probability, estimate it from the margin and time left (a standard normal approximation)
function roughWp(g, f) {
  const margin = (g.home.score || 0) - (g.away.score || 0), sd = 14 * Math.sqrt(Math.max(1 - f, 0.01));
  const z = margin / sd, t = 1 / (1 + 0.2316419 * Math.abs(z));
  const tail = 0.3989423 * Math.exp(-z * z / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274))));
  return z >= 0 ? 1 - tail : tail;
}
function enrich(g) {
  const now = Date.now();
  const line = parseLine(g);
  if (line && g.state === 'pre') pregame.set(g.id, line);
  const pre = pregame.get(g.id) || line;
  // Without a betting line, treat a ranked team (or the much better-ranked one) as the favourite
  let fav = pre;
  if (!fav && (g.home.rank || g.away.rank)) {
    const hr = g.home.rank || 40, ar = g.away.rank || 40;
    if (Math.abs(hr - ar) >= 10) fav = { fav: hr < ar ? 'home' : 'away', spread: null };
  }
  const f = elapsed(g);
  let p = g.wpHome;
  if (g.state === 'in' && p == null) p = roughWp(g, f);
  const out = { ...g, fav: fav ? { side: fav.fav, spread: fav.spread } : null, progress: +f.toFixed(3) };
  if (g.state === 'in') {
    const h = wpHist.get(g.id) || [];
    if (!h.length || now - h[h.length - 1][0] > 15000 || h[h.length - 1][1] !== p) h.push([now, p]);
    while (h.length && h[0][0] < now - 20 * 60000) h.shift();
    wpHist.set(g.id, h);
    // Swing: biggest move in the home team's win probability within the last 8 minutes of polling
    const recent = h.filter(([t]) => t >= now - 8 * 60000);
    let swing = 0, mins = 0;
    for (const [t, v] of recent) if (Math.abs(p - v) > Math.abs(swing)) { swing = p - v; mins = (now - t) / 60000; }
    out.swing = Math.abs(swing) >= 0.12 ? { home: +swing.toFixed(3), mins: Math.max(1, Math.round(mins)) } : null;
    // Tension, 0-100: close games score high, late close games highest, and recent swings add a bit
    const close = 1 - Math.abs(2 * p - 1);
    out.tension = Math.round(Math.min(100, 100 * Math.pow(close, 0.8) * (0.35 + 0.65 * f) + Math.min(20, Math.abs(swing) * 60)));
    out.wpNow = +p.toFixed(3);
    out.wpEstimated = g.wpHome == null;
    // Upset watch: the underdog now has a real chance. A spread of a touchdown or more, or a 10+ rank gap, counts.
    if (fav && (fav.spread == null || fav.spread >= 6.5)) {
      const dog = fav.fav === 'home' ? 'away' : 'home', dogWp = dog === 'home' ? p : 1 - p;
      if (dogWp >= 0.35) out.upset = { dog, dogWp: +dogWp.toFixed(3), spread: fav.spread, level: dogWp >= 0.5 ? 'alert' : 'watch' };
    }
  } else if (g.state === 'post' && fav && g.home.score != null) {
    const dog = fav.fav === 'home' ? 'away' : 'home';
    const dogWon = (dog === 'home' ? g.home.score - g.away.score : g.away.score - g.home.score) > 0;
    if (dogWon && (fav.spread == null || fav.spread >= 3)) out.upset = { dog, spread: fav.spread, level: 'final' };
  }
  if (g.state === 'post') {
    out.closeFinish = Math.abs((g.home.score || 0) - (g.away.score || 0)) <= 3;
    out.overtime = (g.period || 0) > 4 || /OT/.test(g.detail || '');
  }
  return out;
}

// ---------- player usage from this season's box scores ----------
const usageCache = new Map();
function teamUsage(id) {
  const now = Date.now(), hit = usageCache.get(id);
  if (hit && hit.exp > now) return hit.p;
  const p = buildTeamUsage(id);
  usageCache.set(id, { exp: now + 30 * 60 * 1000, p });
  p.catch(() => usageCache.delete(id));
  if (usageCache.size > 200) for (const [k, v] of usageCache) if (v.exp <= now) usageCache.delete(k);
  return p;
}
async function buildTeamUsage(id) {
  const sched = await get(`${BASE}/teams/${id}/schedule`, 600000, 'sched', pickSchedule);
  const evs = sched.events || [];
  const done = evs.filter(e => e.competitions?.[0]?.status?.type?.state === 'post').slice(-12);
  const opp = e => { const o = (e.competitions?.[0]?.competitors || []).find(c => String(c.id ?? c.team?.id) !== id);
    return o?.team?.shortDisplayName || o?.team?.displayName || o?.team?.location || '?'; };
  // Finished games don't change, so their (small, trimmed) box scores can stay cached for 12 hours.
  const sums = await Promise.all(done.map(e => get(`${BASE}/summary?event=${e.id}`, 12 * 3600000, 'box', pickBox).catch(() => null)));
  const P = {}, R = {}, C = {};
  let games = 0;
  for (const d of sums) {
    const side = (d || []).find(p => String(p.team?.id) === id);
    if (!side) continue; games++;
    for (const cat of side.statistics || []) {
      const lab = (cat.labels || cat.keys || []).map(x => String(x).toUpperCase());
      const ix = (...names) => lab.findIndex(l => names.includes(l));
      for (const a of cat.athletes || []) {
        const nm = a.athlete?.displayName; if (!nm) continue; const s = a.stats || [];
        const num = i => (i >= 0 ? parseFloat(String(s[i]).replace(/[^\d.-]/g, '')) || 0 : 0);
        if (cat.name === 'passing') {
          const ca = String(s[ix('C/ATT', 'COMPLETIONS/PASSINGATTEMPTS')] || '0/0').split('/');
          const p = P[nm] ||= { att: 0, cmp: 0, yds: 0 }; p.cmp += +ca[0] || 0; p.att += +ca[1] || 0; p.yds += num(ix('YDS', 'PASSINGYARDS'));
        } else if (cat.name === 'rushing') {
          const r = R[nm] ||= { car: 0, yds: 0, td: 0 }; r.car += num(ix('CAR', 'RUSHINGATTEMPTS')); r.yds += num(ix('YDS', 'RUSHINGYARDS')); r.td += num(ix('TD', 'RUSHINGTOUCHDOWNS'));
        } else if (cat.name === 'receiving') {
          const c = C[nm] ||= { rec: 0, yds: 0 }; c.rec += num(ix('REC', 'RECEPTIONS')); c.yds += num(ix('YDS', 'RECEIVINGYARDS'));
        }
      }
    }
  }
  const att = Object.values(P).reduce((a, p) => a + p.att, 0), cmp = Object.values(P).reduce((a, p) => a + p.cmp, 0);
  const car = Object.values(R).reduce((a, r) => a + r.car, 0);
  const yds = Object.values(P).reduce((a, p) => a + p.yds, 0) + Object.values(R).reduce((a, r) => a + r.yds, 0);
  const cr = att ? Math.max(0.4, cmp / att) : 0.62; // ESPN box scores have no targets, so estimate them from catches
  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n);
  const teams = {
    qbs: top(Object.fromEntries(Object.entries(P).map(([k, v]) => [k, v.att])), 3).filter(x => x[1] > 0),
    rush: Object.entries(R).filter(([, r]) => r.car > 0).sort((a, b) => b[1].car - a[1].car).slice(0, 7).map(([k, r]) => [k, r.car, r.yds, r.td]),
    recv: Object.entries(C).filter(([, c]) => c.rec > 0).sort((a, b) => b[1].rec - a[1].rec).slice(0, 10).map(([k, c]) => [k, Math.max(c.rec, Math.round(c.rec / cr)), c.rec, c.yds]),
    games, plays: att + car, ypp: att + car ? +(yds / (att + car)).toFixed(2) : 0, passrate: att + car ? +(att / (att + car)).toFixed(3) : 0.49,
    opps: done.map(opp), source: 'espn',
  };
  const upcoming = evs.filter(e => e.competitions?.[0]?.status?.type?.state === 'pre').map(e => {
    const cs = e.competitions?.[0]?.competitors || [], me = cs.find(c => String(c.id ?? c.team?.id) === id);
    return { id: String(e.id), date: e.date, opp: opp(e), away: me?.homeAway === 'away', neutral: !!e.competitions?.[0]?.neutralSite };
  });
  return { id, usage: teams, upcoming };
}

// Memoized ESPN fetch. Concurrent callers share one request; results live for ttl ms.
// ESPN payloads are big (a game summary is 1-3 MB of JSON and several times that once parsed), so:
//  - `pick` trims the parsed JSON straight away and only the trimmed result is cached;
//  - at most MAX_FETCHES downloads are parsed at once, so a burst of requests can't spike memory;
//  - the cache is capped at MAX_ENTRIES and expired entries are swept every minute.
// Without these, a few people opening game pages at once (24 summaries each) ran the server out of memory.
const memo = new Map();
const MAX_ENTRIES = 300, MAX_FETCHES = 8;
let active = 0;
const waiting = [];
const slot = () => (active < MAX_FETCHES ? (active++, Promise.resolve()) : new Promise(res => waiting.push(res)));
const release = () => { const next = waiting.shift(); if (next) next(); else active--; };

function get(url, ttl = 4000, key = 'raw', pick = x => x) {
  const id = key + ' ' + url, now = Date.now(), hit = memo.get(id);
  if (hit && hit.exp > now) { memo.delete(id); memo.set(id, hit); return hit.p; }   // re-insert = most recently used
  const p = (async () => {
    await slot();
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'cfb-sim/2.0' }, signal: AbortSignal.timeout(9000) });
      if (!r.ok) throw new Error(`ESPN returned ${r.status}`);
      return pick(await r.json());
    } finally { release(); }
  })();
  memo.set(id, { exp: now + ttl, p });
  p.catch(() => memo.delete(id));
  while (memo.size > MAX_ENTRIES) memo.delete(memo.keys().next().value);    // drop least recently used
  return p;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of memo) if (v.exp <= now) memo.delete(k); }, 60000).unref();

// What each caller needs from a game summary.
const pickBoard = d => ({ week: d.week, events: d.events || [] });
const pickSchedule = d => ({ events: (d.events || []).map(e => {
  const c = e.competitions?.[0] || {};
  return { id: e.id, date: e.date, competitions: [{ status: c.status, neutralSite: c.neutralSite,
    competitors: (c.competitors || []).map(x => ({ id: x.id, homeAway: x.homeAway,
      team: x.team && { id: x.team.id, shortDisplayName: x.team.shortDisplayName, displayName: x.team.displayName, location: x.team.location,
        abbreviation: x.team.abbreviation, name: x.team.name, color: x.team.color, alternateColor: x.team.alternateColor } })) }] };
}) });
const pickHeader = d => { const c = d.header?.competitions?.[0]; return c ? { date: c.date, status: c.status, competitors: c.competitors } : null; };
const pickBox = d => (d.boxscore?.players || []).map(p => ({
  team: { id: p.team?.id },
  statistics: (p.statistics || []).filter(c => ['passing', 'rushing', 'receiving'].includes(c.name)).map(c => ({
    name: c.name, labels: c.labels, keys: c.keys,
    athletes: (c.athletes || []).map(a => ({ athlete: { displayName: a.athlete?.displayName }, stats: a.stats })),
  })),
}));

// Keep only what the simulator needs. ESPN's summary payload is large and its shape can change, so every field is optional.
function trimSummary(d) {
  const comp = d.header?.competitions?.[0] || {};
  const comps = (comp.competitors || []).map(c => ({
    id: String(c.id ?? c.team?.id), homeAway: c.homeAway, abbr: c.team?.abbreviation, name: c.team?.displayName,
    score: +c.score || 0, winner: !!c.winner,
  }));
  const pc = (d.pickcenter || [])[0] || {};
  const odds = { details: pc.details || null, overUnder: pc.overUnder ?? null, spread: pc.spread ?? null,
    homeFav: pc.homeTeamOdds?.favorite ?? null, raw: pc };
  const plays = [];
  const drives = [...(d.drives?.previous || []), ...(d.drives?.current ? [d.drives.current] : [])];
  for (const dr of drives) for (const p of dr.plays || []) plays.push(slim(p, dr.team?.id));
  if (!plays.length) for (const p of d.plays || []) plays.push(slim(p, null));
  const wp = (d.winprobability || []).map(w => ({ id: String(w.playId), home: w.homeWinPercentage }));
  return { state: comp.status?.type?.state || null, comps, odds, plays, wp };
}
function slim(p, driveTeam) {
  const s = p.start || {};
  return {
    id: String(p.id), text: p.text || '', type: p.type?.text || '', period: p.period?.number ?? null,
    clock: p.clock?.displayValue ?? null, hs: p.homeScore ?? null, as: p.awayScore ?? null,
    down: s.down ?? null, dist: s.distance ?? null, ytez: s.yardsToEndzone ?? null,
    team: String(s.team?.id ?? driveTeam ?? ''),
  };
}
function json(body, status = 200, maxAge = 0) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${maxAge}` },
  });
}
