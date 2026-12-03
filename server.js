'use strict';
// Baseplate FPS game server.
// Runs every match: one big public match plus private rooms with codes. Each room plays rounds of
// free for all, team deathmatch or last man standing, then everyone votes on the next map and mode.
// Players sign in with Firebase; the server checks their sign-in, decides every hit, kill and win,
// and saves each account's stats to the Firebase Realtime Database.

const http = require('http');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const MAPS = require('./maps.js');
const COS = require('./cosmetics.js');

const PORT = Number(process.env.PORT) || 8080;
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || 'baseplatefps-e1fc1';
const DATABASE_URL = process.env.FIREBASE_DATABASE_URL || 'https://baseplatefps-e1fc1-default-rtdb.asia-southeast1.firebasedatabase.app';
const DEV_TOKENS = process.env.DEV_TOKENS === '1';           // local testing only, never set this on Render
const PROTO = 8;
const EMAIL_DOMAIN = 'players.baseplatefps.game';
const USER_RE = /^[A-Za-z0-9]{3,20}$/;

const TICK_HZ = 15;
const START_S = Number(process.env.START_S) || 6;            // everyone spawns and reads the round explainer
const ROUND_S = Number(process.env.ROUND_S) || 600;          // 10 minute rounds
const VOTE_S = Number(process.env.VOTE_S) || 20;             // vote for the next map and mode
const RESPAWN_MS = Number(process.env.RESPAWN_MS) || 3000, PROTECT_MS = 2000, LEAVE_HURT_MS = 10000;
const GRACE_S = 25, SHRINK_S = 180, ZONE_DPS = 4;            // last man standing only
const PUBLIC_MAX = 50, PRIVATE_MAX = 16;
const MODES = ['tdm', 'ffa', 'lms'];
const MODE_NAMES = { tdm: 'Team deathmatch', ffa: 'Free for all', lms: 'Last man standing' };
const TEAM_NAMES = ['Blue', 'Red'];
const WEAPONS = {
  rifle:  { interval: 60 / 750, body: 20, head: 45, range: 330, mag: 30, reload: 2100 },
  pistol: { interval: 60 / 420, body: 24, head: 55, range: 150, falloffAt: 40, falloff: 0.75, mag: 12, reload: 1500 },
  sniper: { interval: 1.6,      body: 100, head: 150, range: 720, mag: 1, reload: 2200 },    // one round, then a reload; any hit kills
};
const WEAPON_LIST = ['rifle', 'pistol', 'sniper'];
const SWITCH_LOCK_MS = 900;                                  // client waits 1.0 s; a little slack for lag
const RELOAD_SLACK_MS = 250;                                 // allow for lag before a reload is "done"
const RELOAD_REFILL = 1.44 / 2.1;                            // the client's fresh mag goes in this far through the reload
const SHOT_BURST = 2.5;                                      // shots that may arrive bunched together by network jitter
const HIST_MS = 800;                                         // how far back a shooter's view of a target may lag
const HIST_TOL = 1.0;                                        // metres the shooter's view may stray from the target's real path
const CROUCH_DROP = 0.38;                                    // how much lower a crouching body's chest and head sit

/* ---------- Firebase ---------- */
let admin = null, db = null;
try {
  admin = require('firebase-admin');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)), databaseURL: DATABASE_URL, projectId: PROJECT_ID });
    db = admin.database();
    console.log('Firebase connected: stats will be saved.');
  } else {
    admin.initializeApp({ projectId: PROJECT_ID });
    console.warn('FIREBASE_SERVICE_ACCOUNT is not set: sign-ins are checked, but stats only last until the server restarts.');
  }
} catch (e) {
  console.error('Firebase setup failed:', e.message);
}

const memStats = new Map();   // uid -> stats, used when there's no database (and as a cache)
const blankStats = () => Object.fromEntries(COS.STATS.map(k => [k, 0]));

// sign-in checks: a real sign-in is checked once and remembered until it expires (reconnects cost nothing), junk is turned
// away before any work is done, and the checks themselves are rate limited so a flood of fake logins can't use up the CPU
const GUARD = require('./guard.js')();
const JWT_RE = /^[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/;
const tokOk = new Map(), tokBad = new Map();
const tokKey = t => require('crypto').createHash('sha256').update(t).digest('base64');
setInterval(() => { const now = Date.now(); for (const [k, v] of tokOk) if (v.until < now) tokOk.delete(k); for (const [k, v] of tokBad) if (v < now) tokBad.delete(k); }, 60000).unref();
async function verifyToken(token) {
  if (DEV_TOKENS && typeof token === 'string' && token.startsWith('dev:')) {
    const [, uid, name, kills] = token.split(':');
    if (!uid || !USER_RE.test(name || '')) throw new Error('bad dev token');
    if (kills && !memStats.has(uid)) memStats.set(uid, Object.assign(blankStats(), { kills: Number(kills) || 0 }));
    return { uid, email: name.toLowerCase() + '@' + EMAIL_DOMAIN, devName: name };
  }
  if (!admin || typeof token !== 'string' || token.length > 4096 || !JWT_RE.test(token)) throw new Error('no auth');
  const k = tokKey(token), now = Date.now();
  const hit = tokOk.get(k); if (hit && hit.until > now) return { uid: hit.uid, email: hit.email };
  if (tokBad.has(k)) throw new Error('no auth');
  if (!(await GUARD.auth())) throw new Error('busy');
  let d;
  try { d = await admin.auth().verifyIdToken(token); }
  catch (e) { if (/argument-error|invalid-id-token|id-token-expired|id-token-revoked/.test(String(e && e.code)) && tokBad.size < 50000) tokBad.set(k, now + 10 * 60000); throw e; }
  if (tokOk.size >= 50000) tokOk.clear();
  tokOk.set(k, { uid: d.uid, email: d.email || '', until: Math.min((Number(d.exp) || 0) * 1000, now + 60 * 60000) });
  return { uid: d.uid, email: d.email || '' };
}

// the anti-cheat: watches what every Baseplate FPS player sends, and quietly flags cheaters for the owner (fps-anticheat.js)
let AC = null;
let BANK = null;                                              // cash, crates and wraps (fps-bank.js): only the server changes them
function acCall(fn) { try { if (AC) fn(AC); } catch (e) { console.error('[anti-cheat]', e && e.stack || e); } }
const modRec = new Map();     // uid -> { banned, tamperAt } — cheater warnings and bans, server-only

async function loadProfile(who, requested, requestedSkins) {
  const fromEmail = String(who.email).split('@')[0];
  let name = who.devName || fromEmail;
  const pickSlots = a => Object.fromEntries(COS.SLOTS.map(sl => [sl, a && typeof a[sl] === 'string' && COS.item(sl, a[sl]) ? a[sl] : 'none']));
  // what you're wearing comes with your join request; it's checked against your real stats below,
  // so it can't be faked, and it doesn't depend on the website having saved it to the database first
  const asked = !!requested && typeof requested === 'object';
  let avatar = pickSlots(requested), saved = null;
  const pickSkins = a => Object.fromEntries(COS.WEAPON_LIST.map(w => [w, a && typeof a[w] === 'string' && COS.skin(w, a[w]) ? a[w] : 'default']));
  const askedSkins = !!requestedSkins && typeof requestedSkins === 'object';
  let skins = pickSkins(requestedSkins), savedSkins = null, grants = null;
  const stats = Object.assign(blankStats(), memStats.get(who.uid) || {});
  if (db) {
    try {
      const u = (await db.ref('users/' + who.uid).once('value')).val() || {};
      if (typeof u.username === 'string' && u.username.toLowerCase() === fromEmail) name = u.username;
      if (u.avatar && typeof u.avatar === 'object') { saved = pickSlots(u.avatar); if (!asked) avatar = saved; }
      if (u.grants && typeof u.grants === 'object') grants = u.grants;
      if (u.skins && typeof u.skins === 'object') { savedSkins = pickSkins(u.skins); if (!askedSkins) skins = savedSkins; }
      if (u.stats && typeof u.stats === 'object') for (const k of Object.keys(blankStats())) stats[k] = Number(u.stats[k]) || 0;
      if (u.mod && typeof u.mod === 'object' && !modRec.has(who.uid)) modRec.set(who.uid, { banned: !!u.mod.banned, tamperAt: Number(u.mod.tamperAt) || 0 });
    } catch (e) { console.warn('Could not read profile', who.uid, e.message); }
  }
  memStats.set(who.uid, stats);
  if (!USER_RE.test(name)) name = (fromEmail.replace(/[^A-Za-z0-9]/g, '').slice(0, 20)) || 'Player';
  // the owner list is matched against the verified sign-in email, so nobody can claim it from their browser
  const verified = String(who.email).toLowerCase() === fromEmail.toLowerCase() + '@' + EMAIL_DOMAIN ? fromEmail.toLowerCase() : '';
  const owner = !!verified && COS.isOwner(verified);
  return { name, stats, avatar, saved, skins, savedSkins, grants, owner, verified, banned: (modRec.get(who.uid) || {}).banned };
}

function onTamper(p) { acCall(A => A.onTamper(p)); }      // DevTools opened: never a warning or a ban, just a quiet flag for the owner

// The page's integrity check-in rides inside normal updates as an opaque, lightly-scrambled blob (msg.q).
// Only the server knows what the codes mean, so the page itself never spells out what it looks for.
const AC_KEY = [0x5b, 0x27, 0x9e, 0x34, 0xc1, 0x6a, 0xf0, 0x82];
const AC_CODE = {
  1: 'WebSocket was replaced', 2: 'WebSocket send was replaced', 3: 'requestAnimationFrame was replaced',
  4: 'Function toString was replaced', 5: 'JSON.parse was replaced', 6: 'JSON.stringify was replaced',
  7: 'WebSocket onmessage was replaced', 8: 'the connection is not a real WebSocket',
  10: 'an extra script was written straight into the page'
};
function decodeCheckin(q) {                                             // -> { findings:[strings], devtools:bool } or null
  if (typeof q !== 'string' || q.length > 4096) return null;
  try {
    const bin = Buffer.from(q, 'base64'); if (!bin.length) return null;
    const out = Buffer.allocUnsafe(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin[i] ^ AC_KEY[i % AC_KEY.length] ^ (i & 0xff);
    const list = JSON.parse(out.toString('utf8'));
    if (!Array.isArray(list)) return null;
    const findings = []; let devtools = false;
    for (const it of list.slice(1)) {                                  // index 0 is a throwaway nonce
      if (Array.isArray(it) && it[0] === 12 && typeof it[1] === 'string') findings.push('a script from ' + it[1].replace(/[^\x20-\x7e]/g, '').slice(0, 90));
      else if (it === 9) devtools = true;
      else if (AC_CODE[it]) findings.push(AC_CODE[it]);
    }
    return { findings: findings.slice(0, 6), devtools };
  } catch (_) { return null; }
}

function bestStreak(uid, n) {                                       // a record, not a running total
  const s = memStats.get(uid) || blankStats();
  if (n <= (s.bestStreak || 0)) return;
  s.bestStreak = n; memStats.set(uid, s);
  if (db) db.ref('users/' + uid + '/stats/bestStreak').transaction(v => Math.max(Number(v) || 0, n)).catch(e => console.warn('Streak not saved for', uid, e.message));
}
function addStats(uid, delta) {
  const s = memStats.get(uid) || blankStats();
  for (const k of Object.keys(delta)) s[k] = (s[k] || 0) + delta[k];
  memStats.set(uid, s);
  if (db) {
    const upd = {};
    for (const k of Object.keys(delta)) upd[k] = admin.database.ServerValue.increment(delta[k]);
    db.ref('users/' + uid + '/stats').update(upd).catch(e => console.warn('Stats not saved for', uid, e.message));
  }
}

/* ---------- helpers ---------- */
const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const r2 = v => Math.round(v * 100) / 100;
const vec3 = (a, lim) => Array.isArray(a) ? [clamp(num(a[0]), -lim, lim), clamp(num(a[1]), -lim, lim), clamp(num(a[2]), -lim, lim)] : null;
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
function newCode() { let s = ''; const b = crypto.randomBytes(5); for (let i = 0; i < 5; i++) s += CODE_CHARS[b[i] % CODE_CHARS.length]; return s; }
function send(p, msg) { if (p.ws.readyState === 1) { try { p.ws.send(typeof msg === 'string' ? msg : JSON.stringify(msg)); } catch (_) {} } }
function broadcast(room, msg) { const s = JSON.stringify(msg); for (const p of room.players.values()) send(p, s); if (room.watchers) for (const w of room.watchers) send(w, s); }
const pick = list => list[Math.floor(Math.random() * list.length)];

/* ---------- rooms ---------- */
const rooms = new Map();         // code -> room ('PUBLIC' is the big match)
const byUid = new Map();         // uid -> player (one connection per account)
let nextId = 1;

function makeRoom(code, isPublic) {
  const room = {
    code, isPublic, max: isPublic ? PUBLIC_MAX : PRIVATE_MAX, players: new Map(), watchers: new Set(),
    phase: 'wait', t: 0, rid: 0, mode: 'ffa', map: pick(MAPS.MAP_LIST), teamKills: [0, 0], cx: 0, cz: 0, zoneK: 0, result: '',
  };
  rooms.set(code, room);
  return room;
}
makeRoom('PUBLIC', true);
if (DEV_TOKENS && MODES.includes(process.env.START_MODE)) rooms.get('PUBLIC').mode = process.env.START_MODE;   // local tests only
if (DEV_TOKENS && MAPS.MAPS[process.env.START_MAP]) rooms.get('PUBLIC').map = process.env.START_MAP;

const mapOf = room => MAPS.MAPS[room.map];
const phaseDur = room => room.phase === 'start' ? START_S : room.phase === 'live' ? ROUND_S : room.phase === 'vote' ? VOTE_S : 0;
const inRound = (room, p) => room.rid !== 0 && p.part === room.rid;

function zoneOf(room) {
  const zd = mapOf(room).zone;
  if (room.mode !== 'lms') return null;
  if (room.phase === 'live') room.zoneK = clamp((room.t - GRACE_S) / SHRINK_S, 0, 1);
  else if (room.phase !== 'vote') room.zoneK = 0;
  const k = room.zoneK;
  return { x: room.cx * k, z: room.cz * k, r: zd.r0 + (zd.r1 - zd.r0) * k, k };
}

// spawn somewhere open, as far as practical from the nearest enemy
function chooseSpawn(room, p) {
  const map = mapOf(room);
  const list = room.mode === 'tdm' && p.team >= 0 ? map.teamSpawns[p.team] : map.spawns;
  const foes = [...room.players.values()].filter(o => o !== p && o.alive && inRound(room, o) && !(room.mode === 'tdm' && o.team === p.team));
  const scored = list.map(([x, z]) => {
    let d = 1e9;
    for (const o of foes) d = Math.min(d, Math.hypot(o.s.p[0] - x, o.s.p[2] - z));
    return { x, z, d: d + Math.random() * 6 };
  }).sort((a, b) => b.d - a.d);
  return pick(scored.slice(0, Math.min(3, scored.length)));
}
function spawn(room, p) {
  const sp = chooseSpawn(room, p);
  const x = r2(sp.x + (Math.random() - 0.5) * 1.5), z = r2(sp.z + (Math.random() - 0.5) * 1.5);
  const yw = r2(Math.atan2(x, z));
  p.s.p = [x, 0, z]; p.s.v = [0, 0, 0]; p.s.yw = yw; p.lastPosAt = Date.now();
  p.hp = 100; p.alive = true; p.zoneAcc = 0; p.respawnAt = 0; p.protectUntil = Date.now() + PROTECT_MS;
  for (const id of WEAPON_LIST) p.ammo[id] = WEAPONS[id].mag;
  p.reloadUntil = 0;
  p.hist = [{ t: Date.now(), x, y: 0, z, vx: 0, vy: 0, vz: 0, cr: 0 }];   // a fresh life: no shooting at where they died
  p.s.cr = false;
  send(p, { t: 'spawn', p: p.s.p, yw });
}
function aliveIn(room) {
  const out = [];
  for (const p of room.players.values()) if (p.alive && inRound(room, p)) out.push(p);
  return out;
}
function assignTeam(room, p) {
  const n = [0, 0];
  for (const o of room.players.values()) if (o !== p && inRound(room, o) && o.team >= 0) n[o.team]++;
  p.team = n[0] < n[1] ? 0 : n[1] < n[0] ? 1 : (room.teamKills[0] <= room.teamKills[1] ? 0 : 1);
}

function startRound(room) {
  room.rid = 1 + Math.floor(Math.random() * 2e9);
  room.phase = 'start'; room.t = 0; room.result = ''; room.teamKills = [0, 0]; room.zoneK = 0;
  const c = mapOf(room).zone.centre;
  room.cx = r2((Math.random() - 0.5) * 2 * c); room.cz = r2((Math.random() - 0.5) * 2 * c);
  const list = [...room.players.values()].sort(() => Math.random() - 0.5);
  list.forEach((p, i) => {
    p.part = room.rid; p.kills = 0; p.deaths = 0; p.streak = 0; p.lastHurtBy = null; p.lastHurtAt = 0;
    p.team = room.mode === 'tdm' ? i % 2 : -1;
  });
  for (const p of list) spawn(room, p);
  console.log(`${room.code}: ${MODE_NAMES[room.mode]} on ${mapOf(room).name} starting with ${list.length} players`);
}
function toWait(room) {
  room.phase = 'wait'; room.t = 0; room.rid = 0; room.result = '';
  for (const p of room.players.values()) { p.part = 0; p.team = -1; if (!p.alive) spawn(room, p); }
}

function endRound(room) {
  const ps = [...room.players.values()].filter(p => inRound(room, p));
  let winners = [], text = '';
  if (room.mode === 'ffa') {
    const top = Math.max(0, ...ps.map(p => p.kills));
    const best = ps.filter(p => p.kills === top);
    if (top > 0 && best.length === 1) { winners = best; text = `${best[0].name} wins with ${top} ${top === 1 ? 'kill' : 'kills'}`; }
    else text = top > 0 ? `Draw: ${best.map(p => p.name).join(' and ')} tied on ${top} kills` : 'Draw: nobody got a kill';
  } else if (room.mode === 'tdm') {
    const [a, b] = room.teamKills;
    if (a !== b) { const w = a > b ? 0 : 1; winners = ps.filter(p => p.team === w); text = `${TEAM_NAMES[w]} team wins ${Math.max(a, b)} to ${Math.min(a, b)}`; }
    else text = `Draw: ${a} kills each`;
  } else {
    const alive = aliveIn(room);
    if (alive.length === 1) { winners = alive; text = `${alive[0].name} is the last one standing`; }
    else text = 'Time ran out: no winner';
  }
  for (const p of ps) addStats(p.uid, { matches: 1 });
  for (const p of winners) addStats(p.uid, { wins: 1 });
  if (ps.length >= CASH_MIN_PLAYERS) for (const p of winners) payCash(room, p, 'win');
  room.cashPairs = new Map();                                       // the kill-pair limit starts over each round
  room.result = text;
  room.phase = 'vote'; room.t = 0;
  for (const p of room.players.values()) { p.voteMode = ''; p.voteMap = ''; }
  console.log(`${room.code}: round over. ${text}`);
}
function tally(room) {
  const mc = Object.fromEntries(MODES.map(m => [m, 0])), pc = Object.fromEntries(MAPS.MAP_LIST.map(m => [m, 0]));
  for (const p of room.players.values()) { if (p.voteMode in mc) mc[p.voteMode]++; if (p.voteMap in pc) pc[p.voteMap]++; }
  return { mc, pc };
}
function winnerOf(counts, current) {
  const top = Math.max(...Object.values(counts));
  if (top === 0) return pick(Object.keys(counts));             // nobody voted: anything can come up
  return pick(Object.keys(counts).filter(k => counts[k] === top));   // a tie: one of the tied options at random
}

// cash: 10 a kill and 100 a win, decided only here. A round needs 3 or more players in it to pay, and one player
// only earns from killing the same person a few times a round, so two accounts can't farm each other.
const CASH_MIN_PLAYERS = 3, CASH_PAIR_LIMIT = 6;
function payCash(room, p, why, victim) {
  if (!BANK || !p || !p.uid) return;
  const inIt = [...room.players.values()].filter(q => inRound(room, q)).length;
  if (inIt < CASH_MIN_PLAYERS) return;
  if (why === 'kill') {
    if (!victim || victim.uid === p.uid) return;
    if (!room.cashPairs) room.cashPairs = new Map();
    const key = p.uid + '>' + victim.uid, n = room.cashPairs.get(key) || 0;
    if (n >= CASH_PAIR_LIMIT) return;
    room.cashPairs.set(key, n + 1);
  }
  const amt = why === 'win' ? COS.CASH.win : COS.CASH.kill;
  const total = BANK.addCash(p.uid, amt);
  send(p, { t: 'cash', n: amt, why, total: total == null ? -1 : total });
}

function kill(room, victim, killer, weapon, head, byZone, quit) {
  if (!victim.alive) return;
  victim.alive = false; victim.hp = 0;
  const live = room.phase === 'live' && inRound(room, victim);
  if (live) {
    victim.deaths++;
    addStats(victim.uid, { deaths: 1 });
    if (killer && killer !== victim && inRound(room, killer)) {
      killer.kills++;
      if (room.mode === 'tdm' && killer.team >= 0) room.teamKills[killer.team]++;
      const add = { kills: 1 };
      if (head) add.headshots = 1;
      if (WEAPONS[weapon]) add[weapon + 'Kills'] = 1;
      addStats(killer.uid, add);
      payCash(room, killer, 'kill', victim);
      killer.streak = (killer.streak || 0) + 1;
      bestStreak(killer.uid, killer.streak);
    }
    victim.streak = 0;
    if (room.mode !== 'lms') victim.respawnAt = Date.now() + RESPAWN_MS;
  }
  const place = room.mode === 'lms' ? aliveIn(room).length + 1 : 0;
  broadcast(room, { t: 'kill', k: killer ? killer.name : '', v: victim.name, w: weapon || '', hs: head ? 1 : 0, z: byZone ? 1 : 0, left: quit ? 1 : 0 });
  if (!quit) {
    const kc = killer && !byZone && killer !== victim ? killer : null, ks = kc ? memStats.get(kc.uid) || blankStats() : null;
    send(victim, { t: 'died', by: byZone ? 'the zone' : killer ? killer.name : '', byId: killer && !byZone ? killer.id : 0, place, respawn: room.mode !== 'lms' && live ? RESPAWN_MS : 0,
      card: kc ? { n: kc.name, w: weapon || kc.s.w, k: ks.kills || 0, d: ks.deaths || 0, mk: kc.kills, md: kc.deaths, cos: kc.cos, sk: kc.skins, wr: kc.wraps || '', hs: head ? 1 : 0, team: kc.team } : null });
  }
  console.log(`${room.code}: ${byZone ? 'the zone' : killer ? killer.name : '?'} eliminated ${victim.name}${weapon ? ' (' + weapon + (head ? ', headshot' : '') + ')' : ''}${quit ? ' (left the match)' : ''}`);
}

function tickRoom(room, dt) {
  room.t += dt;
  const n = room.players.size, now = Date.now();
  switch (room.phase) {
    case 'wait':
      if (n >= 2) startRound(room);
      break;
    case 'start':
      if (n < 2) toWait(room);
      else if (room.t >= START_S) { room.phase = 'live'; room.t = 0; }
      break;
    case 'live': {
      if (room.mode === 'lms') {
        const alive = aliveIn(room);
        if ((room.t > 1 && alive.length <= 1) || room.t >= ROUND_S) { endRound(room); break; }
        const z = zoneOf(room);
        for (const p of alive) {
          if (Math.hypot(p.s.p[0] - z.x, p.s.p[2] - z.z) <= z.r) continue;
          p.zoneAcc += ZONE_DPS * (z.k >= 1 ? 2.5 : 1) * dt;
          if (p.zoneAcc >= 1) {
            const d = Math.floor(p.zoneAcc); p.zoneAcc -= d; p.hp -= d;
            send(p, { t: 'hurt', a: d, zone: 1 });
            if (p.hp <= 0) kill(room, p, null, '', false, true);
          }
        }
      } else {
        if (n < 2) { console.log(`${room.code}: not enough players, round cancelled`); toWait(room); break; }
        if (room.t >= ROUND_S) { endRound(room); break; }
        for (const p of room.players.values()) if (!p.alive && p.respawnAt && now >= p.respawnAt && inRound(room, p)) spawn(room, p);
      }
      break;
    }
    case 'vote':
      if (room.t >= VOTE_S) {
        const { mc, pc } = tally(room);
        room.mode = winnerOf(mc, room.mode);
        room.map = winnerOf(pc, room.map);
        console.log(`${room.code}: vote picked ${MODE_NAMES[room.mode]} on ${mapOf(room).name}`);
        if (n >= 2) startRound(room); else toWait(room);
      }
      break;
  }

  // snapshot: [id, name, x, y, z, vx, vy, vz, yaw, pitch, flags, weapon, shots, ex, ey, ez, hp, cosmetic, kills, team, deaths, skins]
  const ps = [];
  let alive = 0;
  for (const p of room.players.values()) {
    const s = p.s, ir = inRound(room, p);
    if (p.alive && ir) alive++;
    const flags = (s.g ? 1 : 0) | (s.sp ? 2 : 0) | (s.ad ? 4 : 0) | (s.rl ? 8 : 0) | (p.alive ? 16 : 0) | (ir ? 32 : 0) | (now < p.protectUntil ? 64 : 0) | (s.cr ? 128 : 0);
    ps.push([p.id, p.name, s.p[0], s.p[1], s.p[2], s.v[0], s.v[1], s.v[2], s.yw, s.pt, flags,
      WEAPON_LIST.indexOf(s.w), p.shots, p.se[0], p.se[1], p.se[2], Math.max(0, Math.ceil(p.hp)), p.cos, p.kills, p.team, p.deaths, p.skins, p.wraps || '']);
  }
  const meta = { rid: room.rid, phase: room.phase, t: r2(room.t), dur: phaseDur(room), mode: room.mode, map: room.map,
    cx: room.cx, cz: room.cz, res: room.result, al: alive, n, code: room.isPublic ? '' : room.code, tk: room.teamKills };
  if (room.phase === 'vote') { const { mc, pc } = tally(room); meta.vm = MODES.map(m => mc[m]); meta.vp = MAPS.MAP_LIST.map(m => pc[m]); }
  broadcast(room, { t: 's', m: meta, ps });
  acCall(A => A.tickRoom(room, now));
}

setInterval(() => {
  for (const room of rooms.values()) tickRoom(room, 1 / TICK_HZ);
}, 1000 / TICK_HZ);

/* ---------- joining and leaving ---------- */
function joinRoom(p, room) {
  if (room.players.size === 0 && room.phase === 'wait' && !(DEV_TOKENS && process.env.START_MAP)) room.map = pick(MAPS.MAP_LIST);   // nobody here: a fresh random map
  p.room = room;
  room.players.set(p.id, p);
  p.part = 0; p.team = -1; p.kills = 0; p.deaths = 0;
  if (room.phase === 'live' && room.mode !== 'lms') {                      // join the round in progress
    p.part = room.rid;
    if (room.mode === 'tdm') assignTeam(room, p);
    spawn(room, p);
  } else if (room.phase === 'live') {
    p.alive = false; p.hp = 0;                                             // last man standing: watch until the next round
    const s = MAPS.MAPS[room.map].spawns[0]; p.s.p = [s[0], 0, s[1]];
  } else {
    if (room.phase === 'start') { p.part = room.rid; if (room.mode === 'tdm') assignTeam(room, p); }
    spawn(room, p);
  }
}
function leaveRoom(p, reason) {
  const room = p.room;
  if (!room) return;
  if (room.phase === 'live' && p.alive && inRound(room, p)) {
    // leaving to dodge a death still counts as one
    const recent = Date.now() - p.lastHurtAt < LEAVE_HURT_MS;
    if (room.mode === 'lms' || recent) {
      const by = recent && p.lastHurtBy && room.players.has(p.lastHurtBy.id) ? p.lastHurtBy : null;
      kill(room, p, by, '', false, false, true);
    }
  }
  room.players.delete(p.id);
  p.room = null;
  for (const w of room.watchers) if (w.watchTarget === p) { send(w, { t: 'err', code: 'watchend' }); setTimeout(() => { try { w.ws.close(); } catch (_) {} }, 200); }
  if (!room.isPublic && room.players.size === 0) rooms.delete(room.code);
  if (byUid.get(p.uid) === p) byUid.delete(p.uid);
  if (reason) console.log(`${p.name} left ${room.code} (${reason})`);
}

/* ---------- messages ---------- */
async function onHello(p, msg) {
  if (msg.v !== PROTO) { send(p, { t: 'err', code: 'version' }); p.ws.close(); return; }
  let who;
  try { who = await verifyToken(msg.token); }
  catch (e) { send(p, { t: 'err', code: 'auth' }); p.ws.close(); return; }
  ALTS.seen(p.dev, who);                                          // this account, this browser (before the ban check, so banned ones are noted too)
  if (p.ws.readyState !== 1) return;
  const prof = await loadProfile(who, msg.cos, msg.skins);
  if (p.ws.readyState !== 1) return;
  if (prof.verified) knownNames.set(prof.verified, who.uid);
  if (prof.banned) { send(p, { t: 'err', code: 'banned' }); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 400); return; }
  // the owner watching someone: not in the match, the snapshot, the player count or anyone's list
  if (typeof msg.watch === 'string' && msg.watch) {
    if (!isOwnerWho(who)) { send(p, { t: 'err', code: 'auth' }); p.ws.close(); return; }
    const lower = msg.watch.toLowerCase().slice(0, 20);
    let target = null; for (const q of byUid.values()) if (q.room && !q.watcher && q.name.toLowerCase() === lower) target = q;
    p.uid = who.uid; p.name = prof.name; p.authed = true; p.watcher = true;
    send(p, { t: 'welcome', id: -1, name: p.name, room: '', pub: true, max: 0, modes: MODES, maps: MAPS.MAP_LIST, roundS: ROUND_S, voteS: VOTE_S, watch: target ? target.id : 0, wname: target ? target.name : '' });
    if (target) { p.watchRoom = target.room; target.room.watchers.add(p); p.watchTarget = target; }
    return;
  }
  const old = byUid.get(who.uid);
  if (old && old !== p) { send(old, { t: 'err', code: 'elsewhere' }); leaveRoom(old, 'signed in elsewhere'); try { old.ws.close(); } catch (_) {} }

  let room;
  const req = String(msg.room || 'public');
  if (req === 'public') room = rooms.get('PUBLIC');
  else if (req === 'create') { let c = newCode(); while (rooms.has(c)) c = newCode(); room = makeRoom(c, false); }
  else room = rooms.get(req.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5));
  if (!room) { send(p, { t: 'err', code: 'no_room' }); p.ws.close(); return; }
  if (room.players.size >= room.max) { send(p, { t: 'err', code: 'full' }); p.ws.close(); return; }

  const lo = String(msg.loadout || '').split(',');
  p.loadout = lo.length === 3 && WEAPON_LIST.every(w => lo.includes(w)) ? lo : WEAPON_LIST.slice();
  p.uid = who.uid; p.name = prof.name; p.authed = true;
  // only items this account has really unlocked are shown to anyone
  const wear = Object.fromEntries(COS.SLOTS.map(sl => [sl, COS.unlocked(sl, prof.avatar[sl], prof.stats, prof.owner) ? prof.avatar[sl] : 'none']));
  p.cos = COS.SLOTS.map(sl => wear[sl] === 'none' ? '' : wear[sl]).join('|');
  // keep the account's saved outfit in step (the server can always write it, whatever the database rules say)
  if (db && COS.SLOTS.some(sl => !prof.saved || prof.saved[sl] !== wear[sl])) db.ref('users/' + who.uid + '/avatar').set(wear).catch(e => console.warn('avatar not saved for', who.uid, e.message));
  const skins = Object.fromEntries(COS.WEAPON_LIST.map(w => [w, COS.skinUnlocked(w, prof.skins[w], prof.owner, prof.grants, prof.verified) ? prof.skins[w] : 'default']));
  p.skins = COS.WEAPON_LIST.map(w => skins[w] === 'default' ? '' : skins[w]).join('|');
  if (db && COS.WEAPON_LIST.some(w => !prof.savedSkins || prof.savedSkins[w] !== skins[w])) db.ref('users/' + who.uid + '/skins').set(skins).catch(e => console.warn('skins not saved for', who.uid, e.message));
  if (BANK) await BANK.gift(who.uid, who.email).catch(e => console.warn('gift failed', e.message));   // one-off gifts (Seb's birthday cash)
  const bank = BANK ? await BANK.load(who.uid, prof.owner).catch(() => null) : null;
  if (p.ws.readyState !== 1) return;
  p.wraps = BANK && bank ? BANK.wrapsFor(bank, skins) : '';
  p.s.w = p.loadout[0]; p.wSince = 0;
  byUid.set(p.uid, p);
  send(p, { t: 'welcome', id: p.id, name: p.name, cos: p.cos, skins: p.skins, wraps: p.wraps, cash: bank ? bank.cash : 0, room: room.isPublic ? '' : room.code, pub: room.isPublic, max: room.max,
    modes: MODES, maps: MAPS.MAP_LIST, roundS: ROUND_S, voteS: VOTE_S });
  joinRoom(p, room);
  console.log(`${p.name} joined ${room.code} (${room.players.size} players)`);
}

function onUpdate(p, msg) {
  const s = p.s, now = Date.now(), map = mapOf(p.room), half = map.half;
  const pos = vec3(msg.p, half + 2);
  if (pos) {
    pos[0] = clamp(pos[0], -half, half); pos[2] = clamp(pos[2], -half, half); pos[1] = clamp(pos[1], 0, 12);
    const dtS = Math.max(0.02, (now - (p.lastPosAt || now)) / 1000);
    const moved = Math.hypot(pos[0] - s.p[0], pos[2] - s.p[2]);
    // local tests use dev tokens and teleport bots around; AC_FORCE turns the checks on anyway to test them
    const check = p.alive && (!DEV_TOKENS || process.env.AC_FORCE);
    const bad = !check ? '' :
      moved > 9.5 * dtS + 1.5 ? 'too fast' :                               // faster than a sprint can carry you
      MAPS.illegalStand(map, pos[0], pos[1], pos[2]) ? 'inside a wall or floating' :   // inside a wall, or floating
      MAPS.crossedWall(map, s.p[0], s.p[2], pos[0], pos[2], Math.min(s.p[1], pos[1])) ? 'through a wall' : '';   // stepped through a wall
    if (bad) acCall(A => A.onBadMove(p, now, bad));
    if (bad) {
      if (now - (p.lastFixAt || 0) > 500) { p.lastFixAt = now; send(p, { t: 'pos', p: s.p }); }   // snap them back
    } else { s.p = pos; p.lastPosAt = now; }
  }
  const v = vec3(msg.v, 40); if (v) s.v = v;
  // where this player has been lately, so shots can be checked against what the shooter actually saw
  const h = p.hist;
  h.push({ t: now, x: s.p[0], y: s.p[1], z: s.p[2], vx: s.v[0], vy: s.v[1], vz: s.v[2], cr: s.cr ? 1 : 0 });
  while (h.length > 2 && now - h[1].t > HIST_MS) h.shift();
  if (h.length > 40) h.splice(0, h.length - 40);
  s.yw = num(msg.yw, s.yw); s.pt = clamp(num(msg.pt, s.pt), -1.6, 1.6);
  s.g = !!msg.g; s.sp = !!msg.sp; s.ad = !!msg.ad; s.rl = !!msg.rl; s.cr = !!msg.cr;
  acCall(A => A.onUpdate(p, now));
  if (msg.q !== undefined) {                                             // the integrity check-in folded into this update
    const c = decodeCheckin(msg.q);
    if (c) { acCall(A => A.onHeartbeat(p, { x: c.findings })); if (c.devtools) onTamper(p); }
  }
  if (typeof msg.w === 'string' && msg.w !== s.w && p.loadout.includes(msg.w)) {
    // switching cancels a reload, like on the client; if the new mag was already in, the client kept it
    if (p.reloadUntil && p.reloadWeapon === s.w && now >= p.reloadStart + RELOAD_REFILL * WEAPONS[s.w].reload - 120) p.ammo[s.w] = WEAPONS[s.w].mag;
    s.w = msg.w; p.wSince = now; p.reloadUntil = 0;
  }
}

function refreshAmmo(p, now) {                                            // a reload finishes lazily, when it next matters
  if (p.reloadUntil && now >= p.reloadUntil - RELOAD_SLACK_MS) { p.ammo[p.reloadWeapon] = WEAPONS[p.reloadWeapon].mag; p.reloadUntil = 0; }
}
function startReload(p, now) {
  if (p.reloadUntil || !WEAPONS[p.s.w]) return;
  p.reloadWeapon = p.s.w; p.reloadStart = now; p.reloadUntil = now + WEAPONS[p.s.w].reload;
}
function onReload(p) {
  const now = Date.now(), w = WEAPONS[p.s.w];
  if (!p.alive || !w) return;
  refreshAmmo(p, now);
  if (!p.reloadUntil && p.ammo[p.s.w] < w.mag) startReload(p, now);
}

/* --- hit checks. The shooter sees everyone slightly in the past (their ping plus the snapshot rate), so a shot is
   tested against where the target was drawn on the shooter's screen. That spot has to lie on the path the target
   really took over the last HIST_MS, so nobody can hit a target that was never there. --- */
function segDist(px, py, pz, ax, ay, az, bx, by, bz) {
  const dx = bx - ax, dy = by - ay, dz = bz - az, l2 = dx * dx + dy * dy + dz * dz;
  const u = l2 > 1e-9 ? clamp(((px - ax) * dx + (py - ay) * dy + (pz - az) * dz) / l2, 0, 1) : 0;
  return Math.hypot(px - (ax + dx * u), py - (ay + dy * u), pz - (az + dz * u));
}
function crouchRange(target, now) {                                        // how crouched the target may have looked lately
  let lo = target.s.cr ? 1 : 0, hi = lo;
  for (const e of target.hist || []) if (now - e.t <= HIST_MS + 300) { lo = Math.min(lo, e.cr || 0); hi = Math.max(hi, e.cr || 0); }
  return [lo, hi];
}
function onTargetPath(target, x, y, z, now) {
  const h = target.hist || [], s = target.s;
  const pts = h.filter(e => now - e.t <= HIST_MS + 100);
  pts.push({ x: s.p[0], y: s.p[1], z: s.p[2], vx: s.v[0], vy: s.v[1], vz: s.v[2] });
  let best = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    // the shooter's client runs a target ahead along its velocity for up to 0.25 s between snapshots
    best = Math.min(best, segDist(x, y, z, a.x, a.y, a.z, a.x + a.vx * 0.25, Math.max(0, a.y + a.vy * 0.25), a.z + a.vz * 0.25));
    if (i > 0) { const b = pts[i - 1]; best = Math.min(best, segDist(x, y, z, b.x, b.y, b.z, a.x, a.y, a.z)); }
  }
  return best <= HIST_TOL;
}
function raySphere(ox, oy, oz, dx, dy, dz, cx, cy, cz, R) {
  const ax = ox - cx, ay = oy - cy, az = oz - cz;
  const b = ax * dx + ay * dy + az * dz, c = ax * ax + ay * ay + az * az - R * R, disc = b * b - c;
  if (disc < 0) return -1;
  const sq = Math.sqrt(disc);
  let t = -b - sq; if (t < 0) t = -b + sq;
  return t >= 0 ? t : -1;
}
function rayCapsule(ox, oy, oz, dx, dy, dz, x, y0, y1, z, R) {           // an upright capsule from y0 to y1
  const L = y1 - y0, bx = ox - x, by = oy - y0, bz = oz - z;
  const b = dy * L, c = L * L, dd = dx * bx + dy * by + dz * bz, e = L * by, den = c - b * b;
  let s = den > 1e-8 ? clamp((e - b * dd) / den, 0, 1) : 0;
  let t = b * s - dd;
  if (t < 0) { t = 0; s = clamp(e / c, 0, 1); }
  const qx = ox + dx * t - x, qy = oy + dy * t - (y0 + L * s), qz = oz + dz * t - z;
  const d2 = qx * qx + qy * qy + qz * qz;
  if (d2 > R * R) return -1;
  const hit = t - Math.sqrt(R * R - d2);
  return hit >= 0 ? hit : -1;
}

function onShot(p, msg) {
  const room = p.room, now = Date.now(), wid = p.s.w, w = WEAPONS[wid];
  if (!room || !w || !p.alive || msg.w !== wid) return;
  const ac = (r, t, hd) => acCall(A => A.onShot(p, msg, now, r, t || null, hd));
  if (now - p.wSince < SWITCH_LOCK_MS) return;                             // just switched weapons
  refreshAmmo(p, now);
  if (p.reloadUntil && now < p.reloadUntil - RELOAD_SLACK_MS) return ac('fast');   // still reloading
  // fire rate: a small bucket of shots that refills at the gun's rate, so jitter-bunched packets still count
  p.shotCredit = Math.min(SHOT_BURST, p.shotCredit + (now - p.creditAt) / (w.interval * 1000 * 0.92));
  p.creditAt = now;
  if (p.shotCredit < 0.95) return ac('fast');                              // faster than the gun can fire
  if (p.ammo[wid] <= 0) { startReload(p, now); return ac('fast'); }        // out of ammo: no free shots
  p.shotCredit -= 1;
  p.ammo[wid]--;
  if (p.ammo[wid] <= 0) startReload(p, now);
  p.lastShot = now;
  p.shots++;
  p.protectUntil = 0;                                                      // shooting ends spawn protection
  const se = vec3(msg.se, 3000); if (se) p.se = se.map(r2);

  const target = msg.hit ? room.players.get(Number(msg.hit)) : null;
  if (!msg.hit) return ac('miss');
  if (!target || target === p || !target.alive || room.phase !== 'live' || !inRound(room, p) || !inRound(room, target)) return ac('miss');
  if (room.mode === 'tdm' && target.team === p.team) return ac('miss');    // no friendly fire
  if (now < target.protectUntil) return ac('miss');
  const map = mapOf(room), half = map.half + 2;
  const o = vec3(msg.o, half + 20), d = vec3(msg.d, 2), tp = vec3(msg.tp, half + 20);
  if (!o || !d || !tp) return ac('missing data', target);
  // the shot has to start at the shooter's own eyes
  if (Math.hypot(o[0] - p.s.p[0], o[2] - p.s.p[2]) > 2 || Math.abs(o[1] - (p.s.p[1] + 1.65)) > 1.3) return ac('fired from the wrong place', target);
  const dl = Math.hypot(d[0], d[1], d[2]); if (dl < 0.5) return ac('broken shot', target);
  const dx = d[0] / dl, dy = d[1] / dl, dz = d[2] / dl;
  // ...roughly the way they were looking (a generous cone: flicks happen between updates)
  const cp = Math.cos(p.s.pt);
  if (dx * -Math.sin(p.s.yw) * cp + dy * Math.sin(p.s.pt) + dz * -Math.cos(p.s.yw) * cp < 0.35) return ac('shot nowhere near their aim', target);
  // ...at a target drawn where it really was a moment ago
  if (!onTargetPath(target, tp[0], tp[1], tp[2], now)) return ac('target was never there', target);
  // ...and actually pass through the body there (same shapes the client tests, a hair bigger)
  const [clo, chi] = crouchRange(target, now), tc = clamp(num(msg.tc, 0), clo, chi), drop = CROUCH_DROP * tc;
  const tHead = raySphere(o[0], o[1], o[2], dx, dy, dz, tp[0], tp[1] + 1.66 - drop, tp[2], 0.18);
  const tBody = rayCapsule(o[0], o[1], o[2], dx, dy, dz, tp[0], tp[1] + 0.12, tp[1] + 1.42 - drop, tp[2], 0.3);
  if (tHead < 0 && tBody < 0) return ac('bullet missed the body', target);
  const head = tHead >= 0 && (tBody < 0 || tHead <= tBody + 0.05);         // the server decides headshots, not the client
  const dist = head ? tHead : tBody;
  if (dist > w.range + 4) return ac('out of range', target);
  // no wall between the shooter and where the shot lands
  if (MAPS.blocked(map, o[0], o[1], o[2], o[0] + dx * dist, o[1] + dy * dist, o[2] + dz * dist)) return ac('wall', target);
  ac('ok', target, head);

  let dmg = head ? w.head : w.body;
  if (w.falloffAt && dist > w.falloffAt) dmg = Math.round(dmg * w.falloff);
  target.hp -= dmg;
  target.lastHurtBy = p; target.lastHurtAt = now;
  const killed = target.hp <= 0;
  send(p, { t: 'hit', id: target.id, hd: head ? 1 : 0, k: killed ? 1 : 0 });
  send(target, { t: 'hurt', a: dmg, x: r2(o[0]), z: r2(o[2]) });
  if (killed) kill(room, target, p, wid, head, false);
}

function onVote(p, msg) {
  const room = p.room;
  if (!room || room.phase !== 'vote') return;
  if (MODES.includes(msg.mode)) p.voteMode = msg.mode;
  if (MAPS.MAP_LIST.includes(msg.map)) p.voteMap = msg.map;
}

/* ---------- server ---------- */
/* ---------- moderation (owners only) ----------
   The website sends the owner's Firebase sign-in token; the server checks it with Google and checks the
   signed-in email is an owner's. Nothing a browser sends can fake that, so nobody else can ban anyone. */
const adminLog = [];                                            // recent requests, for a simple rate limit
const knownNames = new Map();                                   // lower-case username -> uid, for everyone seen since the server started
// banned-before detector: which accounts have been on the same browser (alts.js; owner panel only, never sent to players)
// owner messages and jumpscares: every page on the site keeps a small connection at /notify (notify.js); only the owner can push
const NOTIFY = require('./notify.js')({ verifyToken: (...a) => verifyToken(...a), EMAIL_DOMAIN, isOwnerWho: w => isOwnerWho(w) });
let notifyLast = 0;
const IMG_MAX = 1200 * 1024;                                       // biggest picture the owner panel can send (it shrinks photos before sending)
function checkImage(src) {                                         // a real png / jpeg / webp / gif, nothing else (no svg, no scripts)
  const m = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(String(src || ''));
  if (!m) return null;
  const buf = Buffer.from(m[2], 'base64');
  if (!buf.length || buf.length > IMG_MAX) return null;
  const sig = { png: [0x89, 0x50, 0x4e, 0x47], jpeg: [0xff, 0xd8, 0xff], gif: [0x47, 0x49, 0x46, 0x38], webp: [0x52, 0x49, 0x46, 0x46] }[m[1]];
  if (!sig.every((b, i) => buf[i] === b)) return null;
  if (m[1] === 'webp' && buf.slice(8, 12).toString('latin1') !== 'WEBP') return null;
  return 'data:image/' + m[1] + ';base64,' + buf.toString('base64');
}
const ALTS = require('./alts.js')({ getDb: () => db, admin, modRec, secret: process.env.DEVICE_SECRET || process.env.FIREBASE_SERVICE_ACCOUNT || '', EMAIL_DOMAIN, isOwner: n => COS.isOwner(n) });
function adminSend(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function readBody(req, max) {
  return new Promise((resolve, reject) => {
    let n = 0; const chunks = [];
    req.on('data', c => { n += c.length; if (n > max) { reject(new Error('too big')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}
// is this verified sign-in an owner's? (the email comes from Google's check of the token, never from the browser)
function isOwnerWho(who) {
  const name = String(who && who.email || '').split('@')[0].toLowerCase();
  return !!name && String(who.email).toLowerCase() === name + '@' + EMAIL_DOMAIN && COS.isOwner(name);
}
// the owner panel's code lives here, not on the website, so nobody else can even see it
let ADMIN_PANEL = '';
try { ADMIN_PANEL = require('fs').readFileSync(require('path').join(__dirname, 'admin-panel.js'), 'utf8'); } catch (e) { console.warn('admin-panel.js missing:', e.message); }
async function adminUser(req) {
  const h = String(req.headers.authorization || '');
  if (!h.startsWith('Bearer ')) return null;
  let who; try { who = await verifyToken(h.slice(7)); } catch (_) { return null; }
  const name = String(who.email).split('@')[0].toLowerCase();
  if (String(who.email).toLowerCase() !== name + '@' + EMAIL_DOMAIN || !COS.isOwner(name)) return null;
  return { uid: who.uid, name };
}
async function findAccount(name) {                               // an account by username: online first, then the sign-in records
  const lower = name.toLowerCase();
  for (const p of byUid.values()) if (p.name.toLowerCase() === lower) return { uid: p.uid, name: p.name };
  const inRL = rlCall(x => x.findByName(lower), null); if (inRL) return inRL;
  const inOCB = ocbCall(x => x.findByName(lower), null); if (inOCB) return inOCB;
  const inSurf = surfCall(x => x.findByName(lower), null); if (inSurf) return inSurf;
  const inHB = hbCall(x => x.findByName(lower), null); if (inHB) return inHB;
  if (knownNames.has(lower)) return { uid: knownNames.get(lower), name };
  if (db && admin) {
    try { const u = await admin.auth().getUserByEmail(lower + '@' + EMAIL_DOMAIN); return { uid: u.uid, name: u.displayName || name }; }
    catch (_) { return null; }
  }
  return null;
}
async function onAdmin(req, res) {
  const me = await adminUser(req);                                // a fake or missing sign-in fails here, cheaply
  if (!me) return adminSend(res, 403, { error: 'Only the owner can do that.' });
  const now = Date.now();                                          // and even the owner's page can't flood it
  while (adminLog.length && now - adminLog[0] > 60000) adminLog.shift();
  if (adminLog.length >= 150) return adminSend(res, 429, { error: 'Too many requests. Wait a minute.' });
  adminLog.push(now);
  if (req.method === 'GET' && req.url === '/admin/players') {
    const list = [];
    for (const p of byUid.values()) if (p.room && !p.watcher) list.push({ name: p.name, uid: p.uid, game: 'baseplate-fps', room: 'Baseplate FPS ' + (p.room.isPublic ? 'public match' : 'match ' + p.room.code), kills: p.kills, owner: COS.isOwner(p.name) });
    for (const r of rlCall(x => x.list(), [])) list.push(Object.assign(r, { game: 'rockleague', owner: COS.isOwner(r.name) }));
    for (const r of ocbCall(x => x.list(), [])) list.push(Object.assign(r, { game: 'othercolourbike', owner: COS.isOwner(r.name) }));
    for (const r of surfCall(x => x.list(), [])) list.push(Object.assign(r, { game: 'swellsurf', owner: COS.isOwner(r.name) }));
    for (const r of hbCall(x => x.list(), [])) list.push(Object.assign(r, { game: 'highwaybike', owner: COS.isOwner(r.name) }));
    for (const pl of list) {                                        // the banned-before dot: worked out here, only ever sent to the owner
      const uid = pl.uid || knownNames.get(String(pl.name).toLowerCase()) || '';
      pl.alts = pl.owner ? [] : ALTS.bannedAltsOf(uid);
      pl.rlLocks = pl.owner || !uid ? [] : rlCall(x => x.lockAltsOf(uid, ALTS.devMates(uid)), []);   // RockLeague 20-minute lockouts on the same browser
      delete pl.uid;
    }
    return adminSend(res, 200, { players: list.sort((a, b) => a.name.localeCompare(b.name)) });
  }
  if (req.method === 'GET' && req.url === '/admin/online') return adminSend(res, 200, { online: NOTIFY.online() });   // everyone with the site open
  if (req.method === 'POST' && req.url === '/admin/notify') {      // a message or a jumpscare, straight onto their screen
    let body; try { body = await readBody(req, IMG_MAX * 1.4 + 4096); } catch (_) { return adminSend(res, 413, { error: "That picture's too big." }); }
    if (now - notifyLast < 1200) return adminSend(res, 429, { error: 'One at a time.' });
    const to = body.to === '*' ? '*' : String(body.to || '').trim().toLowerCase();
    if (to !== '*' && !USER_RE.test(to)) return adminSend(res, 400, { error: 'Pick who to send it to.' });
    let payload;
    if (body.kind === 'msg') {
      const text = String(body.text || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!text) return adminSend(res, 400, { error: 'Type a message.' });
      payload = { t: 'msg', text, secs: 3.5 };
    } else if (body.kind === 'img') {
      const src = checkImage(body.img);
      if (!src) return adminSend(res, 400, { error: 'That picture can\'t be sent (png, jpg, webp or gif, up to 1.2 MB).' });
      payload = { t: 'img', src, secs: 3 };
    } else return adminSend(res, 400, { error: 'Bad request.' });
    notifyLast = now;
    const n = NOTIFY.push(to, payload);
    console.log(`${me.name} sent a ${body.kind === 'img' ? 'jumpscare' : 'message'} to ${to === '*' ? 'everyone' : to} (${n} reached)`);
    if (!n) return adminSend(res, 200, { ok: true, n, msg: to === '*' ? 'Nobody else has the site open right now.' : to + " doesn't have the site open right now." });
    return adminSend(res, 200, { ok: true, n, msg: (body.kind === 'img' ? 'Jumpscare' : 'Message') + ' sent to ' + (to === '*' ? n + (n === 1 ? ' player' : ' players') : to) + '.' });
  }
  if (req.method === 'GET' && req.url === '/admin/panel.js') {     // the owner panel itself is only ever sent to the owner
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    res.end(ADMIN_PANEL); return;
  }
  if (req.method === 'GET' && req.url === '/admin/flags') return adminSend(res, 200, { flags: (AC ? AC.list() : []).map(f => { ALTS.warm(f.uid); return Object.assign({}, f, { alts: ALTS.bannedAltsOf(f.uid) }); }) });
  if (req.method === 'GET' && req.url.startsWith('/admin/flag?id=')) {
    const f = AC && AC.get(decodeURIComponent(req.url.slice(15)).slice(0, 40));
    return f ? adminSend(res, 200, { flag: f }) : adminSend(res, 404, { error: 'That flag is gone.' });
  }
  if (req.method === 'POST' && req.url === '/admin/flag') {
    let body; try { body = await readBody(req, 512); } catch (_) { return adminSend(res, 400, { error: 'Bad request.' }); }
    const f = AC && AC.get(String(body.id || '').slice(0, 40));
    if (!f) return adminSend(res, 404, { error: 'That flag is gone.' });
    if (body.action === 'reject') { AC.resolve(f.id); console.log(`${me.name} rejected the ${f.kind} flag on ${f.name}`); return adminSend(res, 200, { ok: true, msg: `Flag on ${f.name} rejected.` }); }
    if (body.action !== 'approve') return adminSend(res, 400, { error: 'Bad request.' });
    if (COS.isOwner(String(f.name).toLowerCase())) { AC.resolve(f.id); return adminSend(res, 400, { error: "Owners can't be banned." }); }
    AC.resolve(f.id);
    const r = await banAccount({ uid: f.uid, name: f.name }, me);
    AC.dropFor(f.uid);
    return adminSend(res, 200, r);
  }
  if (req.method !== 'POST' || !['/admin/ban', '/admin/unban'].includes(req.url)) return adminSend(res, 404, { error: 'Unknown request.' });
  let body; try { body = await readBody(req, 512); } catch (_) { return adminSend(res, 400, { error: 'Bad request.' }); }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!USER_RE.test(name)) return adminSend(res, 400, { error: 'Usernames are 3 to 20 letters and numbers.' });
  if (COS.isOwner(name)) return adminSend(res, 400, { error: "Owners can't be banned." });
  const acct = await findAccount(name);
  if (!acct) return adminSend(res, 404, { error: `No account called ${name}.` });
  if (req.url === '/admin/ban') return adminSend(res, 200, await banAccount(acct, me));
  modRec.set(acct.uid, { banned: false, tamperAt: 0 });
  rlCall(x => x.setBanned(acct.uid, false));
  ALTS.noteUnban(acct.uid);
  if (db) await db.ref('users/' + acct.uid + '/mod').remove().catch(e => console.warn('unban write failed', e.message));
  console.log(`${me.name} unbanned ${acct.name}`);
  return adminSend(res, 200, { ok: true, name: acct.name, msg: `${acct.name} is unbanned.` });
}
// a ban: saved, and kicked out of every game at once
async function banAccount(acct, me) {
  {
    modRec.set(acct.uid, { banned: true, tamperAt: Date.now() });
    ALTS.noteBan(acct.uid, acct.name, me.name);                                                            // remembered for good, for the banned-before dot
    if (db) await db.ref('users/' + acct.uid + '/mod').update({ banned: true, bannedAt: admin.database.ServerValue.TIMESTAMP, bannedBy: me.name }).catch(e => console.warn('ban write failed', e.message));
    const p = byUid.get(acct.uid);
    if (p) { send(p, { t: 'err', code: 'banned' }); if (p.room) leaveRoom(p, 'banned'); setTimeout(() => { try { p.ws.close(); } catch (_) {} }, 300); }
    rlCall(x => x.setBanned(acct.uid, true));                                                              // off the RockLeague leaderboard
    const kickedRL = !!rlCall(x => x.kick(acct.uid, 'banned'), false);                                     // kicked out of RockLeague too
    const kickedOCB = !!ocbCall(x => x.kick(acct.uid, 'banned'), false);                                   // and othercolourbike
    const kickedSurf = !!surfCall(x => x.kick(acct.uid, 'banned'), false);                                 // and SwellSurf
    const kickedHB = !!hbCall(x => x.kick(acct.uid, 'banned'), false);                                     // and Highway Bike
    const online = !!p || kickedRL || kickedOCB || kickedSurf || kickedHB;
    console.log(`${me.name} banned ${acct.name}${online ? ' (kicked from the match)' : ''}`);
    return { ok: true, name: acct.name, online, msg: online ? `${acct.name} is banned and was kicked.` : `${acct.name} is banned.` };
  }
}

/* ---------- RockLeague (the arcade's car football game) ----------
   It lives in its own file with its own connections and game loop. If it ever fails to load or
   throws, Baseplate FPS carries on exactly as before. */
try {
  BANK = require('./fps-bank.js')({ COS, getDb: () => db, admin, verifyToken, modRec, isOwnerWho, EMAIL_DOMAIN });
  console.log('Cash and crates are on');
} catch (e) { console.error('Cash and crates failed to start (the games are unaffected):', e && e.message); }
try {
  AC = require('./fps-anticheat.js')({ MAPS, mapOf, getDb: () => db, admin, enabled: () => !DEV_TOKENS || !!process.env.AC_FORCE });
  console.log('Anti-cheat is watching Baseplate FPS');
} catch (e) { console.error('Anti-cheat failed to start (the games are unaffected):', e && e.message); }
let RL = null;
try {
  RL = require('./rockleague.js')({ alts: ALTS, admin, getDb: () => db, verifyToken, modRec, knownNames, USER_RE, EMAIL_DOMAIN, DEV_TOKENS, isOwner: n => COS.isOwner(n), isOwnerWho });
  console.log('RockLeague is running on /rl');
} catch (e) { console.error('RockLeague failed to start (Baseplate FPS is unaffected):', e && e.message); }
let OCB = null;                                                   // othercolourbike: same idea, its own file, can't break the others
try {
  OCB = require('./othercolourbike.js')({ alts: ALTS, admin, getDb: () => db, verifyToken, modRec, knownNames, USER_RE, EMAIL_DOMAIN, DEV_TOKENS, isOwnerWho });
  console.log('othercolourbike is running on /ocb');
} catch (e) { console.error('othercolourbike failed to start (the other games are unaffected):', e && e.message); }
let SURF = null;                                                  // SwellSurf: same idea again, its own file, can't break the others
try {
  SURF = require('./swellsurf.js')({ alts: ALTS, admin, getDb: () => db, verifyToken, modRec, knownNames, USER_RE, EMAIL_DOMAIN, DEV_TOKENS, isOwnerWho });
  console.log('SwellSurf is running on /surf');
} catch (e) { console.error('SwellSurf failed to start (the other games are unaffected):', e && e.message); }
let HB = null;                                                    // Highway Bike: its own file again, can't break the others
try {
  HB = require('./highwaybike.js')({ alts: ALTS, admin, getDb: () => db, verifyToken, modRec, knownNames, USER_RE, EMAIL_DOMAIN, DEV_TOKENS, isOwnerWho });
  console.log('Highway Bike is running on /hb');
} catch (e) { console.error('Highway Bike failed to start (the other games are unaffected):', e && e.message); }
const hbCall = (fn, dflt) => { try { return HB ? fn(HB) : dflt; } catch (e) { console.error('[highwaybike]', e && e.message); return dflt; } };
const surfCall = (fn, dflt) => { try { return SURF ? fn(SURF) : dflt; } catch (e) { console.error('[swellsurf]', e && e.message); return dflt; } };
const ocbCall = (fn, dflt) => { try { return OCB ? fn(OCB) : dflt; } catch (e) { console.error('[othercolourbike]', e && e.message); return dflt; } };
const rlCall = (fn, dflt) => { try { return RL ? fn(RL) : dflt; } catch (e) { console.error('[rockleague]', e && e.message); return dflt; } };

let statusCache = '', statusAt = 0;
const server = http.createServer(GUARD.serverOptions, (req, res) => {
  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('ok'); return; }
  if (!GUARD.http(req, res)) return;                              // too many requests from one address (or everyone): 429
  if (req.url === '/status') {                                   // the arcade page shows how many are playing
    if (Date.now() - statusAt < 1000) { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); res.end(statusCache); return; }
    let n = 0; for (const r of rooms.values()) n += r.players.size;
    const pub = rooms.get('PUBLIC');
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
    statusAt = Date.now(); res.end(statusCache = JSON.stringify({ players: n, public: { players: pub.players.size, mode: pub.mode, map: pub.map, phase: pub.phase }, rockleague: rlCall(r => r.status(), null), othercolourbike: ocbCall(r => r.status(), null), swellsurf: surfCall(r => r.status(), null), highwaybike: hbCall(r => r.status(), null) }));
    return;
  }
  if (req.url.startsWith('/fps/')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '600' });
      res.end(); return;
    }
    if (!BANK) { res.writeHead(503, { 'access-control-allow-origin': '*' }); res.end(); return; }
    BANK.handle(req, res).catch(e => { console.error('bank error', e.message); try { res.writeHead(500, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); res.end('{"error":"Something went wrong."}'); } catch (_) {} });
    return;
  }
  if (req.url.startsWith('/admin/')) {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST', 'access-control-max-age': '600' });
      res.end(); return;
    }
    onAdmin(req, res).catch(e => { console.error('admin error', e.message); try { adminSend(res, 500, { error: 'Something went wrong.' }); } catch (_) {} });
    return;
  }
  let players = 0; for (const r of rooms.values()) players += r.players.size;
  res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' });
  if (DEV_TOKENS && req.url === '/stats') { res.end(JSON.stringify(Object.fromEntries(memStats))); return; }
  if (DEV_TOKENS && req.url === '/mod') { res.end(JSON.stringify(Object.fromEntries(modRec))); return; }
  if (DEV_TOKENS && req.url.startsWith('/dev/cash?') && BANK) {      // local tests only: never available when DEV_TOKENS is off (it always is on Render)
    const q = new URLSearchParams(req.url.slice(10)); const uid = String(q.get('uid') || ''), n = Math.floor(Number(q.get('n')) || 0);
    if (uid && n > 0) { BANK.addCash(uid, n); res.end(String((BANK.peek(uid) || {}).cash)); } else res.end('bad'); return;
  }
  const pub = rooms.get('PUBLIC');
  res.end(`Baseplate FPS game server is running. ${players} playing right now. Public match: ${MODE_NAMES[pub.mode]} on ${mapOf(pub).name} (${pub.phase}).\n`);
});
const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 });
server.on('upgrade', (req, socket, head) => {
  socket.on('error', () => {});
  if (!GUARD.upgrade(req, socket)) return;                          // too many connections from one address, or too fast: refused
  ALTS.tag(req);                                                    // the browser's device ID (read or handed out) for whichever game this is
  const path = String(req.url || '/').split('?')[0];
  if (path === '/notify') { NOTIFY.handleUpgrade(req, socket, head); return; }                     // owner messages / jumpscares (every page)
  if (path === '/rl') { if (RL) RL.handleUpgrade(req, socket, head); else socket.destroy(); return; }   // RockLeague
  if (path === '/ocb') { if (OCB) OCB.handleUpgrade(req, socket, head); else socket.destroy(); return; } // othercolourbike
  if (path === '/surf') { if (SURF) SURF.handleUpgrade(req, socket, head); else socket.destroy(); return; } // SwellSurf
  if (path === '/hb') { if (HB) HB.handleUpgrade(req, socket, head); else socket.destroy(); return; }       // Highway Bike
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));                         // Baseplate FPS (every other path, as before)
});

wss.on('headers', (h, req) => ALTS.headers(h, req));
wss.on('connection', (ws, req) => {
  const p = { id: nextId++, ws, dev: ALTS.devOf(req), uid: '', name: '', authed: false, room: null, loadout: WEAPON_LIST.slice(), cos: '',
    s: { p: [0, 0, 0], v: [0, 0, 0], yw: 0, pt: 0, g: true, sp: false, ad: false, rl: false, w: 'rifle' },
    hp: 100, alive: true, part: 0, team: -1, kills: 0, deaths: 0, shots: 0, se: [0, 0, 0], lastShot: 0, wSince: 0, zoneAcc: 0,
    respawnAt: 0, protectUntil: 0, lastHurtBy: null, lastHurtAt: 0, voteMode: '', voteMap: '',
    ammo: { rifle: 30, pistol: 12, sniper: 1 }, reloadUntil: 0, reloadStart: 0, reloadWeapon: '', skins: '||',
    hist: [], shotCredit: SHOT_BURST, creditAt: 0,
    lastPosAt: 0, lastFixAt: 0, msgs: 0, msgWindow: Date.now() };
  const helloTimer = setTimeout(() => { if (!p.authed) ws.terminate(); }, 10000);
  ws.on('pong', () => { ws._bpMissed = false; });
  ws.on('message', raw => {
    const now = Date.now();
    if (now - p.msgWindow > 1000) { p.msgWindow = now; p.msgs = 0; }
    if (++p.msgs > 90) return;                                              // flood guard
    let msg; try { msg = JSON.parse(raw); } catch (_) { return; }
    if (!msg || typeof msg !== 'object') return;
    if (!p.authed) { if (msg.t === 'hello' && !p.helloSeen) { p.helloSeen = true; onHello(p, msg).catch(e => { console.error(e); ws.close(); }); } return; }
    if (p.watcher) { if (msg.t === 'leave') ws.close(); return; }          // watchers only watch
    if (!p.room) return;
    if (msg.t === 'u') onUpdate(p, msg);                                    // the check-in rides inside the update (msg.q)
    else if (msg.t === 'f') onShot(p, msg);
    else if (msg.t === 'reload') onReload(p);
    else if (msg.t === 'vote') onVote(p, msg);
    else if (msg.t === 'leave') { leaveRoom(p, 'left'); ws.close(); }
    else acCall(A => A.onOdd(p, msg.t));                                        // the real game never sends anything else (old 'ac'/'tamper' now count as odd)
  });
  ws.on('close', () => { clearTimeout(helloTimer); if (p.watcher) { if (p.watchRoom) p.watchRoom.watchers.delete(p); return; } if (p.room) leaveRoom(p, 'disconnected'); });
  ws.on('error', () => {});
});

// drop connections that stop answering
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws._bpMissed) { ws.terminate(); continue; }
    ws._bpMissed = true;
    try { ws.ping(); } catch (_) {}
  }
}, 20000);

GUARD.harden(server);                                               // slow-drip connections time out
server.listen(PORT, () => console.log(`Baseplate FPS server listening on port ${PORT}${DEV_TOKENS ? ' (DEV TOKENS ON)' : ''}`));
