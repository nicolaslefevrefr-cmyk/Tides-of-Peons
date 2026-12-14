// Computer players — shared layer (js/ai/base.js).
//
// The AI code lives in js/ai/, apart from the game core: base.js (view, orders, knowledge under the fog),
// scripted.js (the scripted opponents: Easy to Hardcore and the optimizer strategies),
// commander.js (the decision-making Commander AI) and registry.js (the list of AIs and makeAI).
////
// An AI only talks to the game through two objects, so any strategy can be plugged in
// without touching the engine:
//   - PlayerView : questions about the world from one player's point of view. A view can be
//                  limited by the fog of war (it then only reports what that player has seen).
//   - Commands   : the orders a player may give, with exactly the same rules as the human UI
//                  (ownership, costs, valid placement). Every call returns true or an error string.
//                  An optional budget limits how many orders are given per decision (no "3000
//                  clicks per second" AI).
// A strategy extends AIController and implements think(view, cmd, dt), called a few times per second.
//
// StrategicAI (the opponent) is organised like the Stratagus / Wargus scripts it is inspired by
// (build orders, forces, attack waves), plus what those scripts lack: it plays under the fog of war,
// scouts, remembers what it saw, chooses its targets, focuses fire, regroups and retreats.

// ---------------------------------------------------------------------------------------------
// Knowledge under the fog of war (one per computer player)
// ---------------------------------------------------------------------------------------------
class AIKnowledge {
  constructor(world, player) {
    this.world = world; this.player = player;
    const n = world.W * world.H;
    this.explored = new Uint8Array(n); this.visible = new Uint8Array(n);
    (world.exploredMaps || (world.exploredMaps = new Map())).set(player, this.explored); // for auto Holy Vision
    this.known = new Map(); // enemy building id -> { b, type, x, y, last }
    this.lastHit = null;    // where we were last hit from { x, y, t }
    this.CELL = 8; this.cw = Math.ceil(world.W / 8); this.ch = Math.ceil(world.H / 8);
    this.seenAt = new Float32Array(this.cw * this.ch).fill(-1e9); // last time each 8x8 area was in sight
  }
  reveal(cx, cy, r) {
    const { W, H } = this.world, r2 = r * r + r;
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++)
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++)
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r2) { const i = y * W + x; this.visible[i] = 1; this.explored[i] = 1; }
  }
  // known ground, but not in sight now
  revealExplored(cx, cy, r) {
    const { W, H } = this.world;
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++)
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++)
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r * r) this.explored[y * W + x] = 1;
  }
  // the AI only knows the ground it has explored: elsewhere it assumes open ground
  walkKnown(i) { return this.explored[i] ? !!this.world.walk[i] : true; }
  update() {
    const w = this.world, me = this.player;
    this.visible.fill(0);
    for (const u of w.units) if (u.owner === me && u.alive) {
      if (!u.inside) this.reveal(u.tx + 0.5, u.ty + 0.5, u.stats.sight);
      else this.reveal(u.inside.cx / TILE, u.inside.cy / TILE, u.stats.sight + u.inside.w / 2);
    }
    for (const b of w.buildings) if (b.owner === me) this.reveal(b.cx / TILE, b.cy / TILE, (b.built ? b.def.sight || 2 : 2) + b.w / 2);
    for (const v of w.visions) if (v.owner === me) this.reveal(v.x, v.y, v.r); // Holy Vision
    for (let cy = 0; cy < this.ch; cy++) for (let cx = 0; cx < this.cw; cx++) { // an area counts as seen when its centre is
      const x = Math.min(w.W - 1, cx * 8 + 4), y = Math.min(w.H - 1, cy * 8 + 4);
      if (this.visible[y * w.W + x]) this.seenAt[cy * this.cw + cx] = w.time;
    }
    // enemy buildings: remember the ones in sight, forget the ones seen destroyed
    for (const b of w.buildings) if (b.targetable && me.hostile(b.owner) && this.seesBuilding(b))
      this.known.set(b.id, { b, type: b.type, x: b.cx, y: b.cy, last: w.time });
    for (const [id, k] of this.known) {
      if (!k.b.alive) { if (this.visible[this.tileOf(k.x, k.y)] || k.b.removed) this.known.delete(id); }
      else if (k.b.type !== k.type) k.type = k.b.type; // upgraded tower
    }
  }
  tileOf(x, y) { return Math.floor(y / TILE) * this.world.W + Math.floor(x / TILE); }
  seesBuilding(b) {
    const W = this.world.W;
    for (let y = b.ty; y < b.ty + b.h; y++) for (let x = b.tx; x < b.tx + b.w; x++) if (this.visible[y * W + x]) return true;
    return false;
  }
  sees(e) { return e instanceof Unit ? !!this.visible[e.tile] : this.seesBuilding(e); }
  noteAttacker(from) {
    const x = from.cx ?? from.x, y = from.cy ?? from.y;
    this.lastHit = { x, y, t: this.world.time };
    if (!(from instanceof Unit) && from.targetable) this.known.set(from.id, { b: from, type: from.type, x, y, last: this.world.time });
  }
}

// ---------------------------------------------------------------------------------------------
// PlayerView
// ---------------------------------------------------------------------------------------------
class PlayerView {
  constructor(world, player, knowledge = null) { this.world = world; this.player = player; this.k = knowledge; }
  get gold() { return this.player.gold; }
  get wood() { return this.player.wood; }
  get time() { return this.world.time; }
  // own stuff
  units(type) { return this.world.units.filter(u => u.owner === this.player && u.alive && (!type || u.type === type)); }
  buildings(type, builtOnly = false) {
    return this.world.buildings.filter(b => b.owner === this.player && b.alive && (!type || b.type === type) && (!builtOnly || b.built));
  }
  halls() { return this.world.buildings.filter(b => b.owner === this.player && b.alive && b.built && b.def.hall); }
  food() { return this.world.food(this.player); } // {used, supply}
  isIdle(u) { return u.alive && !u.inside && !u.busy && !(u.job) && u.attackMove < 0 && !u.healTarget; }
  // other players: only what is in sight (or remembered) when the view has a fog of war
  enemyUnits() { return this.world.units.filter(u => u.targetable && this.player.hostile(u.owner) && (!this.k || this.k.sees(u))); }
  enemyBuildings() {
    if (!this.k) return this.world.buildings.filter(b => b.targetable && this.player.hostile(b.owner));
    return [...this.k.known.values()].map(k => k.b).filter(b => b.targetable);
  }
  mines() {
    return this.world.buildings.filter(b => b.type === 'mine' && b.gold > 0 && (!this.k || this.k.explored[b.ty * this.world.W + b.tx]));
  }
  // mines our workers can walk to from a building (forest mines need cutting first)
  reachableMines(from) {
    const w = this.world, ring = from && w.ringTile(from);
    const c0 = ring !== undefined && ring !== null ? w.comp[ring] : -1;
    return this.mines().filter(m => w.mineReachable(m, c0));
  }
  explored(tx, ty) { return !this.k || !!this.k.explored[ty * this.world.W + tx]; }
  // helpers
  pos(e) { return e instanceof Unit ? [e.x, e.y] : [e.cx, e.cy]; }
  dist(a, b) { const [ax, ay] = this.pos(a), [bx, by] = this.pos(b); return Math.hypot(ax - bx, ay - by) / TILE; }
  nearest(from, list) { let best = null, bd = Infinity; for (const e of list) { const d = this.dist(from, e); if (d < bd) { bd = d; best = e; } } return best; }
  canAfford(cost) { return this.gold >= (cost.gold || 0) && this.wood >= (cost.wood || 0); }
  // a valid spot for `type` between minD and maxD tiles from (cx, cy) in tiles, reachable by `builder`.
  // `toward` (tiles) prefers spots on that side (towers facing the enemy)
  // the peasants' roads (each town hall to its mines): no building on them
  roads() {
    const out = [];
    for (const h of this.halls()) for (const m of this.world.buildings)
      if (m.type === 'mine' && Math.hypot(m.cx - h.cx, m.cy - h.cy) < 16 * TILE) out.push([h.cx / TILE, h.cy / TILE, m.cx / TILE, m.cy / TILE]);
    return out;
  }
  findBuildSpot(type, near, builder, minD = 4, maxD = 10, toward = null) {
    const w = this.world, s = BUILDING_TYPES[type].size, out = [];
    const cx = near.cx / TILE, cy = near.cy / TILE;
    const roads = type === 'townhall' ? [] : this.roads();
    // other buildings (and the ones peasants are on their way to build) stay at least GAP free tiles away,
    // so that units can always walk between them
    const GAP = 2, others = [...w.buildings.filter(b => b.type !== 'mine'),
      ...w.units.filter(u => u.job && u.job.kind === 'build' && u.job.plan).map(u => u.job.plan)];
    const spaced = (x, y) => others.every(b => Math.max(b.tx - (x + s), x - (b.tx + b.w), b.ty - (y + s), y - (b.ty + b.h)) >= GAP);
    const segDist = (px, py, r) => { const [ax, ay, bx, by] = r, vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy || 1;
      const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l)); return Math.hypot(px - ax - t * vx, py - ay - t * vy); };
    for (let y = Math.floor(cy - maxD); y <= cy + maxD; y++) for (let x = Math.floor(cx - maxD); x <= cx + maxD; x++) {
      const d = Math.hypot(x + s / 2 - cx, y + s / 2 - cy);
      if (d < minD || d > maxD) continue;
      if (!w.canPlace(type, x, y, builder) || !spaced(x, y)) continue;
      if (roads.some(r => segDist(x + s / 2, y + s / 2, r) < s / 2 + 2)) continue; // keeps the gold roads open
      // keep a free ring so the base never walls itself in
      let ring = true;
      for (let yy = y - 1; yy <= y + s && ring; yy++) for (let xx = x - 1; xx <= x + s; xx++) {
        const inside = xx >= x && yy >= y && xx < x + s && yy < y + s;
        if (inside) continue;
        if (xx < 0 || yy < 0 || xx >= w.W || yy >= w.H || !w.walk[yy * w.W + xx]) { ring = false; break; }
      }
      if (!ring) continue;
      const score = toward ? Math.hypot(x + s / 2 - toward[0], y + s / 2 - toward[1]) : d;
      out.push([x, y, score]);
    }
    out.sort((a, b) => a[2] - b[2]);
    return out.length ? out[Math.floor(Math.random() * Math.min(toward ? 2 : 4, out.length))] : null;
  }
  treeNear(x, y, peon) { return this.world.findTreeNear(Math.floor(x / TILE), Math.floor(y / TILE), this.world.comp[peon.tile]); }
}

// ---------------------------------------------------------------------------------------------
// Commands (with an optional budget of orders per decision)
// ---------------------------------------------------------------------------------------------
class Commands {
  constructor(world, player) { this.world = world; this.player = player; this.budget = Infinity; }
  mine(e) { return e && e.owner === this.player; }
  spend() { if (this.budget <= 0) return false; this.budget--; return true; }
  get canAct() { return this.budget > 0; }
  _do(ok, f) { if (!ok) return 'not yours'; if (!this.spend()) return 'busy'; return f(); }
  move(u, tx, ty) { return this._do(this.mine(u), () => u.orderMove(tx, ty)); }
  stop(u) { return this._do(this.mine(u), () => { u.stop(); return true; }); }
  attack(u, target) { return this._do(this.mine(u), () => u.orderAttack(target)); }
  // fight without chasing further than r tiles from here (peasants go back to work afterwards)
  defend(u, target, r) {
    return this._do(this.mine(u), () => {
      const after = u.workSnapshot ? u.workSnapshot() : null;
      const ok = u.fightFrom(target, r);
      if (after && (after.job || after.move !== undefined)) u.afterFight = after;
      return ok;
    });
  }
  attackMove(u, tx, ty) { return this._do(this.mine(u), () => u.orderAttackMove(tx, ty)); }
  upgrade(b, to) { return this._do(this.mine(b), () => this.world.upgrade(b, this.player, to)); }
  research(b, key) { return this._do(this.mine(b), () => this.world.research(b, this.player, key)); }
  vision(k, tx, ty) { return this._do(this.mine(k), () => k.castVision(tx, ty) || 'no mana'); }
  harvestGold(peon, mine) { return this._do(this.mine(peon) && peon.def.worker, () => peon.orderHarvest(mine)); }
  chopWood(peon, tree) { return this._do(this.mine(peon) && peon.def.worker, () => peon.orderChop(tree)); }
  repair(peon, b) { return this._do(this.mine(peon) && peon.def.worker, () => peon.orderRepair(b)); }
  build(peon, type, tx, ty) { return this._do(this.mine(peon), () => this.world.orderBuild(peon, type, tx, ty)); }
  train(building, type) { return this._do(this.mine(building), () => this.world.train(building, this.player, type)); }
}

class AIController {
  constructor(world, player, opts = {}) {
    this.world = world; this.player = player; this.opts = opts;
    this.view = new PlayerView(world, player);
    this.cmd = new Commands(world, player);
    this.interval = opts.interval ?? 0.5; this.acc = Math.random() * this.interval;
    this.debug = '';
  }
  update(dt) {
    if (this.player.defeated) return;
    this.acc += dt;
    if (this.acc < this.interval) return;
    const step = this.acc; this.acc = 0;
    this.think(this.view, this.cmd, step);
  }
  think(view, cmd, dt) { } // override
}

// Passive opponent: gathers resources but never builds an army (handy for testing)
class PassiveAI extends AIController {
  think(view, cmd) { gatherIdlePeons(view, cmd); this.debug = `${view.units('peon').length} peasants · ${view.gold} gold / ${view.wood} lumber — gathering only`; }
}

// share idle workers between gold and wood (woodShare = wanted fraction on wood).
// Each worker goes to the least crowded mine served by a town hall.
function gatherIdlePeons(view, cmd, woodShare, skip) {
  if (woodShare === undefined) woodShare = view.wood > 1200 ? 0.1 : view.wood < 400 ? 0.5 : 0.3;
  const halls = view.halls();
  if (!halls.length) return;
  const peons = view.units('peon');
  const onWood = peons.filter(p => p.job && p.job.kind === 'wood').length;
  const onGold = peons.filter(p => p.job && p.job.kind === 'gold').length;
  // mines served by one of our halls (closest hall within 12 tiles)
  const served = [];
  for (const h of halls) for (const m of view.reachableMines(h)) if (view.dist(h, m) < 15 && !served.includes(m)) served.push(m);
  if (!served.length) { const m = view.nearest(halls[0], view.reachableMines(halls[0])); if (m) served.push(m); }
  const load = m => peons.filter(p => p.job && p.job.kind === 'gold' && p.job.mine === m).length;
  for (const p of peons) {
    if (!view.isIdle(p) || !cmd.canAct || (skip && skip(p))) continue;
    const wantWood = onWood < (onWood + onGold + 1) * woodShare;
    let mine = null, best = Infinity;
    for (const m of served) { const s = load(m) * 3 + view.dist(p, m) / 4; if (s < best) { best = s; mine = m; } }
    if (!wantWood && mine && cmd.harvestGold(p, mine) === true) continue;
    const hall = view.nearest(p, halls);
    const tree = view.treeNear(hall.cx, hall.cy, p);
    if (tree >= 0) cmd.chopWood(p, tree);
    else if (mine) cmd.harvestGold(p, mine);
  }
  // rebalance busy workers when one resource piles up
  if (!cmd.canAct) return;
  const mine2 = served[0];
  if (view.wood > Math.max(1200, view.gold * 1.5) && mine2 && onWood > 1) {
    const load = m => peons.filter(p => p.job && p.job.kind === 'gold' && p.job.mine === m).length;
    const m = served.filter(m => load(m) < 6).sort((a, b) => load(a) - load(b))[0]; // only where it still helps
    const p = m && peons.find(p => p.job && p.job.kind === 'wood' && !p.carry && !p.inside);
    if (p) cmd.harvestGold(p, m);
  } else if (view.gold > 3000 && view.wood < 300) {
    const p = peons.find(p => p.job && p.job.kind === 'gold' && !p.carry && !p.inside);
    const tree = p && view.treeNear(p.x, p.y, p);
    if (p && tree >= 0) cmd.chopWood(p, tree);
  }
}


// fighting value of a unit or tower (hit points x damage, ranged units count a bit more)
function combatPower(e) {
  if (e instanceof Unit) {
    const s = e.stats; if (!s || !(s.damage + s.piercing)) return 0;
    return e.hp * (s.damage + s.piercing) * (s.range > 1 ? 1.3 : 1) * (e.def.worker ? 0.5 : 1) * (e.def.power || 1);
  }
  const a = e.def && e.def.attack;
  return a && e.built ? e.hp * (a.damage + a.piercing) / Math.max(1, a.cooldown) * 1.2 : 0;
}

function view_queued(world, player, type) {
  let n = 0; for (const b of world.buildings) if (b.owner === player && b.queue) for (const t of b.queue) if (t === type) n++;
  return n;
}
