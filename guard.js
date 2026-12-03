/* Flood protection for the whole server (every game, the owner panel, everything).
   Render's network already soaks up the really big floods before they get here; this stops the rest from reaching the games:
   - how many connections one internet address (and everyone together) can have open, and how fast new ones can be opened
   - how many web requests one address (and everyone together) can make
   - any single connection pumping in far more data than a game ever sends gets cut off
   - sign-in checks are rate limited, so fake logins can't eat the CPU
   A whole school shares one internet address, so the per-address limits are set well above what a full class uses.
   Every limit can be changed with an environment variable on Render (names below) without touching code. */
module.exports = function createGuard() {
  const N = (k, d) => { const v = Number(process.env[k]); return Number.isFinite(v) && v > 0 ? v : d; };
  const LIM = {
    sockets: N('GUARD_SOCKETS', 3000),            // connections open at once, everyone together
    socketsPerIp: N('GUARD_SOCKETS_PER_IP', 400),  // ...from one internet address (each player uses 2: the arcade page and the game)
    newPerIp: N('GUARD_NEW_PER_IP', 300),          // new connections per 10 s from one address
    newGlobal: N('GUARD_NEW_PER_SEC', 400),        // new connections per second, everyone together
    httpPerIp: N('GUARD_HTTP_PER_IP', 900),        // web requests per minute from one address (each open arcade tab uses ~2)
    httpGlobal: N('GUARD_HTTP_PER_SEC', 400),      // web requests per second, everyone together
    bytes10: N('GUARD_BYTES_10S', 3 * 1024 * 1024),  // data one connection may send in 10 s (the biggest game sends ~200 KB)
    chunks10: N('GUARD_CHUNKS_10S', 6000),         // packets one connection may send in 10 s (the busiest game sends ~250)
    authPerSec: N('GUARD_AUTH_PER_SEC', 200),      // sign-in checks per second, everyone together (extra ones wait their turn)
  };
  // the player's real address: Cloudflare/Render put it in a header (a made-up header only dodges the per-address limits; the
  // overall limits still apply to everyone)
  function ipOf(req) {
    const h = req.headers || {};
    const v = h['cf-connecting-ip'] || String(h['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || '?';
    return String(v).slice(0, 64);
  }
  const open = new Map();                // ip -> sockets open
  let openAll = 0;
  const win = new Map();                 // `${kind}|${ip}` -> { t, n } (fixed windows)
  const bump = (key, ms) => { const now = Date.now(); let w = win.get(key); if (!w || now - w.t >= ms) { w = { t: now, n: 0 }; win.set(key, w); } return ++w.n; };
  setInterval(() => { const now = Date.now(); for (const [k, w] of win) if (now - w.t > 120000) win.delete(k); }, 60000).unref();
  const blocked = { sockets: 0, http: 0, floods: 0, auth: 0 };
  const said = new Map();                 // don't flood the logs either: one line per address per minute
  const note = (ip, what) => { const now = Date.now(); if (now - (said.get(ip + what) || 0) > 60000) { said.set(ip + what, now); console.warn(`[guard] ${what} from ${ip}`); } };

  // a new websocket connection: allowed? (call before handing it to a game)
  function upgrade(req, socket) {
    const ip = ipOf(req);
    const no = why => { blocked.sockets++; note(ip, why); try { socket.end('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); } catch (_) {} try { socket.destroy(); } catch (_) {} return false; };
    if (openAll >= LIM.sockets) return no('server full');
    if ((open.get(ip) || 0) >= LIM.socketsPerIp) return no('too many connections');
    if (bump('new|' + ip, 10000) > LIM.newPerIp) return no('connecting too fast');
    if (bump('new|*', 1000) > LIM.newGlobal) return no('connection burst (everyone)');
    open.set(ip, (open.get(ip) || 0) + 1); openAll++;
    socket._bpUp = true; socket.setTimeout(0);                  // the games have their own checks for quiet connections
    let bytes = 0, chunks = 0, t0 = Date.now(), done = false;
    socket.on('data', d => {                                     // a connection sending far more than any game does gets cut off
      const now = Date.now(); if (now - t0 >= 10000) { t0 = now; bytes = 0; chunks = 0; }
      bytes += d.length; chunks++;
      if (bytes > LIM.bytes10 || chunks > LIM.chunks10) { blocked.floods++; note(ip, 'data flood, disconnected'); try { socket.destroy(); } catch (_) {} }
    });
    socket.once('close', () => { if (done) return; done = true; const n = (open.get(ip) || 1) - 1; if (n > 0) open.set(ip, n); else open.delete(ip); openAll--; });
    return true;
  }
  // an ordinary web request: allowed?
  function http(req, res) {
    const ip = ipOf(req);
    if (bump('http|' + ip, 60000) > LIM.httpPerIp || bump('http|*', 1000) > LIM.httpGlobal) {
      blocked.http++; note(ip, 'too many web requests');
      try { res.writeHead(429, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'retry-after': '30' }); res.end('{"error":"Too many requests. Wait a moment."}'); } catch (_) {}
      return false;
    }
    return true;
  }
  // sign-in checks: a cap for everyone together (each check costs CPU). Over the cap, a check waits its turn (so after a
  // restart everyone still gets back in); only when thousands are already waiting is it refused.
  let waiting = 0;
  async function auth() {
    if (bump('auth|*', 1000) <= LIM.authPerSec) return true;
    if (waiting >= 3000) { blocked.auth++; return false; }
    waiting++;
    try {
      for (let i = 0; i < 40; i++) { await new Promise(r => setTimeout(r, 200 + Math.random() * 300)); if (bump('auth|*', 1000) <= LIM.authPerSec) return true; }
      blocked.auth++; return false;
    } finally { waiting--; }
  }
  // slow-drip attacks (open a request and send it a byte at a time) get timed out
  const serverOptions = { headersTimeout: 10000, requestTimeout: 30000, connectionsCheckingInterval: 2000 };   // for http.createServer
  function harden(server) {
    server.headersTimeout = 10000; server.requestTimeout = 30000; server.keepAliveTimeout = 6000; server.maxHeadersCount = 80;
    server.maxConnections = LIM.sockets + 500;
    // a connection that goes quiet for 15 s before it becomes a game connection is closed (game connections are exempt)
    server.on('connection', socket => { socket.setTimeout(15000, () => { if (!socket._bpUp) socket.destroy(); }); });
    server.on('clientError', (e, socket) => { try { socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'); } catch (_) {} try { socket.destroy(); } catch (_) {} });
  }
  const stats = () => ({ open: openAll, addresses: open.size, blocked: Object.assign({}, blocked) });
  return { ipOf, upgrade, http, auth, harden, serverOptions, stats, LIM };
};
