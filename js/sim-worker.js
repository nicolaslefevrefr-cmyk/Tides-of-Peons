// AI lab: plays whole games without a screen, as fast as possible (one game at a time per worker).
// Message in : { id, game: { seed, size, forest, dirt, mines, maxTime, dt, a: aiSpec, b: aiSpec, swap } }
// Message out: { id, result: { winner: 'a' | 'b' | null, time, a: sideReport, b: sideReport } } or { id, error }
importScripts('rules.js', 'teams.js', 'tiledata.js', 'worldgen.js', 'unitframes.js', 'units.js', 'buildings.js', 'ai/base.js', 'ai/scripted.js', 'ai/commander.js', 'ai/registry.js', 'world.js');

// material value of a side: units and buildings still standing (gold + lumber cost)
function material(world, pl) {
  let v = 0;
  for (const u of world.units) if (u.owner === pl && u.alive) v += (u.def.cost.gold + u.def.cost.wood) * (u.hp / u.maxHp);
  for (const b of world.buildings) if (b.owner === pl && b.alive && b.def.cost) v += (b.def.cost.gold + b.def.cost.wood) * (b.built ? b.hp / b.maxHp : b.progress) * 0.6;
  return Math.round(v);
}
function report(world, pl) {
  const s = pl.stats || {};
  const count = t => world.units.filter(u => u.owner === pl && u.type === t).length;
  return {
    defeated: !!pl.defeated, material: material(world, pl),
    units: { peon: count('peon'), footman: count('footman'), archer: count('archer'), knight: count('knight') },
    buildings: world.buildings.filter(b => b.owner === pl && b.alive).length,
    halls: world.buildings.filter(b => b.owner === pl && b.alive && b.def.hall).length,
    trained: s.unitsTrained || 0, soldiers: s.soldiersTrained || 0, peons: s.peonsTrained || 0, lost: s.unitsLost || 0, kills: s.kills || 0, razed: s.razed || 0,
    gold: s.gold || 0, wood: s.wood || 0, researched: Object.keys(pl.researched || {}).length,
  };
}

function play(g) {
  const { world } = World.create({ size: g.size, forest: g.forest, dirt: g.dirt, mines: g.mines, peons: 1, enemy: true, seed: g.seed, headless: true, names: ['A', 'B'] });
  if (world.players.length < 2) throw new Error('map without room for two sides');
  // swap: strategy A plays the second base (both corners are tried over the games)
  const [pa, pb] = g.swap ? [world.players[1], world.players[0]] : [world.players[0], world.players[1]];
  pa.ai = makeAI(world, pa, g.a); pb.ai = makeAI(world, pb, g.b);
  const dt = g.dt || 0.05;
  let acc = 0;
  while (world.time < g.maxTime) {
    world.step(dt);
    if ((acc += dt) >= 1) { acc = 0; world.updateDefeats(); if (pa.defeated || pb.defeated) break; }
  }
  const winner = pa.defeated && !pb.defeated ? 'b' : pb.defeated && !pa.defeated ? 'a' : null;
  return { winner, time: Math.round(world.time), a: report(world, pa), b: report(world, pb) };
}

self.onmessage = e => {
  const { id, game } = e.data;
  const t0 = Date.now();
  try { const result = play(game); result.ms = Date.now() - t0; self.postMessage({ id, result }); }
  catch (err) { self.postMessage({ id, error: String(err && err.message || err) }); }
};
