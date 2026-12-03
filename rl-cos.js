// RockLeague wraps and goal explosions: the list, and what unlocks each one. The same file runs on the game server
// (which decides what you're allowed to show) and in the browser (which draws them and shows the garage).
// Unlocks come from your RockLeague stats and best rank, which only the server writes. The owner has everything.
(function (root) {
  'use strict';
  const RARITY = {
    common: { name: 'Common', color: '#b0c3d9' }, uncommon: { name: 'Uncommon', color: '#5e98d9' }, rare: { name: 'Rare', color: '#4b69ff' },
    veryrare: { name: 'Very Rare', color: '#8847ff' }, exotic: { name: 'Exotic', color: '#eb4b4b' }, legendary: { name: 'Legendary', color: '#ffc928' },
    diamond: { name: 'Diamond rank', color: '#6ab6ff' },
  };
  const STAT_TEXT = { played: ['Play', 'match', 'matches'], wins: ['Win', 'match', 'matches'], goals: ['Score', 'goal', 'goals'], saves: ['Make', 'save', 'saves'], mvps: ['Be MVP', 'time', 'times'], demos: ['Get', 'demolition', 'demolitions'] };
  // [id, name, rarity, stat, how many]
  const WRAP_ROWS = [
    ['stock', 'Factory', 'common', null, 0],
    ['tiger', 'Tiger', 'common', 'played', 3],
    ['carbon', 'Carbon Fibre', 'common', 'goals', 3],
    ['checker', 'Chequered', 'common', 'wins', 2],
    ['camo', 'Woodland Camo', 'uncommon', 'played', 10],
    ['racing', 'Racing Stripes', 'uncommon', 'goals', 10],
    ['hazard', 'Hazard', 'uncommon', 'demos', 5],
    ['hex', 'Hex Armour', 'rare', 'saves', 10],
    ['flames', 'Hot Rod Flames', 'rare', 'goals', 20],
    ['digital', 'Digital Camo', 'rare', 'wins', 8],
    ['marble', 'Marble', 'rare', 'played', 25],
    ['circuit', 'Circuit', 'veryrare', 'wins', 15],
    ['frost', 'Frostbite', 'veryrare', 'saves', 30],
    ['lava', 'Lava Flow', 'exotic', 'goals', 50],
    ['galaxy', 'Galaxy', 'exotic', 'mvps', 10],
    ['holo', 'Hologram', 'legendary', 'wins', 30],
    ['gold', 'Gold Rush', 'legendary', 'goals', 100],
  ];
  const FX_ROWS = [
    ['classic', 'Classic', 'common', null, 0],
    ['confetti', 'Confetti', 'common', 'goals', 3],
    ['rings', 'Sonic Boom', 'common', 'wins', 3],
    ['pixel', '8-Bit', 'uncommon', 'played', 12],
    ['fireworks', 'Fireworks', 'uncommon', 'goals', 15],
    ['frost', 'Ice Shatter', 'rare', 'saves', 15],
    ['lightning', 'Thunderstruck', 'rare', 'goals', 30],
    ['volcano', 'Volcano', 'veryrare', 'wins', 12],
    ['blackhole', 'Black Hole', 'exotic', 'mvps', 8],
    ['supernova', 'Supernova', 'legendary', 'goals', 75],
    ['singularity', 'Singularity', 'diamond', 'peak', 1400],     // reach Diamond (1400 Elo) in 1v1 or 2v2; 'peak' is your best rating ever
  ];
  const mk = r => ({ id: r[0], name: r[1], rarity: r[2], stat: r[3], n: r[4] });
  const WRAPS = WRAP_ROWS.map(mk), FX = FX_ROWS.map(mk);
  const byId = (list, id) => list.find(x => x.id === id) || null;
  const need = it => { if (!it.stat) return 'Everyone has this'; if (it.stat === 'peak') return 'Reach Diamond rank'; const t = STAT_TEXT[it.stat]; return t[0] + ' ' + it.n + ' ' + (it.n === 1 ? t[1] : t[2]); };
  const unlocked = (it, stats, owner) => !!it && (owner || !it.stat || (Number((stats || {})[it.stat]) || 0) >= it.n);
  // what someone is allowed to show: anything they haven't unlocked falls back to the plain one
  const wrapFor = (id, stats, owner) => { const it = byId(WRAPS, id); return it && unlocked(it, stats, owner) ? it.id : 'stock'; };
  const fxFor = (id, stats, owner) => { const it = byId(FX, id); return it && unlocked(it, stats, owner) ? it.id : 'classic'; };
  // competitive ranks from Elo (1000 to start)
  const TIERS = [[0, 'Bronze', '#c98a54'], [800, 'Silver', '#c7d1db'], [1000, 'Gold', '#ffcf3f'], [1200, 'Platinum', '#5fe0d0'], [1400, 'Diamond', '#6ab6ff'], [1600, 'Champion', '#c77dff'], [1800, 'Grand Champion', '#ff4f6d']];
  const tier = r => { let t = TIERS[0]; for (const x of TIERS) if (r >= x[0]) t = x; return { name: t[1], color: t[2] }; };
  const api = { RARITY, WRAPS, FX, TIERS, tier, wrap: id => byId(WRAPS, id), fx: id => byId(FX, id), need, unlocked, wrapFor, fxFor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.RLCos = api;
})(typeof window !== 'undefined' ? window : this);
