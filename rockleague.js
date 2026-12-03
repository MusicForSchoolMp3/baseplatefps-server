'use strict';
// RockLeague game server: 1v1 car football matches.
// It shares the Baseplate FPS server's web address and sign-in checks, but has its own connections
// (on the /rl path), its own rooms and its own game loop, and every handler is wrapped so that a
// problem in here can never take the FPS game down with it.
//
// The server runs the real match. Each player's browser sends its controls 120 times a second (in
// small batches); the server uses exactly one set of controls per player per physics step, so going
// faster than everyone else is impossible, and it sends the true state of the match back 30 times a
// second. Browsers predict ahead from that so driving feels instant, and correct themselves to it.

const { WebSocketServer } = require('ws');
const P = require('./rl-physics.js');
const COS = require('./rl-cos.js');     // wraps and goal explosions, unlocked by your stats (the owner has them all)

const RL_PROTO = 4;
const MATCH_S = 300;                     // five minute matches
const COUNT_S = 3;                       // kickoff countdown
const GOAL_S = 3;                        // celebration after a goal
const ZERO_WAIT_S = 6;                   // at 0:00 the match ends when the ball next touches the ground (or after this long)
const SNAP_EVERY = 4;                    // 120 / 4 = 30 snapshots a second
const QUEUE_MAX = 36;                    // controls a player may have waiting (0.3 s); older ones are dropped
const STARVE_IDLE = 18;                  // no controls arriving for 0.15 s: let go of everything
const MAX_ROOMS = 60;
const READY_S = 2.5;                     // 2v2: everyone's in, a moment on the lobby screen before kickoff
const INVITE_MS = Number(process.env.RL_INVITE_MS) || 5000;                  // a 2v2 invite lasts five seconds
const BODIES = ['breaker', 'dune', 'pebble'];
const ACCENTS = ['#f5f5f5', '#1c1c1c', '#ffd23f', '#3fd17a', '#b56cff', '#ff5fa2', '#4fd8ff', '#ff7a2f'];
const STAT_KEYS = ['played', 'wins', 'losses', 'goals', 'shots', 'saves', 'demos', 'mvps'];
// Elo: worked out here and saved where players can't write (users/<uid>/rockleague/rank), so nothing in a browser can change it.
// Expected = 1 / (1 + 10^((Rthem - Rme) / 400)); new = old + K * (result - expected). 2v2 uses each team's average rating.
const ELO_START = 1000;
const eloK = n => n < 2 ? 80 : n < 10 ? 40 : 32;        // even game: about ±40 for your first 2 matches, ±20 up to 10, then ±16
const ELO_MODES = ['duel', 'doubles'];                  // 1v1 and 2v2 are rated separately
const PAIR_MAX = 3, PAIR_MS = 24 * 3600 * 1000;         // the same players can only swap rating 3 times a day (stops farming with a friend)
const QUIT_FREE_S = Number(process.env.RL_QUIT_FREE_S || 60);
// fair play: what stops farming stats (which unlock wraps and goal explosions) and rating with an alt or a friend who doesn't play
const AFK_SHARE = 0.12;                                 // touched the controls for less than 12% of the match = AFK
const AFK_MIN_S = Number(process.env.RL_AFK_MIN_S || 20);   // only judged once the match has run this long
// leaving a public match in its first minute (while the other side is actually playing): a warning, and the third time in a day
// locks you out of online RockLeague for 20 minutes. Kept here and in users/<uid>/rockleague/leaves, which players can't write.
const LEAVE_FREE_S = Number(process.env.RL_LEAVE_FREE_S || 60), LEAVE_MAX = 3, LEAVE_LOCK_MS = Number(process.env.RL_LEAVE_LOCK_MS || 20 * 60000), LEAVE_WINDOW = 24 * 3600 * 1000;
const STATS_PAIR_MAX = Number(process.env.RL_STATS_PAIR_MAX || 10);                              // stats count for up to 10 matches a day against the same opponent                                 // someone quits in the first minute: they lose rating, nobody gains any

module.exports = function createRockLeague(ctx) {
  const { verifyToken, modRec, knownNames, USER_RE, EMAIL_DOMAIN, DEV_TOKENS } = ctx;
  const isOwner = typeof ctx.isOwner === 'function' ? ctx.isOwner : () => false;
  const getDb = () => ctx.getDb();
  const admin = ctx.admin;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
  const players = new Set();             // every RockLeague connection
  const byUid = new Map();
  const rooms = new Map();               // id -> room
  const codes = new Map();               // private code -> room
  const queue = [];                      // quick match
  const invites = new Map();             // invite id -> { id, from, to, exp }: kept here, so nobody can fake or stretch one
  const memStats = new Map();
  const memRank = new Map();             // uid -> { duel: { r, n, peak }, doubles: { ... } }
  const pairs = new Map();               // 'uidA|uidB' -> times they had a rated game
  const statPairs = new Map();           // 'uidA|uidB' -> times a match between them counted for stats
  const lockLoading = new Set();
  const memLeave = new Map();            // uid -> { s: [times they left early], until: locked until, warn: { left, until } waiting to be shown }
  /* ---------- the global leaderboard ----------
     Kept here in memory and saved under rlboard/ (players can't read or write it; only this server does). Updated after
     every rated match, so it can't be edited from a browser. Banned players are left off. */
  const board = new Map();               // uid -> { n: name, b: banned, duel: { r, g }, doubles: { r, g } }
  let boardState = 'new', boardFailAt = 0;   // new -> loading -> ready
  const LB_TOP = 50;
  function boardPut(uid, name, rank, save) {
    if (!uid || !rank) return;
    const cur = board.get(uid) || { n: name || '?', b: false };
    if (name) cur.n = name;
    for (const m of ELO_MODES) cur[m] = { r: rank[m].r, g: rank[m].n };
    board.set(uid, cur);
    const db = getDb();
    if (save && db) db.ref('rlboard/' + uid).set({ n: cur.n, b: !!cur.b, duel: cur.duel, doubles: cur.doubles }).catch(e => console.warn('[rockleague] leaderboard not saved', e.message));
  }
  async function loadBoard() {
    if (boardState !== 'new' || Date.now() - boardFailAt < 60000) return; boardState = 'loading';   // after a failure, try again at most once a minute
    const db = getDb();
    if (!db) { boardState = 'ready'; return; }
    try {
      const v = (await db.ref('rlboard').once('value')).val();
      if (v && typeof v === 'object') {
        for (const [uid, e] of Object.entries(v)) {
          if (!e || typeof e !== 'object') continue;
          const c = cleanRank(e), g = m => Math.max(0, Math.floor(Number(e[m] && e[m].g) || 0));
          board.set(uid, { n: String(e.n || '?').slice(0, 20), b: !!e.b, duel: { r: c.duel.r, g: g('duel') }, doubles: { r: c.doubles.r, g: g('doubles') } });
        }
      } else {
        // first time: build it from everyone's saved ratings (once), then it's kept up to date from here on
        const users = (await db.ref('users').once('value')).val() || {};
        for (const [uid, u] of Object.entries(users)) {
          const rk = u && u.rockleague && u.rockleague.rank; if (!rk) continue;
          const c = cleanRank(rk); if (!c.duel.n && !c.doubles.n) continue;
          board.set(uid, { n: String(u.username || '?').slice(0, 20), b: !!(u.mod && u.mod.banned), duel: { r: c.duel.r, g: c.duel.n }, doubles: { r: c.doubles.r, g: c.doubles.n } });
        }
        const out = {}; for (const [uid, e] of board) out[uid] = e;
        if (board.size) await db.ref('rlboard').set(out);
        console.log('[rockleague] leaderboard built from', board.size, 'rated players');
      }
      boardState = 'ready';
    } catch (e) { console.warn('[rockleague] leaderboard load failed, will retry', e.message); boardState = 'new'; boardFailAt = Date.now(); }
  }
  const isBanned = (uid, e) => !!((modRec.get(uid) || {}).banned) || (!(modRec.get(uid)) && !!(e && e.b));
  function topList(mode, meUid) {
    const rows = [];
    for (const [uid, e] of board) if (e[mode] && e[mode].g > 0 && !isBanned(uid, e)) rows.push([uid, e.n, e[mode].r, e[mode].g]);
    rows.sort((a, b) => b[2] - a[2] || b[3] - a[3] || a[1].localeCompare(b[1]));
    const pos = rows.findIndex(r => r[0] === meUid);
    return { top: rows.slice(0, LB_TOP).map(r => [r[1], r[2], r[3], r[0] === meUid ? 1 : 0]), me: pos >= 0 ? pos + 1 : 0, of: rows.length };
  }
  let nextId = 1, nextRoom = 1;
  const blank = () => Object.fromEntries(STAT_KEYS.map(k => [k, 0]));
  const safe = (fn, label) => (...a) => { try { return fn(...a); } catch (e) { console.error('[rockleague]', label, e && e.stack || e); } };

  function send(p, obj) {
    if (p.ws.readyState !== 1) return;
    if (p.ws.bufferedAmount > 256 * 1024) return;      // a player whose connection can't keep up just misses a snapshot
    try { p.ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); } catch (_) {}
  }

  /* ---------- accounts ---------- */
  async function loadProfile(who) {
    const fromEmail = String(who.email).split('@')[0];
    let name = who.devName || fromEmail, banned = !!(modRec.get(who.uid) || {}).banned;
    const stats = Object.assign(blank(), memStats.get(who.uid) || {});
    let rank = memRank.get(who.uid) || null;
    const db = getDb();
    if (db) {
      try {
        const [un, mod, st, rk, lv] = await Promise.all(['username', 'mod', 'rockleague/stats', 'rockleague/rank', 'rockleague/leaves'].map(k => db.ref('users/' + who.uid + '/' + k).once('value').then(s => s.val())));
        rank = cleanRank(rk);
        if (!memLeave.has(who.uid)) memLeave.set(who.uid, cleanLeave(lv));
        if (typeof un === 'string' && un.toLowerCase() === fromEmail) name = un;
        if (mod && typeof mod === 'object') { if (!modRec.has(who.uid)) modRec.set(who.uid, { banned: !!mod.banned, tamperAt: Number(mod.tamperAt) || 0 }); banned = !!(modRec.get(who.uid) || {}).banned; }
        if (st && typeof st === 'object') for (const k of STAT_KEYS) stats[k] = Number(st[k]) || 0;
      } catch (e) { console.warn('[rockleague] could not read profile', who.uid, e.message); }
    }
    memStats.set(who.uid, stats);
    memRank.set(who.uid, rank || cleanRank(null));
    { const rr = memRank.get(who.uid), e = board.get(who.uid); if ((rr.duel.n || rr.doubles.n) && (!e || e.duel.g !== rr.duel.n || e.doubles.g !== rr.doubles.n || e.b !== !!banned)) { if (e) e.b = !!banned; boardPut(who.uid, USER_RE.test(name) ? name : '', rr, boardState === 'ready'); } }
    if (!USER_RE.test(name)) name = (fromEmail.replace(/[^A-Za-z0-9]/g, '').slice(0, 20)) || 'Player';
    return { name, stats, banned, rank: memRank.get(who.uid) };
  }
  function cleanLeave(v) {
    const x = v && typeof v === 'object' ? v : {}, now = Date.now();
    const s = (Array.isArray(x.s) ? x.s : Object.values(x.s || {})).map(Number).filter(t => Number.isFinite(t) && now - t < LEAVE_WINDOW).slice(-LEAVE_MAX);
    const w = x.warn && typeof x.warn === 'object' ? { left: Math.max(0, Math.min(LEAVE_MAX - 1, Math.floor(Number(x.warn.left) || 0))), until: Number(x.warn.until) || 0 } : null;
    return { s, until: Number(x.until) || 0, at: Number(x.at) || 0, warn: w };
  }
  const leaveOf = uid => { let L = memLeave.get(uid); if (!L) { L = cleanLeave(null); memLeave.set(uid, L); } return L; };
  const lockedFor = p => { const L = memLeave.get(p.uid); return L && L.until > Date.now() ? L.until : 0; };
  function saveLeave(uid) { const L = leaveOf(uid), db = getDb(); if (db) db.ref('users/' + uid + '/rockleague/leaves').set({ s: L.s, until: L.until, at: L.at || 0, warn: L.warn }).catch(e => console.warn('[rockleague] leave record not saved for', uid, e.message)); }
  function showLeaveWarn(p) {                                    // the pop-up, on whichever connection they have open (or the next one)
    const L = memLeave.get(p.uid); if (!L || !L.warn || p.closing || p.ws.readyState !== 1) return;
    send(p, { t: 'leavewarn', left: L.warn.left, until: L.warn.until, max: LEAVE_MAX, mins: Math.round(LEAVE_LOCK_MS / 60000) });
    L.warn = null; saveLeave(p.uid);
  }
  // does leaving now count? Only public matches (not free play or a private room with a friend), only in the first minute,
  // and only if someone on the other side has actually moved
  function leaveCounts(room, p) {
    if (!room || room.isPrivate || p.owner || !p.uid) return false;
    if (!(room.phase === 'count' || room.phase === 'play' || room.phase === 'goal')) return false;
    if ((room.world.tick - room.startTick) / 120 >= LEAVE_FREE_S) return false;
    const opp = seated(room).concat(room.gone || []).filter(o => o.team !== p.team && o.cid !== p.cid);
    return opp.some(o => room.act && room.act[o.cid] && room.act[o.cid].on > 0);
  }
  function strike(p) {
    const L = leaveOf(p.uid), now = Date.now();
    L.s = L.s.filter(t => now - t < LEAVE_WINDOW); L.s.push(now);
    let left = LEAVE_MAX - L.s.length;
    if (left <= 0) { left = 0; L.until = now + LEAVE_LOCK_MS; L.at = now; L.s = []; }
    L.warn = { left, until: left === 0 ? L.until : 0 };
    saveLeave(p.uid);
    setTimeout(() => showLeaveWarn(p), 50);                      // after the 'menu' / 'left' messages
  }
  function refuseLocked(p) { const u = lockedFor(p); if (!u) return false; send(p, { t: 'locked', until: u, ms: u - Date.now() }); return true; }
  function cleanRank(v) {
    const out = {};
    for (const m of ELO_MODES) {
      const x = v && typeof v === 'object' && v[m] && typeof v[m] === 'object' ? v[m] : {};
      const r = Number.isFinite(Number(x.r)) ? Math.max(0, Math.round(Number(x.r))) : ELO_START, n = Math.max(0, Math.floor(Number(x.n) || 0));
      out[m] = { r, n, peak: Math.max(r, Math.round(Number(x.peak) || 0)) };
    }
    return out;
  }
  const rankOf = uid => { let r = memRank.get(uid); if (!r) { r = cleanRank(null); memRank.set(uid, r); } return r; };
  const publicRank = uid => { const r = rankOf(uid); return { duel: { r: r.duel.r, n: r.duel.n, peak: r.duel.peak }, doubles: { r: r.doubles.r, n: r.doubles.n, peak: r.doubles.peak } }; };
  const peakOf = uid => { const r = rankOf(uid); return Math.max(r.duel.peak, r.doubles.peak); };   // best rating ever: unlocks the Singularity at Diamond
  // fair play at the end of a match: same browser on both sides, AFK players, and how often these two have counted today
  function fairness(room, list) {
    const teams = [list.filter(p => p.team === 0 && p.uid), list.filter(p => p.team === 1 && p.uid)];
    let sameDevice = false;
    if (ctx.alts && ctx.alts.shareDevice) for (const a of teams[0]) for (const b of teams[1]) if (ctx.alts.shareDevice(a.uid, b.uid)) sameDevice = true;
    const afk = new Set();
    for (const p of list) { const a = room.act && room.act[p.cid]; if (a && a.play >= AFK_MIN_S * 120 && a.on / a.play < AFK_SHARE) afk.add(p.cid); }
    const afkTeam = [0, 1].map(t => teams[t].length > 0 && teams[t].every(p => afk.has(p.cid)));
    const now = Date.now(), keys = [];
    for (const a of teams[0]) for (const b of teams[1]) keys.push([a.uid, b.uid].sort().join('|'));
    const statsCapped = keys.some(k => (statPairs.get(k) || []).filter(t => now - t < PAIR_MS).length >= STATS_PAIR_MAX);
    return { sameDevice, afk, afkTeam, statsCapped, keys, now };
  }
  // the rating change for a finished match. Only ever called once per match, from endMatch.
  function rateMatch(room, winner, leaver, list) {
    const mode = room.size === 2 ? 'doubles' : 'duel';
    if (room.isPrivate) return { rated: false, why: 'private' };                    // private codes never count
    if (room.unrated) return { rated: false, why: 'powers' };                        // the owner's powers were used
    const fair = room.fair || { sameDevice: false, afkTeam: [false, false] };
    if (fair.sameDevice) return { rated: false, why: 'device' };                     // their own alt, or someone on the same computer
    const teams = [list.filter(p => p.team === 0 && p.uid), list.filter(p => p.team === 1 && p.uid)];
    if (!teams[0].length || !teams[1].length) return { rated: false, why: 'empty' };
    const now = Date.now(), keys = [];
    for (const a of teams[0]) for (const b of teams[1]) keys.push([a.uid, b.uid].sort().join('|'));
    if (keys.some(k => (pairs.get(k) || []).filter(t => now - t < PAIR_MS).length >= PAIR_MAX)) return { rated: false, why: 'repeat' };
    const secs = (room.world.tick - room.startTick) / 120, quick = !!leaver && secs < QUIT_FREE_S;
    const avg = t => t.reduce((s, p) => s + rankOf(p.uid)[mode].r, 0) / t.length;
    const R = [avg(teams[0]), avg(teams[1])];
    const gone = new Set((room.gone || []).map(g => g.cid)); if (leaver) gone.add(leaver.cid);
    const out = {};
    for (const p of teams[0].concat(teams[1])) {
      const won = p.team === winner && !gone.has(p.cid);                            // leaving early is a loss, like the stats
      if (won && quick) { out[p.cid] = { d: 0, r: rankOf(p.uid)[mode].r, mode, quick: true }; continue; }
      if (won && fair.afkTeam[1 - p.team]) { out[p.cid] = { d: 0, r: rankOf(p.uid)[mode].r, mode, afk: true }; continue; }   // beating someone who didn't play earns nothing
      const rk = rankOf(p.uid)[mode], E = 1 / (1 + Math.pow(10, (R[1 - p.team] - R[p.team]) / 400));
      const d = Math.round(eloK(rk.n) * ((won ? 1 : 0) - E));
      rk.r = Math.max(0, rk.r + d); rk.n++; rk.peak = Math.max(rk.peak, rk.r);
      out[p.cid] = { d, r: rk.r, mode };
      boardPut(p.uid, p.name, rankOf(p.uid), true);
      const db = getDb();
      if (db) db.ref('users/' + p.uid + '/rockleague/rank/' + mode).set({ r: rk.r, n: rk.n, peak: rk.peak }).catch(e => console.warn('[rockleague] rating not saved for', p.uid, e.message));
    }
    for (const k of keys) pairs.set(k, (pairs.get(k) || []).filter(t => now - t < PAIR_MS).concat(now));
    return { rated: true, mode, out };
  }
  function saveStats(uid, delta) {
    const s = memStats.get(uid) || blank();
    for (const k of Object.keys(delta)) s[k] = (s[k] || 0) + delta[k];
    memStats.set(uid, s);
    const db = getDb();
    if (db && admin) {
      const upd = {};
      for (const k of Object.keys(delta)) if (delta[k]) upd[k] = admin.database.ServerValue.increment(delta[k]);
      if (Object.keys(upd).length) db.ref('users/' + uid + '/rockleague/stats').update(upd).catch(e => console.warn('[rockleague] stats not saved for', uid, e.message));
    }
  }

  /* ---------- rooms ---------- */
  function makeCode() {
    const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    for (let n = 0; n < 50; n++) { let c = ''; for (let i = 0; i < 4; i++) c += A[Math.floor(Math.random() * A.length)]; if (!codes.has(c)) return c; }
    return null;
  }
  function newRoom(isPrivate, size) {
    if (rooms.size >= MAX_ROOMS) return null;
    size = size === 2 ? 2 : 1;
    const room = { id: nextRoom++, code: isPrivate ? makeCode() : null, isPrivate, size, seats: new Array(size * 2).fill(null), gone: [], watchers: new Set(), world: P.newWorld(), phase: 'wait', pt: 0,
      clock: MATCH_S * 120, ot: false, score: [0, 0], ev: [], lastTouch: null, st: {}, rematch: new Set(), zeroWait: 0, startTick: 0, forfeit: null, mvp: null };
    if (isPrivate && !room.code) return null;
    room.world.ball.p = [0, P.BALL.r, 0];
    rooms.set(room.id, room);
    if (room.code) codes.set(room.code, room);
    return room;
  }
  function closeRoom(room) {
    rooms.delete(room.id);
    if (room.code) codes.delete(room.code);
  }
  const seated = room => room.seats.filter(Boolean);
  const teamOfSeat = (room, i) => (i < room.size ? 0 : 1);               // 2v2: seats 0-1 are Blue, 2-3 are Orange
  const teamCount = (room, t) => room.seats.filter((p, i) => p && teamOfSeat(room, i) === t).length;
  function roomInfo(room) {
    return { t: 'room', code: room.code, priv: room.isPrivate, phase: room.phase, size: room.size,
      seats: room.seats.map((p, i) => p ? { id: p.cid, name: p.name, team: teamOfSeat(room, i), body: p.car.body, accent: p.car.accent, wrap: p.car.wrap || 'stock', fx: p.car.fx || 'classic', elo: rankOf(p.uid)[room.size === 2 ? 'doubles' : 'duel'].r, mate: p.mate ? p.mate.cid : '' } : null) };
  }
  function broadcast(room, obj) { const s = JSON.stringify(obj); for (const p of seated(room)) send(p, s); for (const w of room.watchers) send(w, s); }
  function seat(room, p, idx) {
    const team = teamOfSeat(room, idx);
    room.seats[idx] = p; p.room = room; p.team = team; p.seat = idx;
    p.q = []; p.ack = p.lastSeq; p.last = P.IDLE; p.starve = 0;
    const c = P.newCar(p.cid, team); c.pw = p.power ? 1 : 0;
    room.world.cars = room.world.cars.filter(x => x.id !== p.cid).concat(c);
    room.world.cars.sort((a, b) => a.team - b.team);
    // a fresh car sits on its own half until the match starts
    const sx = room.size === 2 ? (idx % 2 ? 7 : -7) : 0;
    Object.assign(c, { p: [sx, P.CAR.ride, team === 0 ? -30 : 30], q: team === 0 ? [0, 0, 0, 1] : [0, 1, 0, 0] });
    if (room.seats.every(Boolean)) {
      if (room.size === 2) { room.phase = 'ready'; room.pt = Math.round(READY_S * 120); broadcast(room, roomInfo(room)); }   // the lobby shows all four, then kickoff
      else startMatch(room);
    } else { room.phase = 'wait'; broadcast(room, roomInfo(room)); }
  }
  function startMatch(room) {
    room.score = [0, 0]; room.clock = MATCH_S * 120; room.ot = false; room.zeroWait = 0; room.forfeit = null; room.mvp = null;
    room.rematch.clear(); room.lastTouch = null; room.statsSaved = false; room.gone = [];
    room.unrated = seated(room).some(p => p.power); room.elo = null; room.act = {}; room.fair = null;
    room.st = {}; for (const p of seated(room)) room.st[p.cid] = { goals: 0, shots: 0, saves: 0, demos: 0, score: 0, lastShot: -999 };
    room.startTick = room.world.tick;
    kickoff(room);
    broadcast(room, roomInfo(room));
  }
  function kickoff(room) {
    P.kickoffPlace(room.world, Math.floor(Math.random() * P.KICKOFFS.length));
    room.phase = 'count'; room.pt = COUNT_S * 120; room.lastTouch = null; room.sing = false;
    room.ev.push({ t: 'kickoff' });
  }
  function leaveRoom(p, why) {
    const room = p.room; if (!room) return;
    if (leaveCounts(room, p)) strike(p);
    for (const w of room.watchers) if (w.watchTarget === p) { room.watchers.delete(w); send(w, { t: 'err', code: 'watchend' }); }
    p.room = null; p.frozen = false;
    const si = room.seats.indexOf(p); if (si >= 0) room.seats[si] = null;
    if (p.owner) for (const o of seated(room)) o.frozen = false;   // the owner leaving unfreezes everyone
    room.world.cars = room.world.cars.filter(c => c.id !== p.cid);
    if (p.mate && p.mate.mate === p) p.mate.mate = null;
    p.mate = null;
    if (room.size === 2) return leave2(room, p, why);
    const other = seated(room)[0];
    const live = room.phase === 'count' || room.phase === 'play' || room.phase === 'goal';
    if (live && other) {
      // leaving a match in progress forfeits it
      room.forfeit = p.cid;
      endMatch(room, other.team, p);
    }
    if (!other) { closeRoom(room); return; }
    if (room.isPrivate) {
      // the host keeps the room and its code, and warms up until someone else joins
      room.phase = 'wait'; room.rematch.clear();
      room.world.ball = { p: [0, P.BALL.r + 4, 0], v: [0, 0, 0], w: [0, 0, 0] };
      send(other, { t: 'left', name: p.name, why }); broadcast(room, roomInfo(room));
    } else {
      // a quick match ends when someone leaves; the other player goes back to the menu
      send(other, { t: 'left', name: p.name, why }); broadcast(room, roomInfo(room));
      other.room = null; closeRoom(room);
    }
  }
  function leave2(room, p, why) {
    const left = seated(room);
    if (!left.length) { closeRoom(room); return; }
    const live = room.phase === 'count' || room.phase === 'play' || room.phase === 'goal';
    if (live) {
      room.gone.push({ cid: p.cid, uid: p.uid, name: p.name, team: p.team });           // still counts in this match's results, as a loss
      broadcast(room, { t: 'left', name: p.name, why });
      if (!teamCount(room, p.team)) { room.forfeit = p.cid; endMatch(room, 1 - p.team, p); }   // their whole team has gone
      broadcast(room, roomInfo(room));
      return;
    }
    if (room.phase === 'ready') room.phase = 'wait';                                    // someone left the full lobby: wait for another
    broadcast(room, { t: 'left', name: p.name, why });
    broadcast(room, roomInfo(room));
  }
  function endMatch(room, winner, leaver) {
    if (room.phase === 'over') return;
    room.phase = 'over'; room.pt = 0;
    const list = seated(room).concat(room.gone || []).concat(leaver && !(room.gone || []).some(g => g.cid === leaver.cid) ? [leaver] : []);
    // the player of the match: the best score on the winning team
    let mvp = null; for (const p of list) { const s = room.st[p.cid]; if (!s) continue; s.score = s.goals * 100 + s.shots * 20 + s.saves * 50 + s.demos * 15; }
    let best = -1; for (const p of list) if (p.team === winner && seated(room).includes(p)) { const sc = (room.st[p.cid] || {}).score || 0; if (sc > best) { best = sc; mvp = p.cid; } }
    if (mvp === null) { const w = list.find(p => p.team === winner); if (w) mvp = w.cid; }
    room.mvp = mvp;
    if (!room.statsSaved) {
      room.statsSaved = true;
      const fair = room.fair = fairness(room, list);
      const counted = !fair.sameDevice && !fair.statsCapped;
      room.noStats = {};
      for (const p of list) {
        const s = room.st[p.cid] || {};
        const won = p.team === winner && !(room.gone || []).some(g => g.cid === p.cid);   // leaving early is a loss
        // stats unlock wraps and goal explosions, so farming them doesn't work: not against your own alt (same browser), not while
        // AFK, not against a team that was AFK, and only 10 matches a day against the same opponent. A loss always counts.
        const why = fair.sameDevice ? 'device' : fair.statsCapped ? 'repeat' : fair.afk.has(p.cid) ? 'afk' : fair.afkTeam[1 - p.team] ? 'afkopp' : '';
        if (!why) saveStats(p.uid, { played: 1, wins: won ? 1 : 0, losses: won ? 0 : 1, goals: s.goals || 0, shots: s.shots || 0, saves: s.saves || 0, demos: s.demos || 0, mvps: mvp === p.cid ? 1 : 0 });
        else { room.noStats[p.cid] = why; if (!won) saveStats(p.uid, { losses: 1 }); }
      }
      if (counted) for (const k of fair.keys) statPairs.set(k, (statPairs.get(k) || []).filter(t => fair.now - t < PAIR_MS).concat(fair.now));
      try { room.elo = rateMatch(room, winner, leaver, list); } catch (e) { console.error('[rockleague] rating error', e && e.stack || e); room.elo = { rated: false, why: 'error' }; }
    }
    const res = { t: 'end', winner, score: room.score.slice(), forfeit: leaver ? leaver.name : null, mvp, elo: room.elo || { rated: false }, nostats: room.noStats || {},
      stats: list.map(p => ({ id: p.cid, name: p.name, team: p.team, ...(room.st[p.cid] || {}) })) };
    room.ev.push({ t: 'end' });
    broadcast(room, res);
    for (const p of seated(room)) send(p, { t: 'me', stats: memStats.get(p.uid) || blank(), rank: publicRank(p.uid) });
  }

  /* ---------- owner only, and silent: after the owner touches the ball it finds its way to the other goal ----------
     Nobody else is told anything and nothing about it is sent to anyone but the owner. The ball keeps the speed the hit
     gave it (a soft touch rolls in slowly, a hard one flies); only its direction is chosen, as a normal shot arc, and then
     it curves gently towards the goal until someone else touches it. A save still stops it. */
  const aimOn = new Set();                                         // owner uids with it switched on
  const AIM_TURN = 0.75 * P.DT;                                    // the most it bends per step (about 43 degrees a second)
  function aimVel(b, t, speed) {                                  // a shot from where the ball is, at this speed, that arrives at t
    const dx = t[0] - b.p[0], dz = t[2] - b.p[2], D = Math.hypot(dx, dz) || 1e-6, dy = t[1] - b.p[1], s2 = speed * speed, g = P.G;
    const disc = s2 * s2 - g * (g * D * D + 2 * dy * s2);
    let vy;
    if (disc >= 0) vy = speed * Math.sin(Math.atan((s2 - Math.sqrt(disc)) / (g * D)));       // the low, natural arc
    else vy = Math.max(-speed * 0.2, Math.min(b.v[1], speed * 0.25));                       // too soft to fly in: it rolls there
    const h = Math.sqrt(Math.max(0, s2 - vy * vy));
    return [dx / D * h, vy, dz / D * h];
  }
  function aimTarget(team) {                                       // somewhere in the mouth of the other team's goal, not dead centre
    const r = (a, b) => a + Math.random() * (b - a);
    return [r(-(P.GOAL.hx - 2.3), P.GOAL.hx - 2.3), r(1.1, P.GOAL.h - 1.9), (team === 0 ? 1 : -1) * (P.F.hz + 2)];
  }
  function aimStep(room, ev) {
    const w = room.world, b = w.ball;
    if (room.phase !== 'play') { room.aim = null; return; }
    let touched = null;
    for (const e of ev) if (e.t === 'touch') touched = e.id;
    if (touched != null) {
      const p = seated(room).find(o => o.cid === touched);
      if (p && p.owner && aimOn.has(p.uid)) {
        const car = w.cars.find(c => c.id === touched), speed = Math.hypot(b.v[0], b.v[1], b.v[2]);
        room.aim = { id: touched, t: aimTarget(car.team), until: w.tick + 15 * 120, min: Math.min(speed, 10) * 0.75 };
        if (speed > 0.5) {
          const v = aimVel(b, room.aim.t, speed);
          // hit from the wrong side (your own car is between the ball and the goal): it pops up over the car instead
          const cx = car.p[0] - b.p[0], cz = car.p[2] - b.p[2], cd = Math.hypot(cx, cz), hd = Math.hypot(v[0], v[2]);
          if (cd < 3 && hd > 0.01 && (cx * v[0] + cz * v[2]) / (cd * hd) > 0.35 && v[1] < speed * 0.55) { const vy = speed * 0.55, h = Math.sqrt(speed * speed - vy * vy) / hd; v[0] *= h; v[2] *= h; v[1] = vy; }
          b.v[0] = v[0]; b.v[1] = v[1]; b.v[2] = v[2];
        }
        return;
      }
      room.aim = null; return;                                     // anyone else touched it: it's a normal ball again
    }
    const a = room.aim; if (!a) return;
    if (w.tick > a.until) { room.aim = null; return; }
    let speed = Math.hypot(b.v[0], b.v[1], b.v[2]); if (speed < 0.3) return;
    if (speed < a.min && b.p[1] < P.BALL.r + 0.3) { const k = a.min / speed; b.v[0] *= k; b.v[2] *= k; speed = Math.hypot(b.v[0], b.v[1], b.v[2]); }   // a soft touch keeps rolling instead of dying
    // bend its path a little each step towards a shot that would go in (speed unchanged)
    const want = aimVel(b, a.t, speed), dot = (b.v[0] * want[0] + b.v[1] * want[1] + b.v[2] * want[2]) / (speed * speed);
    const ang = Math.acos(Math.max(-1, Math.min(1, dot))); if (ang < 1e-4) return;
    const k = Math.min(1, AIM_TURN / ang);
    a.bent = (a.bent || 0) + Math.min(ang, AIM_TURN); if (a.bent > 2.6) { room.aim = null; return; }   // never loops round: past ~150 degrees it gives up
    const nv = [b.v[0] + (want[0] - b.v[0]) * k, b.v[1] + (want[1] - b.v[1]) * k, b.v[2] + (want[2] - b.v[2]) * k];
    const nl = Math.hypot(nv[0], nv[1], nv[2]) || 1; b.v[0] = nv[0] / nl * speed; b.v[1] = nv[1] / nl * speed; b.v[2] = nv[2] / nl * speed;
  }

  /* ---------- the game loop ---------- */
  const groundTouch = b => P.inside(b.p[0], b.p[1], b.p[2]) < P.BALL.r + 0.06 && b.p[1] < P.BALL.r + 0.1;
  function tickRoom(room) {
    const w = room.world, inputs = {};
    for (const p of seated(room)) {
      const car = w.cars.find(c => c.id === p.cid); if (car) { car.pw = p.power ? 1 : 0; car.fz = p.frozen || (room.sing && room.phase === 'goal') ? 1 : 0; }   // only the server decides who has super powers or is frozen
      let inp;
      if (p.q.length) { const e = p.q.shift(); p.ack = e.s; p.last = e.inp; p.starve = 0; inp = e.inp; }
      else { p.starve++; inp = p.starve > STARVE_IDLE ? P.IDLE : p.last; }
      inputs[p.cid] = inp;
      if (room.phase === 'play' && room.act) {                    // how much of the match each player actually played
        const a = room.act[p.cid] || (room.act[p.cid] = { play: 0, on: 0 }); a.play++;
        if (inp.thr || inp.steer || inp.jump || inp.boost || inp.pitch || inp.yaw || inp.roll || inp.slide) a.on++;
      }
    }
    const frozen = room.phase === 'count' || room.phase === 'ready' || (room.size === 2 && room.phase === 'wait'), noBall = room.phase === 'goal' || room.phase === 'over';
    const ballBefore = { p: w.ball.p.slice(), v: w.ball.v.slice(), w: w.ball.w.slice() };
    const ev = P.step(w, inputs, frozen, noBall);
    if (aimOn.size) aimStep(room, ev); else room.aim = null;
    for (const e of ev) {
      if (e.t === 'touch') {
        const car = w.cars.find(c => c.id === e.id);
        room.lastTouch = { id: e.id, team: car ? car.team : -1, tick: w.tick };
        room.ev.push({ t: 'touch', id: e.id, s: Math.round(e.s * 10) / 10 });
        if (room.phase === 'play' && car && room.st[e.id]) {
          const st = room.st[e.id];
          // a save: the ball was going into your own goal, and now it isn't
          const before = P.ballFuture(ballBefore, 2.5), after = P.ballFuture(w.ball, 2.5);
          if (before === 1 - car.team && after !== 1 - car.team) { st.saves++; room.ev.push({ t: 'save', id: e.id }); }
          else if (after === car.team && w.tick - st.lastShot > 120) { st.shots++; st.lastShot = w.tick; room.ev.push({ t: 'shot', id: e.id }); }
        }
      } else if (e.t === 'demo') {
        if (room.st[e.id] && room.phase === 'play') room.st[e.id].demos++;
        room.ev.push({ t: 'demo', id: e.id, victim: e.victim, p: e.p.map(v => Math.round(v * 100) / 100) });
      }
    }
    if (room.phase === 'ready') { if (--room.pt <= 0) startMatch(room); return; }
    if (room.phase === 'count') { if (--room.pt <= 0) { room.phase = 'play'; room.ev.push({ t: 'go' }); } }
    else if (room.phase === 'play') {
      const g = P.goalCheck(w.ball);
      if (g >= 0) return scoreGoal(room, g);
      if (room.ot) room.clock++;
      else if (room.clock > 0) room.clock--;
      else {
        // 0:00 — play on until the ball touches the ground
        room.zeroWait++;
        if (groundTouch(w.ball) || room.zeroWait > ZERO_WAIT_S * 120) {
          if (room.score[0] !== room.score[1]) endMatch(room, room.score[0] > room.score[1] ? 0 : 1);
          else { room.ot = true; room.clock = 0; room.ev.push({ t: 'overtime' }); kickoff(room); }
        }
      }
    } else if (room.phase === 'goal') {
      if (--room.pt <= 0) {
        if (room.ot || (room.clock <= 0 && room.score[0] !== room.score[1])) endMatch(room, room.score[0] > room.score[1] ? 0 : 1);
        else if (room.clock <= 0) { room.ot = true; room.clock = 0; room.ev.push({ t: 'overtime' }); kickoff(room); }
        else kickoff(room);
      }
    } else if (room.phase === 'wait') {
      // warming up alone: a goal just puts the ball back
      if (P.goalCheck(w.ball) >= 0) { w.ball = { p: [0, P.BALL.r + 4, 0], v: [0, 0, 0], w: [0, 0, 0] }; room.ev.push({ t: 'reset' }); }
    }
  }
  function scoreGoal(room, team) {
    const w = room.world, b = w.ball;
    room.score[team]++;
    const lt = room.lastTouch, scorer = lt && lt.team === team ? seated(room).find(p => p.cid === lt.id) : null;
    if (scorer && room.st[scorer.cid]) room.st[scorer.cid].goals++;
    room.ev.push({ t: 'goal', team, by: scorer ? scorer.name : null, fx: scorer ? scorer.car.fx : 'classic', kmh: Math.round(Math.hypot(...b.v) * 3.6), p: b.p.map(v => Math.round(v * 100) / 100) });   // the scorer's goal explosion
    room.phase = 'goal'; room.pt = GOAL_S * 120;
    room.sing = !!scorer && scorer.car.fx === 'singularity';     // the Singularity freezes every car until the kickoff
  }
  function snapshot(room) {
    const w = room.world;
    const li = {}; for (const p of seated(room)) li[p.cid] = P.packInput(p.last);
    const base = { t: 's', k: w.tick, ph: room.phase, pt: room.pt, cl: room.clock, ot: room.ot ? 1 : 0, sc: room.score,
      c: w.cars.map(P.packCar), b: P.packBall(w.ball), pd: w.pads.map(v => Math.round(v * 10) / 10), li, ev: room.ev };
    room.ev = [];
    for (const p of seated(room)) { base.a = p.ack; base.qd = p.q.length; send(p, base); }
    if (room.watchers.size) { base.a = 0; base.qd = 0; const s = JSON.stringify(base); for (const w of room.watchers) send(w, s); }
  }
  let last = Date.now(), acc = 0;
  setInterval(safe(() => {
    const now = Date.now(); acc += (now - last) / 1000; last = now;
    if (acc > 0.25) acc = 0.25;                         // after a stall, catch up a little and move on
    while (acc >= P.DT) {
      acc -= P.DT;
      for (const room of rooms.values()) {
        if (!seated(room).length) continue;
        try { tickRoom(room); if (room.world.tick % SNAP_EVERY === 0) snapshot(room); }
        catch (e) { console.error('[rockleague] room error', e && e.stack || e); try { for (const p of seated(room)) { send(p, { t: 'err', code: 'room' }); p.room = null; } closeRoom(room); } catch (_) {} }
      }
    }
  }, 'loop'), 4);

  /* ---------- messages ---------- */
  function unqueue(p) { const i = queue.indexOf(p); if (i >= 0) queue.splice(i, 1); }
  // 2v2: public lobbies fill seat by seat. A pair from an invite always gets a whole team; a solo player takes any free seat.
  function lobby2(need) {
    let best = null;
    for (const r of rooms.values()) {
      if (r.size !== 2 || r.isPrivate || r.phase !== 'wait') continue;
      const free0 = r.size - teamCount(r, 0), free1 = r.size - teamCount(r, 1);
      if (need === 2 ? !(free0 === 2 || free1 === 2) : free0 + free1 < 1) continue;
      if (!best || seated(r).length > seated(best).length) best = r;                  // the fullest lobby first, so games start sooner
    }
    return best || newRoom(false, 2);
  }
  function join2(list) {
    const room = lobby2(list.length);
    if (!room) { for (const p of list) send(p, { t: 'err', code: 'full' }); return; }
    if (list.length === 2) {
      const t = room.size - teamCount(room, 0) === 2 ? 0 : 1, base = t * room.size;
      seat(room, list[0], base); seat(room, list[1], base + 1);
    } else {
      const t = teamCount(room, 0) <= teamCount(room, 1) ? 0 : 1;                       // keep the teams even
      let idx = -1;
      for (let i = 0; i < room.seats.length; i++) if (!room.seats[i] && teamOfSeat(room, i) === t) { idx = i; break; }
      if (idx < 0) idx = room.seats.indexOf(null);
      seat(room, list[0], idx);
    }
  }
  const findOnline = lower => { for (const q of byUid.values()) if (q.authed && !q.watcher && q.ws.readyState === 1 && q.name.toLowerCase() === lower) return q; return null; };
  function dropInvite(inv, why) {
    if (!invites.has(inv.id)) return;
    invites.delete(inv.id);
    if (inv.to.invite === inv) inv.to.invite = null;
    if (inv.from.outgoing === inv) inv.from.outgoing = null;
    if (why) { send(inv.from, { t: 'invite_no', name: inv.to.name, why }); send(inv.to, { t: 'invite_gone', id: inv.id }); }
  }
  function onInvite(p, msg) {
    const now = Date.now();
    p.invAt = (p.invAt || []).filter(x => now - x < 60000);
    if (p.invAt.length >= 12 || now - (p.invAt[p.invAt.length - 1] || 0) < 1500) return send(p, { t: 'invite_err', code: 'slow' });
    p.invAt.push(now);
    const name = typeof msg.name === 'string' ? msg.name.trim().slice(0, 20) : '';
    if (!USER_RE.test(name)) return send(p, { t: 'invite_err', code: 'name' });
    if (p.room) return send(p, { t: 'invite_err', code: 'busy_me' });
    const q = findOnline(name.toLowerCase());
    if (!q) return send(p, { t: 'invite_err', code: 'offline', name });                // only sent to people on RockLeague right now
    if (q === p || q.uid === p.uid) return send(p, { t: 'invite_err', code: 'self' });
    if (q.room) return send(p, { t: 'invite_err', code: 'busy', name: q.name });
    if (q.invite && invites.has(q.invite.id)) return send(p, { t: 'invite_err', code: 'pending', name: q.name });
    if (p.outgoing) dropInvite(p.outgoing, 'replaced');
    const inv = { id: require('crypto').randomBytes(9).toString('base64url'), from: p, to: q, exp: now + INVITE_MS };
    invites.set(inv.id, inv); q.invite = inv; p.outgoing = inv;
    send(q, { t: 'invite', id: inv.id, from: p.name, ms: INVITE_MS });
    send(p, { t: 'invited', name: q.name, ms: INVITE_MS });
  }
  function onInviteReply(p, msg) {
    const inv = typeof msg.id === 'string' ? invites.get(msg.id) : null;
    if (!inv || inv.to !== p) return send(p, { t: 'invite_gone', id: msg.id });
    if (Date.now() > inv.exp + 400) { dropInvite(inv, 'timeout'); return; }
    if (!msg.yes) { dropInvite(inv, 'no'); return; }
    const a = inv.from;
    if (a.ws.readyState !== 1 || !players.has(a) || a.room || p.room || lockedFor(a)) { dropInvite(inv, 'busy'); return; }
    dropInvite(inv, '');
    unqueue(a); unqueue(p);
    a.mate = p; p.mate = a;
    send(a, { t: 'party', mate: p.name }); send(p, { t: 'party', mate: a.name });
    join2([a, p]);                                                                     // straight into the 2v2 queue, on the same team
  }
  setInterval(safe(() => {                                                             // invites that ran out of time
    const now = Date.now();
    for (const inv of [...invites.values()]) if (now > inv.exp + 400) dropInvite(inv, 'timeout');
  }, 'invites'), 500);
  async function onHello(p, msg) {
    if (msg.v !== RL_PROTO) { send(p, { t: 'err', code: 'version' }); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 300); return; }
    let who; try { who = await verifyToken(msg.token); } catch (_) { send(p, { t: 'err', code: 'auth' }); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 300); return; }
    if (ctx.alts) ctx.alts.seen(p.dev, who);                            // this account, this browser (for the owner's banned-before dot)
    const prof = await loadProfile(who);
    if (p.ws.readyState !== 1) return;
    if (prof.banned) { send(p, { t: 'err', code: 'banned' }); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 400); return; }
    // the owner watching someone, unseen: checked against the verified sign-in, never anything the browser says
    if (typeof msg.watch === 'string' && msg.watch) {
      if (!ctx.isOwnerWho || !ctx.isOwnerWho(who)) { send(p, { t: 'err', code: 'auth' }); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 300); return; }
      const lower = msg.watch.toLowerCase().slice(0, 20);
      let t = null; for (const q of byUid.values()) if (q.name.toLowerCase() === lower && !q.watcher) t = q;
      p.uid = who.uid; p.name = prof.name; p.authed = true; p.watcher = true;
      send(p, { t: 'welcome', id: t ? t.cid : '', name: p.name, stats: {}, proto: RL_PROTO, owner: false, watch: t && t.room ? 1 : 0, wname: t ? t.name : '' });
      if (t && t.room) { p.watchTarget = t; p.watchRoom = t.room; t.room.watchers.add(p); send(p, roomInfo(t.room)); }
      return;
    }
    const old = byUid.get(who.uid);
    if (old && old !== p) { old.closing = true; send(old, { t: 'err', code: 'elsewhere' }); if (old.room) leaveRoom(old, 'left'); unqueue(old); try { old.ws.close(); } catch (_) {} }
    p.uid = who.uid; p.name = prof.name; p.authed = true; byUid.set(p.uid, p);
    // owner: matched against the email Google verified, so nobody can claim it from their browser
    const fromEmail = String(who.email).split('@')[0].toLowerCase();
    p.owner = String(who.email).toLowerCase() === fromEmail + '@' + EMAIL_DOMAIN && isOwner(fromEmail);
    p.power = false; p.frozen = false; p.flipAt = 0;
    if (knownNames) knownNames.set(prof.name.toLowerCase(), p.uid);
    setCar(p, msg.car);
    send(p, { t: 'welcome', id: p.cid, name: p.name, stats: prof.stats, rank: publicRank(p.uid), proto: RL_PROTO, owner: p.owner, lock: lockedFor(p) });
    showLeaveWarn(p);
  }
  function setCar(p, car) {
    const c = car && typeof car === 'object' ? car : {};
    const st = Object.assign({}, memStats.get(p.uid) || blank(), { peak: peakOf(p.uid) });   // only what this account has really unlocked
    p.car = { body: BODIES.includes(c.body) ? c.body : 'breaker', accent: ACCENTS.includes(c.accent) ? c.accent : ACCENTS[0],
      wrap: COS.wrapFor(typeof c.wrap === 'string' ? c.wrap : '', st, !!p.owner), fx: COS.fxFor(typeof c.fx === 'string' ? c.fx : '', st, !!p.owner) };
  }
  function onInputs(p, msg) {
    if (!p.room || !Array.isArray(msg.k) || msg.k.length > 8 || !Number.isInteger(msg.s) || msg.s < 0) return;
    for (let i = 0; i < msg.k.length; i++) {
      const s = msg.s + i;
      if (s <= p.lastSeq) continue;                      // already have it
      p.lastSeq = s;
      p.q.push({ s, inp: P.unpackInput(msg.k[i]) });
    }
    if (p.q.length > QUEUE_MAX) p.q.splice(0, p.q.length - QUEUE_MAX + 4);   // far behind: skip ahead rather than lag
  }
  function onMessage(p, raw) {
    const now = Date.now();
    if (now - p.msgWindow > 1000) { p.msgWindow = now; p.msgs = 0; }
    if (++p.msgs > 160) return;                           // flood guard
    let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!p.authed) { if (msg.t === 'hello' && !p.helloSeen) { p.helloSeen = true; onHello(p, msg).catch(e => { console.error('[rockleague] hello', e); try { p.ws.close(); } catch (_) {} }); } return; }
    if (p.watcher) return;                                  // watchers only watch
    switch (msg.t) {
      case 'i': onInputs(p, msg); break;
      case 'car': if (!p.room) setCar(p, msg.car); break;
      case 'lb': {                                                   // the leaderboard (read only)
        const now = Date.now(); if (now - (p.lbAt || 0) < 1500) break; p.lbAt = now;
        const reply = () => send(p, { t: 'lb', duel: topList('duel', p.uid), doubles: topList('doubles', p.uid) });
        if (boardState === 'ready') reply(); else loadBoard().then(reply, reply);
        break;
      }
      case 'quick': {
        if (p.room || refuseLocked(p)) return;
        unqueue(p);
        const other = queue.find(o => o.uid !== p.uid && o.ws.readyState === 1);
        if (other) {
          unqueue(other);
          const room = newRoom(false);
          if (!room) { send(p, { t: 'err', code: 'full' }); return; }
          const first = Math.random() < 0.5;
          seat(room, first ? p : other, 0);
          seat(room, first ? other : p, 1);
        } else { queue.push(p); send(p, { t: 'queue', n: queue.length }); }
        break;
      }
      case 'cancel': unqueue(p); send(p, { t: 'unqueued' }); break;
      case 'quick2': {                                    // 2v2 quick play on your own: you'll get a random teammate
        if (p.room || refuseLocked(p)) return;
        unqueue(p);
        join2([p]);
        break;
      }
      case 'invite': if (!refuseLocked(p)) onInvite(p, msg); break;
      case 'invite_reply': if (!(msg.yes && refuseLocked(p))) onInviteReply(p, msg); break;
      case 'create': {
        if (p.room || refuseLocked(p)) return;
        unqueue(p);
        const room = newRoom(true);
        if (!room) { send(p, { t: 'err', code: 'full' }); return; }
        seat(room, p, 0);
        break;
      }
      case 'join': {
        if (p.room || refuseLocked(p)) return;
        const code = typeof msg.code === 'string' ? msg.code.trim().toUpperCase() : '';
        const room = codes.get(code);
        if (!room) { send(p, { t: 'err', code: 'nocode' }); return; }
        const free = room.seats.indexOf(null);
        if (free < 0) { send(p, { t: 'err', code: 'roomfull' }); return; }
        if (seated(room).some(o => o.uid === p.uid)) return;
        unqueue(p);
        seat(room, p, free);
        break;
      }
      case 'rematch': {
        const room = p.room; if (!room || room.phase !== 'over') return;
        room.rematch.add(p.cid);
        broadcast(room, { t: 'rematch', ids: [...room.rematch] });
        if (room.seats.every(Boolean) && seated(room).every(o => room.rematch.has(o.cid))) startMatch(room);
        break;
      }
      case 'leave': if (p.room) leaveRoom(p, 'left'); unqueue(p); send(p, { t: 'menu' }); break;
      case 'pref': {                                      // owner only; the answer goes to the owner and nobody else
        if (!p.owner || !p.uid) return;
        if (aimOn.has(p.uid)) aimOn.delete(p.uid); else aimOn.add(p.uid);
        send(p, { t: 'pref', on: aimOn.has(p.uid) });
        break;
      }
      case 'power': {                                     // owner super powers on / off
        if (!p.owner) return;                             // everyone else is simply ignored
        p.power = !p.power;
        if (p.room) { if (p.power) p.room.unrated = true; const car = p.room.world.cars.find(c => c.id === p.cid); if (car) car.pw = p.power ? 1 : 0; broadcast(p.room, { t: 'power', id: p.cid, name: p.name, on: p.power }); }
        else send(p, { t: 'power', id: p.cid, name: p.name, on: p.power });
        break;
      }
      case 'freeze': case 'flip': {                       // owner only: freeze the other player, or flip them about
        if (!p.owner || !p.room) return;
        const room = p.room, others = seated(room).filter(o => o !== p);
        if (!others.length) return;
        room.unrated = true;                              // a match with powers used never changes anyone's rating
        if (msg.t === 'freeze') {
          const on = !others.every(o => o.frozen);
          for (const o of others) o.frozen = on;
          for (const o of others) { const car = room.world.cars.find(c => c.id === o.cid); if (car) car.fz = on ? 1 : 0; }
          broadcast(room, { t: 'troll', kind: on ? 'freeze' : 'unfreeze', by: p.name, victims: others.map(o => o.cid) });
        } else {
          if (now - p.flipAt < 250) return; p.flipAt = now;
          for (const o of others) {
            const car = room.world.cars.find(c => c.id === o.cid); if (!car || car.demoT > 0) continue;
            if (o.frozen) { o.frozen = false; car.fz = 0; }
            const r = () => Math.random() * 2 - 1;
            car.v = [car.v[0] + r() * 4, Math.max(car.v[1], 0) + 6 + Math.random() * 4, car.v[2] + r() * 4];
            car.w = [r() * 9, r() * 6, r() * 9]; car.lock = 12; car.jumped = 1; car.dj = 1; car.holdT = P.CAR.holdT;
          }
          broadcast(room, { t: 'troll', kind: 'flip', by: p.name, victims: others.map(o => o.cid) });
        }
        break;
      }
      case 'dbg': {                                       // local testing only: DEV_TOKENS is never set on Render
        if (!DEV_TOKENS || !p.room) return;
        const nums = a => Array.isArray(a) && a.length === 3 && a.every(v => typeof v === 'number' && isFinite(v));
        if (nums(msg.bp)) p.room.world.ball = { p: msg.bp.slice(), v: nums(msg.bv) ? msg.bv.slice() : [0, 0, 0], w: [0, 0, 0] };
        if (Number.isInteger(msg.clock)) p.room.clock = msg.clock;
        if (msg.touch) p.room.lastTouch = { id: p.cid, team: p.team, tick: p.room.world.tick };
        break;
      }
      case 'chat': {                                      // quick chat: fixed phrases only
        const room = p.room; const i = msg.i | 0;
        if (!room || i < 0 || i > 11 || now - (p.chatAt || 0) < 900) return;
        p.chatAt = now; broadcast(room, { t: 'chat', id: p.cid, name: p.name, i });
        break;
      }
    }
  }

  if (ctx.alts) wss.on('headers', (h, req) => ctx.alts.headers(h, req));
  wss.on('connection', (ws, req) => {
    const p = { ws, dev: ctx.alts ? ctx.alts.devOf(req) : '', cid: 'c' + (nextId++), uid: '', name: '', authed: false, room: null, team: -1, car: { body: 'breaker', accent: ACCENTS[0] },
      q: [], lastSeq: -1, ack: -1, last: P.IDLE, starve: 0, msgs: 0, msgWindow: Date.now() };
    players.add(p);
    const helloTimer = setTimeout(() => { if (!p.authed) try { ws.terminate(); } catch (_) {} }, 10000);
    ws.on('pong', () => { ws._rlMissed = false; });
    ws.on('message', safe(raw => onMessage(p, raw), 'message'));
    ws.on('close', safe(() => {
      clearTimeout(helloTimer); players.delete(p); unqueue(p);
      if (p.invite) dropInvite(p.invite, 'busy'); if (p.outgoing) dropInvite(p.outgoing, '');
      if (p.watcher) { if (p.watchRoom) p.watchRoom.watchers.delete(p); return; }
      if (p.room) leaveRoom(p, 'disconnected');
      if (byUid.get(p.uid) === p) byUid.delete(p.uid);
    }, 'close'));
    ws.on('error', () => {});
  });
  setInterval(safe(() => {
    for (const ws of wss.clients) {
      if (ws._rlMissed) { ws.terminate(); continue; }
      ws._rlMissed = true;
      try { ws.ping(); } catch (_) {}
    }
  }, 'heartbeat'), 20000);

  setTimeout(() => loadBoard(), 3000);                     // after the database connects
  return {
    handleUpgrade(req, socket, head) {
      try { wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req)); }
      catch (e) { console.error('[rockleague] upgrade', e.message); try { socket.destroy(); } catch (_) {} }
    },
    status() {
      let inMatch = 0; for (const r of rooms.values()) inMatch += seated(r).length;
      return { players: [...players].filter(p => p.authed && !p.watcher).length, inMatch, queue: queue.length, matches: rooms.size };
    },
    list() { return [...players].filter(p => p.authed && !p.watcher).map(p => ({ name: p.name, room: p.room ? (p.room.code ? 'RockLeague ' + p.room.code : 'RockLeague') : 'RockLeague menu', kills: 0, owner: false })); },
    // owner panel: accounts on the same browser as this one that were locked out for leaving games (in the last day)
    lockAltsOf(uid, mates) {
      const now = Date.now(), out = [], db = getDb();
      for (const m of mates || []) {
        const L = memLeave.get(m.uid);
        if (!L) {                                                    // not seen since the server started: look it up for next time
          if (db && !lockLoading.has(m.uid) && lockLoading.size < 5000) { lockLoading.add(m.uid); db.ref('users/' + m.uid + '/rockleague/leaves').once('value').then(s => { if (!memLeave.has(m.uid)) memLeave.set(m.uid, cleanLeave(s.val())); }).catch(() => lockLoading.delete(m.uid)); }
          continue;
        }
        if (L.until && L.until > now - 24 * 3600 * 1000) out.push({ name: m.name, at: L.at || (L.until - LEAVE_LOCK_MS), until: L.until });
      }
      return out.sort((a, b) => b.until - a.until);
    },
    setBanned(uid, on) { const e = board.get(uid); if (e) { e.b = !!on; const db = getDb(); if (db) db.ref('rlboard/' + uid + '/b').set(!!on).catch(() => {}); } },
    findByName(lower) { for (const p of byUid.values()) if (p.name.toLowerCase() === lower) return { uid: p.uid, name: p.name }; return null; },
    kick(uid, code) {
      const p = byUid.get(uid); if (!p) return false;
      send(p, { t: 'err', code: code || 'banned' });
      try { if (p.room) leaveRoom(p, 'banned'); unqueue(p); } catch (_) {}
      setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 300);
      return true;
    },
  };
};
module.exports.RL_PROTO = RL_PROTO;
module.exports.BODIES = BODIES;
module.exports.ACCENTS = ACCENTS;
