/* The owner panel. This file lives on the game server and is only ever sent to a signed-in owner (the server checks the
   Google-verified sign-in first), so it isn't on the website at all. Every button here calls the server again, and the
   server checks the sign-in again each time, so even a copy of this code can't do anything for anybody else.
   ctx: { server: 'https://…', token: () => Promise<string> } */
(function (ctx) {
  'use strict';
  if (document.getElementById('ownerPanel')) return;
  const GAMES = { 'baseplate-fps': ['Baseplate FPS', 'baseplate-fps/'], rockleague: ['RockLeague', 'rockleague/'], othercolourbike: ['othercolourbike', 'othercolourbike/'], swellsurf: ['SwellSurf', 'swellsurf/'], highwaybike: ['Highway Bike', 'highwaybike/'] };
  const USER_RE = /^[A-Za-z0-9]{3,20}$/;
  const css = document.createElement('style');
  css.textContent = `
#ownerBtn{position:fixed;right:18px;bottom:18px;z-index:60;padding:11px 16px;border-radius:999px;border:1px solid rgba(255,255,255,.25);background:#14171c;color:#fff;font:700 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 8px 24px rgba(0,0,0,.4)}
#ownerPanel{position:fixed;right:18px;bottom:70px;z-index:60;width:min(460px,calc(100vw - 36px));max-height:min(72vh,640px);display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:10px;border:1px solid rgba(255,255,255,.16);background:#101318;color:#eef2f4;font:14px/1.4 system-ui,sans-serif;box-shadow:0 18px 50px rgba(0,0,0,.55)}
#ownerPanel h2{margin:0;font:800 18px system-ui,sans-serif;letter-spacing:.02em}
#ownerPanel .op-row{display:flex;gap:6px}
#ownerPanel input{flex:1;min-width:0;padding:9px 10px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:#0a0c10;color:#fff;font:600 14px ui-monospace,monospace;text-transform:none}
#ownerPanel button{padding:8px 12px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:#1d222a;color:#fff;font:700 13px system-ui,sans-serif;cursor:pointer}
#ownerPanel button.ban{background:#5a1a17;border-color:#a33}
#ownerPanel button.armed{background:#c0392b}
#ownerPanel .op-status{min-height:18px;font-size:13px;color:#aab3bb}
#ownerPanel .op-status.bad{color:#f0675d}#ownerPanel .op-status.good{color:#8fd16f}
#ownerPanel .op-list{overflow:auto;display:grid;gap:6px}
#ownerPanel .op-p{display:grid;grid-template-columns:minmax(0,1fr) auto auto;gap:6px;align-items:center;padding:8px 10px;border:1px solid rgba(255,255,255,.1);border-radius:6px}
#ownerPanel .op-p small{display:block;color:#93a0aa;font-size:12px}
#ownerPanel .op-head{display:flex;justify-content:space-between;align-items:center}
#ownerPanel>*{min-width:0}
#ownerPanel .op-row>*{min-width:0}#ownerPanel .op-row>button,#ownerPanel .op-row>label{flex:none}
#ownerPanel .op-send{display:grid;grid-template-columns:minmax(0,1fr);min-width:0;gap:6px;padding:10px;border:1px solid rgba(255,255,255,.1);border-radius:8px;background:rgba(255,255,255,.025)}
#ownerPanel select{flex:1;min-width:0;width:100%;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:8px 9px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:#0a0c10;color:#fff;font:600 14px system-ui,sans-serif}
#ownerPanel .op-file{display:inline-flex;align-items:center;padding:8px 12px;border-radius:6px;border:1px dashed rgba(255,255,255,.3);color:#dfe5ea;font:700 13px system-ui,sans-serif;cursor:pointer;white-space:nowrap}
#ownerPanel .op-prev{width:64px;height:40px;object-fit:cover;border-radius:5px;border:1px solid rgba(255,255,255,.2);background:#000}
#ownerPanel .op-pic{align-items:center}#ownerPanel .op-pic small{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#93a0aa;font-size:12px}
#ownerPanel .op-dot,#acBox .op-dot{display:inline-flex;align-items:center;gap:5px;margin-left:7px;padding:1px 7px 1px 5px;border:1px solid rgba(255,80,70,.6);border-radius:999px;background:rgba(255,60,50,.12);color:#ff8a80;font:700 11px system-ui,sans-serif;cursor:pointer;vertical-align:1px}
#ownerPanel .op-dot i,#acBox .op-dot i{width:8px;height:8px;border-radius:50%;background:#ff3b30;box-shadow:0 0 6px #ff3b30}
#ownerPanel .op-alts,#acBox .op-alts{grid-column:1/-1;margin:2px 0 0;padding:7px 9px;border-radius:6px;background:rgba(255,60,50,.08);border:1px solid rgba(255,80,70,.25);font-size:12px;color:#e7c9c6}
#ownerPanel .op-alts b,#acBox .op-alts b{color:#fff}
#ownerPanel .op-alts ul,#acBox .op-alts ul{margin:4px 0 0;padding-left:16px}
#ownerPanel .op-dot.lk{border-color:rgba(255,170,60,.6);background:rgba(255,150,40,.12);color:#ffc46b}
#ownerPanel .op-dot.lk i{background:#ff9f1a;box-shadow:0 0 6px #ff9f1a}
#ownerPanel .op-alts.lk{background:rgba(255,150,40,.08);border-color:rgba(255,170,60,.28);color:#ecdcc4}`;
  document.head.appendChild(css);
  const btn = document.createElement('button'); btn.id = 'ownerBtn'; btn.type = 'button'; btn.textContent = 'Owner panel';
  const box = document.createElement('div'); box.id = 'ownerPanel'; box.hidden = true;
  box.innerHTML = `<div class="op-head"><h2>Owner panel</h2><button type="button" data-x>Close</button></div>
<div class="op-row"><input id="opName" maxlength="20" placeholder="Username" autocomplete="off" spellcheck="false"><button type="button" class="ban" id="opBan">Ban</button><button type="button" id="opUnban">Unban</button></div>
<div class="op-status" id="opStatus" role="status"></div>
<div class="op-send">
  <div class="op-head"><strong>Message or jumpscare</strong><small style="color:#7d8891;font-size:12px">shows on their screen, any game</small></div>
  <div class="op-row"><select id="opTo" aria-label="Send to"><option value="*">Everyone online</option></select></div>
  <div class="op-row"><input id="opMsg" maxlength="240" placeholder="Message (on screen for 3-4 s)" autocomplete="off"><button type="button" id="opSendMsg">Send</button></div>
  <div class="op-row op-pic"><label class="op-file">Pick picture<input type="file" id="opPic" accept="image/png,image/jpeg,image/webp,image/gif" hidden></label><img class="op-prev" id="opPrev" alt="" hidden><small id="opPicInfo">full screen for 3 s</small><button type="button" class="ban" id="opSendPic" disabled>Jumpscare</button></div>
</div>
<div class="op-head"><strong>Playing right now <span id="opN"></span></strong><button type="button" id="opRefresh">Refresh</button></div>
<div class="op-list" id="opList"></div>
<p style="margin:0;font-size:12px;color:#7d8891">Watch opens their game in a new tab. Nobody can see you watching: you aren't in their match, lists or player counts. Bans kick them out of every game at once.</p>`;
  document.body.append(btn, box);
  const $ = id => document.getElementById(id);
  const status = (t, k) => { const el = $('opStatus'); el.textContent = t || ''; el.className = 'op-status' + (k ? ' ' + k : ''); };
  async function call(path, body) {
    const token = await ctx.token();
    const r = await fetch(ctx.server + path, { method: body ? 'POST' : 'GET', headers: Object.assign({ authorization: 'Bearer ' + token }, body ? { 'content-type': 'application/json' } : {}), body: body ? JSON.stringify(body) : undefined, cache: 'no-store' });
    let data = {}; try { data = await r.json(); } catch (_) {}
    if (!r.ok) throw new Error(data.error || 'The server said no.');
    return data;
  }
  function arm(b, label, fn) {                                   // tap once to arm, again within 3 s to do it
    if (b.dataset.armed) { delete b.dataset.armed; b.classList.remove('armed'); b.textContent = label; fn(); return; }
    b.dataset.armed = '1'; b.classList.add('armed'); b.textContent = 'Sure?';
    setTimeout(() => { if (b.dataset.armed) { delete b.dataset.armed; b.classList.remove('armed'); b.textContent = label; } }, 3000);
  }
  async function act(kind, name) {
    name = String(name || '').trim();
    if (!USER_RE.test(name)) { status('Type a username (3 to 20 letters and numbers).', 'bad'); return; }
    status((kind === 'ban' ? 'Banning ' : 'Unbanning ') + name + '…');
    try { const r = await call('/admin/' + kind, { name }); status(r.msg, 'good'); refresh(); } catch (e) { status(e.message, 'bad'); }
  }
  function watch(pl) {
    const g = GAMES[pl.game]; if (!g) { status("Can't watch that game.", 'bad'); return; }
    window.open(new URL(g[1] + '?watch=' + encodeURIComponent(pl.name), location.href).href, '_blank', 'noopener');
  }
  /* the banned-before dot: the server works out which banned accounts have been on the same browser as this one */
  const altOpen = new Set();
  const day = t => t ? new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }) : 'before this was tracked';
  function altDot(key, name, alts, after) {
    if (!alts || !alts.length) return null;
    const dot = document.createElement('span'); dot.className = 'op-dot'; dot.title = 'Banned before (only you can see this)';
    dot.innerHTML = '<i></i>' + alts.length + (alts.length === 1 ? ' banned account' : ' banned accounts') + ' ' + (altOpen.has(key) ? '▴' : '▾');
    const box = document.createElement('div'); box.className = 'op-alts'; box.hidden = !altOpen.has(key);
    const head = document.createElement('div'); head.innerHTML = '<b></b> has been on the same device as accounts you banned:'; head.querySelector('b').textContent = name;
    const ul = document.createElement('ul');
    for (const a of alts) { const li = document.createElement('li'); li.textContent = a.name + ' · banned ' + day(a.at) + (a.unbanned ? ' (unbanned since)' : ''); ul.append(li); }
    box.append(head, ul);
    dot.onclick = e => { e.stopPropagation(); if (altOpen.has(key)) altOpen.delete(key); else altOpen.add(key); box.hidden = !altOpen.has(key); dot.innerHTML = dot.innerHTML.replace(/[▴▾]$/, altOpen.has(key) ? '▴' : '▾'); };
    after(box);
    return dot;
  }
  // the orange dot: this account shares a browser with one that was locked out of RockLeague for leaving games
  const clock = t => new Date(t).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  function lockDot(key, name, locks, after) {
    if (!locks || !locks.length) return null;
    const dot = document.createElement('span'); dot.className = 'op-dot lk'; dot.title = 'Locked out of RockLeague on the same device (only you can see this)';
    dot.innerHTML = '<i></i>' + (locks.length === 1 ? 'RockLeague timeout' : locks.length + ' RockLeague timeouts') + ' ' + (altOpen.has(key) ? '▴' : '▾');
    const box = document.createElement('div'); box.className = 'op-alts lk'; box.hidden = !altOpen.has(key);
    const head = document.createElement('div'); head.innerHTML = '<b></b> has been on the same device as accounts locked out of RockLeague for leaving games:'; head.querySelector('b').textContent = name;
    const ul = document.createElement('ul'), now = Date.now();
    for (const a of locks) { const li = document.createElement('li'); const left = Math.ceil((a.until - now) / 60000); li.textContent = a.name + ' · locked at ' + clock(a.at) + (left > 0 ? ' · ' + left + ' min left' : ' · ended ' + clock(a.until)); ul.append(li); }
    box.append(head, ul);
    dot.onclick = e => { e.stopPropagation(); if (altOpen.has(key)) altOpen.delete(key); else altOpen.add(key); box.hidden = !altOpen.has(key); dot.innerHTML = dot.innerHTML.replace(/[▴▾]$/, altOpen.has(key) ? '▴' : '▾'); };
    after(box);
    return dot;
  }
  async function refresh() {
    const list = $('opList');
    try {
      const { players } = await call('/admin/players');
      $('opN').textContent = '(' + players.length + ')';
      if (!players.length) { list.innerHTML = '<p style="margin:0;color:#93a0aa">Nobody is playing right now.</p>'; return; }
      list.replaceChildren(...players.map(pl => {
        const row = document.createElement('div'); row.className = 'op-p';
        const who = document.createElement('div'); const n = document.createElement('strong'); n.textContent = pl.name;
        const d = document.createElement('small'); d.textContent = (pl.room || (GAMES[pl.game] || [''])[0]) + (pl.kills ? ' · ' + pl.kills + ' kills' : '');
        let altBox = null, lockBox = null; const dot = altDot('p:' + pl.name, pl.name, pl.alts, b => { altBox = b; }), ldot = lockDot('l:' + pl.name, pl.name, pl.rlLocks, b => { lockBox = b; });
        who.append(n); if (dot) who.append(dot); if (ldot) who.append(ldot); who.append(d); row.append(who);
        const w = document.createElement('button'); w.type = 'button'; w.textContent = 'Watch'; w.onclick = () => watch(pl); row.append(w);
        if (!pl.owner) { const b = document.createElement('button'); b.type = 'button'; b.className = 'ban'; b.textContent = 'Ban'; b.onclick = () => arm(b, 'Ban', () => act('ban', pl.name)); row.append(b); } else row.append(document.createElement('span'));
        if (altBox) row.append(altBox);
        if (lockBox) row.append(lockBox);
        return row;
      }));
    } catch (e) { list.innerHTML = ''; status(e.message, 'bad'); }
  }
  let timer = 0;
  btn.onclick = () => { box.hidden = !box.hidden; clearInterval(timer); if (!box.hidden) { refresh(); refreshOnline(); timer = setInterval(() => { refresh(); refreshOnline(); }, 6000); } };
  box.querySelector('[data-x]').onclick = () => { box.hidden = true; clearInterval(timer); };
  $('opBan').onclick = e => arm(e.currentTarget, 'Ban', () => act('ban', $('opName').value));
  $('opUnban').onclick = () => act('unban', $('opName').value);
  $('opRefresh').onclick = () => refresh();

  /* ---------- messages and jumpscares: straight onto someone's screen, whatever they're doing ---------- */
  async function refreshOnline() {
    let list; try { list = (await call('/admin/online')).online || []; } catch (_) { return; }
    const sel = $('opTo'), keep = sel.value, others = list.filter(o => !o.owner);
    const short = w => { const g = String(w || '').split(', ').filter(Boolean); return g.length > 2 ? g.slice(0, 2).join(', ') + ' +' + (g.length - 2) + ' more' : g.join(', '); };
    const opts = [['*', 'Everyone online (' + others.length + ')']].concat(others.map(o => [o.name, o.name + ' · ' + short(o.where), o.where]));
    if (keep !== '*' && !others.some(o => o.name === keep)) opts.push([keep, keep + ' · not online']);
    sel.replaceChildren(...opts.map(([v, t, full]) => { const o = document.createElement('option'); o.value = v; o.textContent = t; if (full) o.title = full; return o; }));
    sel.value = keep || '*';
  }
  const readUrl = f => new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.onerror = () => rej(new Error("Couldn't read that picture.")); r.readAsDataURL(f); });
  async function prepPic(f) {                                      // photos get shrunk so they arrive instantly; gifs stay animated
    if (!/^image\/(png|jpeg|webp|gif)$/.test(f.type)) throw new Error('Pick a png, jpg, webp or gif.');
    if (f.type === 'image/gif') { if (f.size > 1150 * 1024) throw new Error('That gif is too big (1.1 MB max).'); return readUrl(f); }
    const url = await readUrl(f);
    const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error("Couldn't open that picture.")); i.src = url; });
    for (const [max, q] of [[1600, 0.85], [1280, 0.8], [1024, 0.72], [800, 0.65]]) {
      const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas'); c.width = Math.max(1, Math.round(img.naturalWidth * k)); c.height = Math.max(1, Math.round(img.naturalHeight * k));
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      const out = c.toDataURL('image/jpeg', q);
      if (out.length * 0.75 < 1100 * 1024) return out;
    }
    throw new Error('That picture is too big.');
  }
  let pic = null;
  $('opPic').onchange = async () => {
    const f = $('opPic').files && $('opPic').files[0]; if (!f) return;
    $('opSendPic').disabled = true; $('opPicInfo').textContent = 'Getting it ready…';
    try {
      pic = await prepPic(f);
      $('opPrev').src = pic; $('opPrev').hidden = false; $('opSendPic').disabled = false;
      $('opPicInfo').textContent = Math.round(pic.length * 0.75 / 1024) + ' KB · full screen for 3 s';
    } catch (e) { pic = null; $('opPrev').hidden = true; $('opPicInfo').textContent = 'full screen for 3 s'; status(e.message, 'bad'); }
    $('opPic').value = '';
  };
  async function push(kind, b, label) {
    const to = $('opTo').value || '*';
    const body = kind === 'msg' ? { to, kind, text: $('opMsg').value } : { to, kind, img: pic };
    if (kind === 'msg' && !String(body.text).trim()) { status('Type a message first.', 'bad'); return; }
    const go = async () => {
      b.disabled = true; status('Sending…');
      try { const r = await call('/admin/notify', body); status(r.msg, r.n ? 'good' : ''); if (kind === 'msg' && r.n) $('opMsg').value = ''; }
      catch (e) { status(e.message, 'bad'); }
      b.disabled = kind === 'img' && !pic;
    };
    if (to === '*') arm(b, label, go); else go();                 // to everyone: tap twice
  }
  $('opSendMsg').onclick = () => push('msg', $('opSendMsg'), 'Send');
  $('opMsg').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); push('msg', $('opSendMsg'), 'Send'); } });
  $('opSendPic').onclick = () => push('img', $('opSendPic'), 'Jumpscare');
  $('opName').addEventListener('input', e => { e.target.value = e.target.value.replace(/[^A-Za-z0-9]/g, '').slice(0, 20); });

  /* ---------- the anti-cheat box: flags from Baseplate FPS, kept until you approve (ban) or reject them ---------- */
  const acCss = document.createElement('style');
  acCss.textContent = `
#acBox{position:fixed;left:50%;top:10px;transform:translateX(-50%);z-index:61;width:min(560px,calc(100vw - 24px));max-height:46vh;overflow:auto;border-radius:10px;border:1px solid rgba(255,90,80,.55);background:rgba(16,19,24,.96);color:#eef2f4;font:14px/1.4 system-ui,sans-serif;box-shadow:0 14px 40px rgba(0,0,0,.5)}
#acBox[hidden]{display:none}
#acBox .ac-h{position:sticky;top:0;display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 12px;background:#1a1e25;border-bottom:1px solid rgba(255,255,255,.08);font-weight:800}
#acBox .ac-h small{font-weight:500;color:#93a0aa}
#acBox .ac-f{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.07);display:grid;gap:6px}
#acBox .ac-t{display:flex;justify-content:space-between;gap:8px;align-items:baseline}
#acBox .ac-t b{color:#ff7a6e}
#acBox .ac-t span{color:#93a0aa;font-size:12px;white-space:nowrap}
#acBox .ac-d{color:#c9d1d7;font-size:13px}
#acBox .ac-b{display:flex;gap:6px;flex-wrap:wrap}
#acBox button,#acReplay button{padding:7px 11px;border-radius:6px;border:1px solid rgba(255,255,255,.18);background:#1d222a;color:#fff;font:700 13px system-ui,sans-serif;cursor:pointer}
#acBox button.ap{background:#5a1a17;border-color:#c0392b}#acBox button.armed{background:#c0392b}
#acBox button.rj{background:#17331f;border-color:#2f7d46}
#acBox .ac-min{background:none;border:0;color:#93a0aa;padding:2px 6px}
#acReplay{position:fixed;inset:0;z-index:62;display:grid;place-items:center;background:rgba(4,6,8,.72);padding:14px}
#acReplay .rp{width:min(980px,100%);max-height:100%;overflow:auto;display:grid;gap:10px;padding:14px;border-radius:10px;background:#101318;color:#eef2f4;font:14px/1.45 system-ui,sans-serif;border:1px solid rgba(255,255,255,.12)}
#acReplay canvas{width:100%;border-radius:8px;background:#22301f;display:block}
#acReplay .rp-c{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
#acReplay input[type=range]{flex:1;min-width:160px}
#acReplay .rp-leg{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:#aab4bc}
#acReplay .rp-leg i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:5px;vertical-align:-1px}`;
  document.head.appendChild(acCss);
  const acBox = document.createElement('div'); acBox.id = 'acBox'; acBox.hidden = true; document.body.appendChild(acBox);
  let acMin = false, acSeen = '';
  const when = t => { const d = new Date(t); return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) + ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' }); };
  const esc = x => String(x).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  async function acRefresh() {
    let list; try { list = (await call('/admin/flags')).flags || []; } catch (_) { return; }
    const sig = JSON.stringify(list.map(f => [f.id, f.count, acMin, (f.alts || []).map(a => a.name + a.unbanned)]));
    if (sig === acSeen) return; acSeen = sig;
    acBox.hidden = !list.length;
    if (!list.length) { acBox.innerHTML = ''; return; }
    acBox.innerHTML = `<div class="ac-h"><span>⚠ Anti-cheat · ${list.length} to check <small>(only you can see this)</small></span><button class="ac-min" data-min>${acMin ? 'Show' : 'Hide'}</button></div>` + (acMin ? '' : list.map(f => `
<div class="ac-f" data-id="${esc(f.id)}">
  <div class="ac-t"><div><b>${esc(f.name)}</b>${f.alts && f.alts.length ? `<span class="op-dot" data-alts title="Banned before (only you can see this)"><i></i>${f.alts.length} banned ${f.alts.length === 1 ? 'account' : 'accounts'} ${altOpen.has('f:' + f.uid) ? '▴' : '▾'}</span>` : ''} · ${esc(f.title)}${f.count > 1 ? ` <span>×${f.count}</span>` : ''}</div><span>${esc(when(f.at))}${f.count > 1 ? ' · last ' + esc(when(f.lastAt)) : ''}</span></div>
  ${f.alts && f.alts.length ? `<div class="op-alts" data-altbox="${esc(f.uid)}"${altOpen.has('f:' + f.uid) ? '' : ' hidden'}><b>${esc(f.name)}</b> has been on the same device as accounts you banned:<ul>${f.alts.map(a => `<li>${esc(a.name)} · banned ${esc(day(a.at))}${a.unbanned ? ' (unbanned since)' : ''}</li>`).join('')}</ul></div>` : ''}
  <div class="ac-d">${esc(f.desc)}${f.room ? ` <span style="color:#7d8891">(${esc(f.room)}${f.map ? ', ' + esc(f.map) : ''})</span>` : ''}</div>
  <div class="ac-b">${f.hasReplay ? '<button data-act="replay">▶ Replay last 10 s</button>' : ''}<button class="ap" data-act="approve">Approve (ban)</button><button class="rj" data-act="reject">Reject</button></div>
</div>`).join(''));
  }
  acBox.addEventListener('click', async e => {
    if (e.target.closest('[data-min]')) { acMin = !acMin; acSeen = ''; acRefresh(); return; }
    const dot = e.target.closest('[data-alts]');
    if (dot) {                                                     // show / hide the banned accounts under this flag
      const card = dot.closest('.ac-f'), box = card && card.querySelector('[data-altbox]'); if (!box) return;
      const key = 'f:' + box.dataset.altbox; if (altOpen.has(key)) altOpen.delete(key); else altOpen.add(key);
      box.hidden = !altOpen.has(key); dot.innerHTML = dot.innerHTML.replace(/[▴▾]$/, altOpen.has(key) ? '▴' : '▾'); return;
    }
    const b = e.target.closest('[data-act]'); if (!b) return;
    const id = b.closest('[data-id]').dataset.id, act = b.dataset.act;
    if (act === 'replay') { openReplay(id); return; }
    const go = async () => { b.disabled = true; try { const r = await call('/admin/flag', { id, action: act }); status(r.msg || 'Done.', 'good'); } catch (err) { status(err.message, 'bad'); } acSeen = ''; acRefresh(); };
    if (act === 'approve') arm(b, 'Approve (ban)', go); else go();
  });
  acRefresh(); setInterval(acRefresh, 8000);

  /* ---------- the replay: a top-down view of the last 10 seconds ---------- */
  let mapsP = null;
  const loadMaps = () => mapsP || (mapsP = new Promise(res => { if (window.BPMaps) return res(); const sc = document.createElement('script'); sc.src = new URL('baseplate-fps/maps.js', location.href).href; sc.onload = res; sc.onerror = res; document.head.appendChild(sc); }));
  async function openReplay(id) {
    let f; try { f = (await call('/admin/flag?id=' + encodeURIComponent(id))).flag; } catch (err) { status(err.message, 'bad'); return; }
    const R = f.replay; if (!R || !R.frames || !R.frames.length) { status('No replay was saved for this one.', 'bad'); return; }
    await loadMaps();
    const map = window.BPMaps && BPMaps.MAPS[f.map];
    const wrap = document.createElement('div'); wrap.id = 'acReplay';
    wrap.innerHTML = `<div class="rp">
  <div style="display:flex;justify-content:space-between;gap:10px;align-items:start"><div><b style="font-size:18px">${esc(f.name)}</b> · <b style="color:#ff7a6e">${esc(f.title)}</b><div style="color:#93a0aa;font-size:13px">${esc(when(f.at))} · ${esc(f.room || '')} · the 10 seconds before it was flagged</div></div><button data-x>Close</button></div>
  <div style="color:#c9d1d7">${esc(f.desc)}</div>
  <canvas width="960" height="560"></canvas>
  <canvas width="960" height="120" data-g></canvas>
  <div class="rp-c"><button data-play>Pause</button><input type="range" min="0" max="10000" value="0" step="10"><span data-tm style="min-width:64px;text-align:right">0.0 s</span><button data-sp>1×</button></div>
  <div class="rp-leg"><span><i style="background:#ff5a4e"></i>${esc(f.name)} (the long line is where they're looking)</span><span><i style="background:#9fd2ff"></i>other players</span><span><i style="background:#ffd34d"></i>their shots (green = hit counted, orange = refused by the server)</span><span>The graph: how far their aim was from the nearest player (0° = right on them). Red ticks = the moments that caused the flag.</span></div>
</div>`;
    document.body.appendChild(wrap);
    const cv = wrap.querySelector('canvas'), g = cv.getContext('2d'), gv = wrap.querySelector('[data-g]'), gg = gv.getContext('2d');
    const range = wrap.querySelector('input'), tmEl = wrap.querySelector('[data-tm]'), playB = wrap.querySelector('[data-play]'), spB = wrap.querySelector('[data-sp]');
    const dur = Math.max(1000, R.frames[R.frames.length - 1][0]); range.max = String(dur);
    let t = 0, playing = true, speed = 1, last = performance.now(), raf = 0;
    const close = () => { cancelAnimationFrame(raf); wrap.remove(); };
    wrap.querySelector('[data-x]').onclick = close; wrap.addEventListener('click', e => { if (e.target === wrap) close(); });
    playB.onclick = () => { playing = !playing; if (playing && t >= dur) t = 0; playB.textContent = playing ? 'Pause' : 'Play'; };
    spB.onclick = () => { speed = speed === 1 ? 0.5 : speed === 0.5 ? 0.25 : 1; spB.textContent = speed + '×'; };
    range.oninput = () => { t = +range.value; };
    // where everyone was at time t (between two saved moments)
    function at(tt) {
      const F = R.frames; let i = 0; while (i < F.length - 1 && F[i + 1][0] <= tt) i++;
      const A = F[i], B = F[Math.min(F.length - 1, i + 1)], k = B[0] > A[0] ? Math.min(1, Math.max(0, (tt - A[0]) / (B[0] - A[0]))) : 0, out = [];
      for (const e of A[1]) { const o = B[1].find(x => x[0] === e[0]) || e; out.push({ id: e[0], x: e[1] + (o[1] - e[1]) * k, z: e[2] + (o[2] - e[2]) * k, y: e[3] + (o[3] - e[3]) * k, yaw: e[4], al: o[6], team: e[7] }); }
      return out;
    }
    function viewAt(tt) {
      const V = R.views; if (!V.length) return null; let i = 0; while (i < V.length - 1 && V[i + 1][0] <= tt) i++;
      const A = V[i], B = V[Math.min(V.length - 1, i + 1)], k = B[0] > A[0] ? Math.min(1, Math.max(0, (tt - A[0]) / (B[0] - A[0]))) : 0;
      let dy = B[1] - A[1]; while (dy > Math.PI) dy -= 2 * Math.PI; while (dy < -Math.PI) dy += 2 * Math.PI;
      return [A[1] + dy * k, A[2] + (B[2] - A[2]) * k];
    }
    // frame the suspect's whole path
    let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
    for (const fr of R.frames) for (const e of fr[1]) if (e[0] === R.me) { x0 = Math.min(x0, e[1]); x1 = Math.max(x1, e[1]); z0 = Math.min(z0, e[2]); z1 = Math.max(z1, e[2]); }
    if (x0 > x1) { x0 = -30; x1 = 30; z0 = -20; z1 = 20; }
    const pad = 28, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, sc = Math.min(cv.width / (x1 - x0 + pad * 2), cv.height / (z1 - z0 + pad * 2));
    const X = x => cv.width / 2 + (x - cx) * sc, Z = z => cv.height / 2 + (z - cz) * sc;
    // the aim graph: degrees from the nearest other player, over the whole replay
    const graph = R.views.map(v => {
      const ps = at(v[0]), me = ps.find(p => p.id === R.me); if (!me) return [v[0], null];
      const d = [-Math.sin(v[1]) * Math.cos(v[2]), Math.sin(v[2]), -Math.cos(v[1]) * Math.cos(v[2])]; let best = null;
      for (const p of ps) { if (p.id === R.me || !p.al || (R.mode === 'tdm' && p.team === R.team)) continue; const to = [p.x - me.x, p.y + 1.2 - (me.y + 1.65), p.z - me.z], l = Math.hypot(...to); if (l < 2) continue; const a = Math.acos(Math.max(-1, Math.min(1, (d[0] * to[0] + d[1] * to[1] + d[2] * to[2]) / l))) * 180 / Math.PI; if (best == null || a < best) best = a; }
      return [v[0], best];
    });
    function draw() {
      g.fillStyle = '#26351f'; g.fillRect(0, 0, cv.width, cv.height);
      g.strokeStyle = 'rgba(255,255,255,.05)'; g.lineWidth = 1;
      for (let gx = Math.floor((cx - cv.width / sc / 2) / 10) * 10; gx < cx + cv.width / sc / 2; gx += 10) { g.beginPath(); g.moveTo(X(gx), 0); g.lineTo(X(gx), cv.height); g.stroke(); }
      for (let gz = Math.floor((cz - cv.height / sc / 2) / 10) * 10; gz < cz + cv.height / sc / 2; gz += 10) { g.beginPath(); g.moveTo(0, Z(gz)); g.lineTo(cv.width, Z(gz)); g.stroke(); }
      if (map) for (const b of map.boxes) { const h = b.y1 - b.y0; if (b.y1 < 0.4) continue; g.fillStyle = h > 2.5 ? '#5b616a' : h > 1.2 ? '#767c84' : '#8f9399'; g.fillRect(X(b.x0), Z(b.z0), Math.max(1, (b.x1 - b.x0) * sc), Math.max(1, (b.z1 - b.z0) * sc)); }
      const ps = at(t), me = ps.find(p => p.id === R.me), v = viewAt(t);
      // their shots, fading out
      for (const s of R.shots) { const age = t - s[0]; if (age < 0 || age > 450) continue; const k = 1 - age / 450; g.strokeStyle = s[6] === 1 ? `rgba(80,230,120,${k})` : s[6] === -1 ? `rgba(255,150,40,${k})` : `rgba(255,211,77,${k * 0.8})`; g.lineWidth = 2; const L = Math.hypot(s[3], s[4]) || 1; g.beginPath(); g.moveTo(X(s[1]), Z(s[2])); g.lineTo(X(s[1] + s[3] / L * 120), Z(s[2] + s[4] / L * 120)); g.stroke(); }
      g.font = '600 12px system-ui,sans-serif'; g.textAlign = 'center';
      for (const p of ps) {
        const isMe = p.id === R.me, px = X(p.x), pz = Z(p.z);
        g.globalAlpha = p.al ? 1 : 0.35;
        if (isMe && v) { const dx = -Math.sin(v[0]), dz = -Math.cos(v[0]); g.strokeStyle = 'rgba(255,90,78,.9)'; g.lineWidth = 2; g.beginPath(); g.moveTo(px, pz); g.lineTo(X(p.x + dx * 140), Z(p.z + dz * 140)); g.stroke(); }
        else { g.strokeStyle = 'rgba(159,210,255,.7)'; g.lineWidth = 1.5; g.beginPath(); g.moveTo(px, pz); g.lineTo(px - Math.sin(p.yaw) * 14, pz - Math.cos(p.yaw) * 14); g.stroke(); }
        g.fillStyle = isMe ? '#ff5a4e' : '#9fd2ff'; g.beginPath(); g.arc(px, pz, isMe ? 7 : 5.5, 0, Math.PI * 2); g.fill();
        g.fillStyle = '#fff'; g.fillText((R.names && R.names[p.id]) || '', px, pz - 10);
        g.globalAlpha = 1;
      }
      // what happened right now
      const m = (R.marks || []).filter(x => Math.abs(x[0] - t) < 400).map(x => x[1]);
      if (m.length) { g.textAlign = 'left'; g.font = '700 15px system-ui,sans-serif'; g.fillStyle = '#ff7a6e'; g.fillText('⚠ ' + m[0], 14, 24); }
      // the aim graph
      gg.fillStyle = '#151a20'; gg.fillRect(0, 0, gv.width, gv.height);
      const GX = tt => tt / dur * gv.width, GY = a => gv.height - 14 - Math.min(45, a) / 45 * (gv.height - 24);
      gg.strokeStyle = 'rgba(255,255,255,.08)'; for (const a of [0, 15, 30, 45]) { gg.beginPath(); gg.moveTo(0, GY(a)); gg.lineTo(gv.width, GY(a)); gg.stroke(); }
      gg.fillStyle = '#7d8891'; gg.font = '11px system-ui,sans-serif'; gg.textAlign = 'left'; for (const a of [0, 15, 30, 45]) gg.fillText(a + '°', 4, GY(a) - 2);
      for (const mk of R.marks || []) { gg.fillStyle = 'rgba(255,80,70,.85)'; gg.fillRect(GX(mk[0]) - 1, 0, 2, 10); }
      for (const s of R.shots) { gg.fillStyle = s[6] === 1 ? '#50e678' : s[6] === -1 ? '#ff9628' : 'rgba(255,211,77,.6)'; gg.fillRect(GX(s[0]) - 1, gv.height - 10, 2, 10); }
      gg.strokeStyle = '#ff5a4e'; gg.lineWidth = 1.6; gg.beginPath(); let on = false;
      for (const [tt, a] of graph) { if (a == null) { on = false; continue; } if (!on) { gg.moveTo(GX(tt), GY(a)); on = true; } else gg.lineTo(GX(tt), GY(a)); }
      gg.stroke();
      gg.fillStyle = '#fff'; gg.fillRect(GX(t) - 1, 0, 2, gv.height);
    }
    function loop(now) {
      raf = requestAnimationFrame(loop);
      const dt = now - last; last = now;
      if (playing) { t += dt * speed; if (t >= dur) { t = dur; playing = false; playB.textContent = 'Play'; } range.value = String(Math.round(t)); }
      tmEl.textContent = (t / 1000).toFixed(1) + ' s';
      draw();
    }
    raf = requestAnimationFrame(loop);
  }
})(ctx);
