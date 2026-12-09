// Computer players.
//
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
    const segDist = (px, py, r) => { const [ax, ay, bx, by] = r, vx = bx - ax, vy = by - ay, l = vx * vx + vy * vy || 1;
      const t = Math.max(0, Math.min(1, ((px - ax) * vx + (py - ay) * vy) / l)); return Math.hypot(px - ax - t * vx, py - ay - t * vy); };
    for (let y = Math.floor(cy - maxD); y <= cy + maxD; y++) for (let x = Math.floor(cx - maxD); x <= cx + maxD; x++) {
      const d = Math.hypot(x + s / 2 - cx, y + s / 2 - cy);
      if (d < minD || d > maxD) continue;
      if (!w.canPlace(type, x, y, builder)) continue;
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

// ---------------------------------------------------------------------------------------------
// Difficulty levels. Times are game seconds; budget = orders per decision.
// ---------------------------------------------------------------------------------------------
const AI_LEVELS = {
  easy: {
    name: 'Easy', interval: 1.5, budget: 3, peons: 6, peonsPerHall: 4, barracks: 1, barracksAt: 6, secondBarracksAt: 99,
    lumbermill: 'late', towers: 0, research: false, expand: false, repair: false,
    firstAttack: 420, waveMin: 4, waveGrow: 1, waveMax: 8, margin: 0, micro: false, retreat: 0, regroup: false,
    mix: { footman: 3, archer: 1, knight: 0 }, scout: false, pullPeons: false, keepQueued: 1, armyReserve: 0,
  },
  medium: {
    name: 'Medium', interval: 0.8, budget: 7, peons: 10, peonsPerHall: 6, barracks: 2, barracksAt: 5, secondBarracksAt: 9,
    lumbermill: 'early', towers: 1, research: true, expand: true, repair: true,
    firstAttack: 260, waveMin: 6, waveGrow: 2, waveMax: 14, margin: 1.0, micro: true, retreat: 0.35, regroup: true,
    mix: { footman: 3, archer: 2, knight: 1 }, scout: true, pullPeons: true, keepQueued: 1, armyReserve: 2,
  },
  hard: {
    name: 'Hard', interval: 0.5, budget: 10, peons: 14, peonsPerHall: 7, barracks: 3, barracksAt: 4, secondBarracksAt: 8,
    lumbermill: 'early', towers: 2, research: true, expand: true, repair: true, expandEarly: { peons: 12, gold: 1600 }, keepAt: 2300,
    firstAttack: 170, waveMin: 6, waveGrow: 3, waveMax: 22, margin: 1.3, micro: true, retreat: 0.5, regroup: true,
    mix: { footman: 3, archer: 3, knight: 2 }, scout: true, pullPeons: true, keepQueued: 1, armyReserve: 2,
  },
  hardcore: {
    name: 'Hardcore', interval: 0.4, budget: 12, peons: 16, peonsPerHall: 8, barracks: 3, barracksAt: 4, secondBarracksAt: 8,
    lumbermill: 'early', towers: 2, research: true, expand: true, repair: true, expandEarly: { peons: 10, gold: 1300, army: 5 }, keepAt: 2100, peonsBeforeArmy: 10,
    firstAttack: 260, waveMin: 8, waveGrow: 4, waveMax: 26, margin: 1.5, micro: true, retreat: 0.55, regroup: true,
    mix: { footman: 3, archer: 2, knight: 2 }, scout: true, pullPeons: true, keepQueued: 1, armyReserve: 0,
  },
};

// fighting value of a unit or tower (hit points x damage, ranged units count a bit more)
function combatPower(e) {
  if (e instanceof Unit) {
    const s = e.stats; if (!s || !(s.damage + s.piercing)) return 0;
    return e.hp * (s.damage + s.piercing) * (s.range > 1 ? 1.3 : 1) * (e.def.worker ? 0.5 : 1);
  }
  const a = e.def && e.def.attack;
  return a && e.built ? e.hp * (a.damage + a.piercing) / Math.max(1, a.cooldown) * 1.2 : 0;
}

// ---------------------------------------------------------------------------------------------
// StrategicAI: the opponent
// ---------------------------------------------------------------------------------------------
class StrategicAI extends AIController {
  constructor(world, player, opts = {}) {
    const L = AI_LEVELS[opts.level] || AI_LEVELS.medium;
    super(world, player, { ...opts, interval: L.interval });
    this.level = opts.level in AI_LEVELS ? opts.level : 'medium'; this.L = L;
    this.k = new AIKnowledge(world, player);
    this.view = new PlayerView(world, player, this.k);
    this.roles = new Map();      // unit id -> 'home' | 'attack' | 'scout'
    this.wave = 0; this.waveSize = L.waveMin;
    this.force = { state: 'idle', target: null, goal: null, since: 0 }; // the attack group
    this.scoutT = 0; this.scoutGoals = null;
    this.state = 'starting'; this.lastSwitch = new Map();
    this.started = false;
  }
  // first decision: we know our surroundings, and guess where the enemies might be
  init(view) {
    const w = this.world, hall = view.halls()[0];
    if (hall) this.k.revealExplored(hall.cx / TILE, hall.cy / TILE, 9); // our surroundings, the same as the human player
    const W = w.W, H = w.H, m = 6, home = hall ? [hall.cx / TILE, hall.cy / TILE] : [W / 2, H / 2];
    this.home = home;
    // other corners, farthest first (bases start in opposite corners), then the centre
    this.scoutGoals = [[m, m], [W - m, m], [m, H - m], [W - m, H - m]]
      .filter(p => Math.hypot(p[0] - home[0], p[1] - home[1]) > W * 0.4)
      .sort((a, b) => Math.hypot(b[0] - home[0], b[1] - home[1]) - Math.hypot(a[0] - home[0], a[1] - home[1]));
    this.scoutGoals.push([W >> 1, H >> 1]);
    this.started = true;
  }
  onAttacked(victim, from) { this.k.noteAttacker(from); this.underFire = this.world.time; }

  think(view, cmd) {
    if (!this.started) this.init(view);
    cmd.budget = this.L.budget;
    this.k.update();
    if (this.L.expand) this.planExpansion(view); else this.saveFor = null;
    const hall = view.halls()[0] || view.buildings().find(b => b.def.hall);
    if (hall) this.home = [hall.cx / TILE, hall.cy / TILE];
    for (const id of [...this.roles.keys()]) if (!this.world.units.some(u => u.id === id && u.alive)) this.roles.delete(id);

    // 1. defence comes first (threats in the base)
    const threats = this.threats(view);
    if (threats.length) this.defend(view, cmd, threats);
    // 2. economy and buildings
    this.economy(view, cmd, hall);
    this.buildings(view, cmd, hall);
    this.production(view, cmd);
    // 3. scouting, attack waves, fights
    this.scouting(view, cmd);
    this.prospecting(view, cmd);
    if (this.L.expand && view.halls()[0]) { this.planRoad(view, view.halls()[0]); this.roadWork(view, cmd); }
    if (!threats.length) this.offense(view, cmd);
    this.fights(view, cmd);
    this.report(view, threats);
  }

  // more than 5 peasants per gold mine is wasted: save for a new town hall at a safe mine
  planExpansion(view) {
    this.saveFor = null;
    const halls = view.halls(); if (!halls.length || halls.length >= 3) return;
    const onGold = view.units('peon').filter(p => p.job && p.job.kind === 'gold').length;
    const mines = new Set(view.units('peon').filter(p => p.job && p.job.kind === 'gold').map(p => p.job.mine)).size || 1;
    const planned = view.units('peon').some(p => p.job && p.job.kind === 'build' && p.job.plan.type === 'townhall') || view.buildings('townhall').some(b => !b.built);
    if (planned || onGold / mines < 5.5 || this.army(view).length < 5) return;
    const free = view.mines().filter(m => halls.every(h => view.dist(h, m) > 12) && this.enemyPowerNear(view, m.cx, m.cy, 10) === 0);
    if (free.length) this.saveFor = 'townhall';
  }
  // ----- military helpers -----
  army(view) { return view.units().filter(u => !u.def.worker); }
  role(u) { return this.roles.get(u.id) || 'home'; }
  enemyPowerNear(view, x, y, r) {
    let p = 0;
    for (const e of view.enemyUnits()) if (Math.hypot(e.x - x, e.y - y) / TILE <= r) p += combatPower(e);
    for (const b of view.enemyBuildings()) if (b.def.attack && Math.hypot(b.cx - x, b.cy - y) / TILE <= r + b.def.attack.range) p += combatPower(b);
    return p;
  }
  centroid(list) {
    let x = 0, y = 0; for (const u of list) { x += u.x; y += u.y; }
    return [x / list.length, y / list.length];
  }
  // enemies in sight inside our base (or hitting our things there)
  threats(view) {
    const base = view.buildings();
    return view.enemyUnits().filter(e => base.some(b => view.dist(e, b) < 10));
  }

  // target choice for one of our units: who is the best to hit right now?
  scoreTarget(u, e, attackersOn) {
    const dist = (e instanceof Unit ? Math.hypot(e.x - u.x, e.y - u.y) : Math.hypot(e.cx - u.x, e.cy - u.y)) / TILE;
    let s = -dist * 0.8;
    if (e instanceof Unit) {
      const s2 = e.stats || {};
      s += (1 - e.hp / e.maxHp) * 3;                               // finish the wounded
      s += ((s2.damage || 0) + (s2.piercing || 0)) * 0.12;          // dangerous ones first
      if (s2.range > 1) s += 1;                                     // archers behind the line
      if (e.def.spells) s += 1;                                     // healers
      if (e.attackTarget && e.attackTarget.owner === this.player) s += 2; // the ones hitting us
      if (e.def.worker) s += this.level === 'hard' ? 0.3 : -1;
      const n = attackersOn.get(e) || 0;                            // focus fire, without overkill
      if (n > 0 && n * 8 < e.hp) s += 1.5; else if (n * 8 >= e.hp + 8) s -= 2;
    } else {
      s -= e.def.attack ? 1 : 6;                                    // units before buildings, towers first
      s += (1 - e.hp / e.maxHp) * 2;
    }
    return s;
  }
  pickTarget(view, u, enemies, attackersOn) {
    let best = null, bs = -Infinity;
    const reach = u.stats.sight + 3;
    for (const e of enemies) {
      const ex = e instanceof Unit ? e.x : e.cx, ey = e instanceof Unit ? e.y : e.cy;
      if (Math.hypot(ex - u.x, ey - u.y) / TILE > reach) continue;
      const s = this.scoreTarget(u, e, attackersOn);
      if (s > bs) { bs = s; best = e; }
    }
    return best && { e: best, s: bs };
  }
  // engaged units choose their targets (focus fire); easy level keeps the automatic behaviour
  fights(view, cmd) {
    if (!this.L.micro) return;
    const enemies = [...view.enemyUnits(), ...view.enemyBuildings().filter(b => this.k.sees(b))];
    if (!enemies.length) return;
    const attackersOn = new Map();
    const army = this.army(view);
    for (const u of army) if (u.attackTarget) attackersOn.set(u.attackTarget, (attackersOn.get(u.attackTarget) || 0) + 1);
    const now = this.world.time;
    for (const u of army) {
      if (!cmd.canAct) break;
      if (now - (this.lastSwitch.get(u.id) || -9) < 1) continue; // re-think a unit at most once per second
      if (u._fleeUntil > now) continue;                            // stepping back to be healed
      const pick = this.pickTarget(view, u, enemies, attackersOn);
      if (!pick) continue;
      const cur = u.attackTarget && u.attackTarget.targetable ? this.scoreTarget(u, u.attackTarget, attackersOn) : -Infinity;
      if (pick.e === u.attackTarget || pick.s < cur + 1.5) continue;
      if (u.attackTarget) attackersOn.set(u.attackTarget, (attackersOn.get(u.attackTarget) || 1) - 1);
      if (cmd.attack(u, pick.e) === true) {
        attackersOn.set(pick.e, (attackersOn.get(pick.e) || 0) + 1);
        this.lastSwitch.set(u.id, now);
      }
    }
    // knights heal on their own
    for (const kn of army) if (kn.def.spells && kn.canHeal && kn.canHeal()) kn.autoHeal = true;
  }

  defend(view, cmd, threats) {
    const army = this.army(view), tp = threats.reduce((s, e) => s + combatPower(e), 0);
    const home = army.filter(u => this.role(u) !== 'attack' || view.dist(u, threats[0]) < 18);
    let ap = home.reduce((s, u) => s + combatPower(u), 0);
    this.state = `defending against ${threats.length}`;
    // the attack force comes back if the base is in real danger
    if (tp > ap * 1.2 && this.force.state !== 'idle') { this.callBack(view, cmd); this.state += ', wave called back'; }
    const attackersOn = new Map();
    for (const u of army) {
      if (this.role(u) === 'attack' && view.dist(u, threats[0]) > 18) continue;
      if (u.attackTarget && u.attackTarget.targetable && threats.includes(u.attackTarget)) continue;
      const pick = this.pickTarget(view, u, threats, attackersOn) || { e: view.nearest(u, threats) };
      if (cmd.defend(u, pick.e, 14) === true) attackersOn.set(pick.e, (attackersOn.get(pick.e) || 0) + 1);
    }
    // nobody to defend: the peasants fight small raids (not a real army)
    if (this.L.pullPeons && ap < tp * 0.6) {
      const peons = view.units('peon');
      const pp = peons.length * 150;
      if (tp < pp * 0.7 || threats.every(e => e.def.worker)) {
        for (const p of peons) {
          if (!cmd.canAct) break;
          if (p.inside || p.attackTarget) continue;
          const e = view.nearest(p, threats);
          if (e && view.dist(p, e) < 8) cmd.defend(p, e, 6); // peasants never follow far from the base
        }
        this.state += ', peasants fighting';
      }
    }
  }

  // ----- economy -----
  economy(view, cmd, hall) {
    const halls = view.halls(), L = this.L;
    const peons = view.units('peon');
    const food = view.food();
    const armyN = this.army(view).length;
    // How many peasants are really useful: about 5 per gold mine in use (more only queue at the mine),
    // a few on wood according to what we build, one free for building. Not more: the point is to win,
    // and every useless peasant also costs a share of a farm.
    const served = new Set();
    for (const h of halls) for (const m of view.reachableMines(h)) if (view.dist(h, m) < 15 && m.gold > 0) served.add(m);
    const goldSlots = (L.peonsPerMine || 5) * Math.max(1, served.size);
    const woodSlots = view.wood > 1500 ? 1 : view.wood > 800 ? 2 : 3 + Math.min(2, view.buildings('barracks').length);
    let target = Math.min(L.peons + (halls.length - 1) * L.peonsPerHall, goldSlots + woodSlots + 1, 30);
    // once the fighting can start, the economy does not outgrow the army
    if (this.world.time > L.firstAttack * 0.6) target = Math.min(target, armyN + (L.peonMargin ?? 8));
    target = Math.max(target, Math.min(L.barracksAt + 1, 6)); // but always a minimal economy
    this.peonTarget = target;
    const goldP = peons.filter(p => p.job && p.job.kind === 'gold');
    const minesUsed = new Set(goldP.map(p => p.job.mine)).size || 1;
    const useless = view.wood > 1500 && goldP.length / minesUsed >= 5; // every extra peasant would only cut more wood
    const waitArmy = L.peonsBeforeArmy && peons.length >= L.peonsBeforeArmy && armyN < 4 && view.buildings('barracks', true).length > 0;
    const waitBarracks = useless || waitArmy || (peons.length >= L.barracksAt + 1 && !view.buildings('barracks').length && view.gold < 900) ||
      (view.buildings('barracks', true).length && this.army(view).length < 2 && peons.length >= L.barracksAt + 2 && view.gold < 700);
    for (const h of halls) {
      if (waitBarracks || peons.length + this.queued('peon') >= target) break;
      if (!h.queue.length && food.used < food.supply && view.canAfford(UNIT_TYPES.peon.cost)) cmd.train(h, 'peon');
    }
    // wood is needed for buildings (and archers, knights); gold for everything
    // gold pays for everything, wood mostly for buildings: keep wood around half of the gold
    const g = view.gold, w = view.wood;
    const share = w < 300 || (w < g * 0.4 && w < 1000) ? 0.4 : w > Math.max(800, g * 1.5) ? 0.08 : 0.25;
    gatherIdlePeons(view, cmd, share, p => { const r = this.role(p); return r === 'prospect' || r === 'scout' || r === 'road'; });
    // automatic repair for a couple of peasants
    if (L.repair) {
      const ps = peons.filter(p => p.job && p.job.kind === 'gold');
      for (let i = 0; i < ps.length; i++) ps[i].autoRepair = i < (this.level === 'hard' ? 2 : 1);
      const hurt = view.buildings().find(b => b.built && b.hp < b.maxHp * 0.75 && this.enemyPowerNear(view, b.cx, b.cy, 8) === 0 &&
        !peons.some(p => p.repairing === b || (p.job && p.job.kind === 'repair' && p.job.b === b)));
      if (hurt && cmd.canAct) {
        const p = view.nearest(hurt, peons.filter(p => !p.inside && !p.carry && p.job && p.job.kind !== 'build'));
        if (p) cmd.repair(p, hurt);
      }
    }
  }
  queued(type) { return view_queued(this.world, this.player, type); }

  // ----- buildings: a build order, then what the situation needs -----
  buildings(view, cmd, hall) {
    if (!hall || !cmd.canAct) return;
    const L = this.L, peons = view.units('peon'), food = view.food();
    const count = t => view.buildings(t).length, built = t => view.buildings(t, true).length;
    const planned = t => peons.filter(p => p.job && p.job.kind === 'build' && p.job.plan.type === t).length;
    const has = t => count(t) + planned(t);
    const barracks = built('barracks');
    // 1. food: keep some room, more when we produce a lot
    const room = 2 + 2 * barracks + (this.level === 'hard' ? 1 : 0);
    const farmsInProgress = view.buildings('farm').filter(b => !b.built).length + planned('farm');
    if (food.supply - food.used + farmsInProgress * 4 < room && farmsInProgress < (this.level === 'hard' ? 2 : 1) && food.supply < 200)
      { if (this.tryBuild(view, cmd, 'farm', hall)) return; }
    // once a barracks stands, the army comes before the extra buildings (unless we are rich)
    const army = this.army(view).length;
    if (barracks && army < this.waveSize && view.gold < 1500 && this.world.time > this.L.firstAttack * 0.5 && has('barracks') >= 1) {
      if ((!has('lumbermill') && L.lumbermill === 'early' && view.gold > 900) && this.tryBuild(view, cmd, 'lumbermill', hall)) return;
      return;
    }
    // 2. barracks
    const wantB = (peons.length >= L.barracksAt ? 1 : 0) + (peons.length >= L.secondBarracksAt ? 1 : 0) + (peons.length >= L.secondBarracksAt + 3 && view.gold > 1500 ? 1 : 0);
    if ((has('barracks') < Math.min(L.barracks, wantB)) && this.tryBuild(view, cmd, 'barracks', hall)) return;
    // 3. lumber mill (archers, better wood)
    const lmTime = L.lumbermill === 'early' ? barracks >= 1 : this.world.time > 360;
    if ((!has('lumbermill') && lmTime) && this.tryBuild(view, cmd, 'lumbermill', hall)) return;
    // 3b. blacksmith (knights, cannon towers, upgrades)
    if ((this.level !== 'easy' && !has('blacksmith') && built('lumbermill') && view.gold > 1100) && this.tryBuild(view, cmd, 'blacksmith', hall)) return;
    // stables for the knights (when the mix has some)
    // keep (more gold per trip, unlocks the stables), then the stables for the knights
    const keepB = view.buildings('keep', true).length;
    if (this.level !== 'easy' && L.mix.knight && !keepB && hall.type === 'townhall' && !hall.upgrading && built('barracks') &&
        view.gold > (L.keepAt || 2600) && view.wood >= BUILDING_TYPES.keep.cost.wood) cmd.upgrade(hall, 'keep');
    if (this.level !== 'easy' && L.mix.knight && keepB && built('blacksmith') && !has('stables') && view.gold > 1300 && this.tryBuild(view, cmd, 'stables', view.buildings('keep', true)[0])) return;
    // upgrades when rich: swords, shields (blacksmith), arrows (lumber mill)
    if (this.level !== 'easy' && view.gold > 1500 && this.army(view).length >= (L.upgradeArmy ?? 4)) {
      for (const key of ['swords1', 'shields1', 'arrows1', 'swords2', 'shields2', 'arrows2']) {
        const R = RULES.research[key];
        if (this.world.hasResearched(this.player, key) || (R.after && !this.world.hasResearched(this.player, R.after))) continue;
        if (this.world.buildings.some(b => b.owner === this.player && b.researching && b.researching.key === key)) continue;
        const b = view.buildings(R.at, true).find(b => !b.researching && !b.queue.length);
        if (b && view.gold > R.gold + (L.upgradeReserve ?? 800) && view.wood >= R.wood) { cmd.research(b, key); break; }
      }
    }
    // 4. towers facing the enemy (or where we were attacked from)
    const towers = view.buildings().filter(b => /tower/.test(b.type)).length + planned('scouttower');
    if (towers < L.towers && built('lumbermill') && view.gold > 1200 + towers * 600) {
      const toward = this.enemyDirection(view, hall);
      if (this.tryBuild(view, cmd, 'scouttower', hall, toward)) return;
    }
    for (const t of view.buildings('scouttower', true)) if (!t.upgrading) {
      const to = this.level === 'hard' && view.gold > 2200 && built('blacksmith') ? 'cannontower' : 'guardtower';
      if (view.canAfford(BUILDING_TYPES[to].cost) && view.gold > BUILDING_TYPES[to].cost.gold + 400) cmd.upgrade(t, to);
    }
    // 5. research Healing for the knights
    if (L.research && !this.world.hasResearched(this.player, 'healing') && view.units('knight').length >= (this.level === 'hard' ? 1 : 2)) {
      const b = view.buildings('barracks', true).find(b => !b.researching && !b.queue.length);
      if (b && view.gold > 1600) cmd.research(b, 'healing');
    }
    // 6. a second town hall at a free mine when ours runs low (or early when hard)
    if (L.expand && !planned('townhall') && view.buildings().filter(b => b.def.hall).length < 3) {
      const homeMines = view.reachableMines(hall).filter(m => view.dist(m, hall) < 12);
      const left = homeMines.reduce((s, m) => s + m.gold, 0);
      const E = L.expandEarly, early = this.saveFor === 'townhall' || (!!E && peons.length >= E.peons && view.gold > E.gold && this.army(view).length >= (E.army || 0));
      if ((left < 6000 || early) && view.canAfford(BUILDING_TYPES.townhall.cost)) {
        const halls = view.buildings().filter(b => b.def.hall);
        const plan = this.planRoad(view, hall);
        if (plan && !plan.trees.length && view.reachableMines(hall).includes(plan.mine)) this.tryBuild(view, cmd, 'townhall', plan.mine, null, 4, 7);
      }
    }
  }
  enemyDirection(view, hall) {
    const eb = view.enemyBuildings()[0];
    if (eb) return [eb.cx / TILE, eb.cy / TILE];
    if (this.k.lastHit) return [this.k.lastHit.x / TILE, this.k.lastHit.y / TILE];
    return this.scoutGoals && this.scoutGoals[0];
  }
  tryBuild(view, cmd, type, near, toward = null, minD, maxD) {
    const peons = view.units('peon');
    if (peons.some(p => p.job && p.job.kind === 'build' && p.job.plan.type === type)) return true; // already on its way
    if (!view.canAfford(BUILDING_TYPES[type].cost)) return false;
    const builder = peons.filter(p => !p.inside && !p.carry && p.job && p.job.kind === 'gold').sort((a, b) => view.dist(a, near) - view.dist(b, near))[0]
      || peons.find(p => !p.inside && !(p.job && p.job.kind === 'build'));
    if (!builder) return false;
    const spot = view.findBuildSpot(type, near, builder, minD ?? (type === 'farm' ? 4 : 5), maxD ?? 11, toward)
      || (maxD === undefined && view.findBuildSpot(type, near, builder, 5, 17, toward)); // crowded base: look further
    return !!spot && cmd.build(builder, type, spot[0], spot[1]) === true;
  }

  // ----- army production -----
  production(view, cmd) {
    const L = this.L, peons = view.units('peon');
    if (this.saveFor && !view.canAfford(BUILDING_TYPES[this.saveFor].cost)) return; // saving up
    if (peons.length < Math.min(4, L.peons)) return; // economy first
    const counts = { footman: view.units('footman').length, archer: view.units('archer').length, knight: view.units('knight').length };
    const canArcher = this.world.hasBuilt(this.player, 'lumbermill');
    for (const b of [...view.buildings('barracks', true), ...view.buildings('stables', true)]) {
      if (!cmd.canAct) break;
      if (b.researching || b.queue.length >= L.keepQueued) continue;
      // the type furthest below its share of the mix (among the ones this building trains)
      const mix = { ...L.mix }; if (!canArcher) mix.archer = 0;
      if (!this.world.hasBuilt(this.player, 'blacksmith')) mix.knight = 0;
      for (const t in mix) if (!b.def.trains.includes(t)) mix[t] = 0;
      if (!Object.values(mix).some(v => v)) continue;
      if (view.gold < 1400 && counts.footman < 4) mix.knight = 0; // knights once the economy runs
      const tot = Object.values(mix).reduce((a, b) => a + b, 0), n = counts.footman + counts.archer + counts.knight + 1;
      let type = b.def.trains[0], gap = -Infinity;
      for (const t in mix) { if (!mix[t]) continue; const g = mix[t] / tot - counts[t] / n; if (g > gap) { gap = g; type = t; } }
      const cost = UNIT_TYPES[type].cost;
      // keep money for the next farm / building when the economy is still small
      const reserve = peons.length < L.peons && this.army(view).length >= this.waveSize ? 300 : 0;
      if (view.canAfford(cost) && view.gold >= cost.gold + reserve && cmd.train(b, type) === true) counts[type]++;
    }
  }

  // ----- scouting: one unit looks for the enemy until a base is found -----
  scouting(view, cmd) {
    if (!this.L.scout || !cmd.canAct) return;
    const foundBase = view.enemyBuildings().some(b => b.def.hall);
    const scout = view.units().find(u => this.role(u) === 'scout');
    if (foundBase) { if (scout) this.roles.set(scout.id, 'home'); return; }
    if (this.world.time < (this.level === 'hard' ? 60 : 120)) return;
    let s = scout;
    if (!s) { // the fastest cheap unit: a footman, or a peasant early on
      s = this.army(view).find(u => u.type === 'footman' && !u.attackTarget && this.role(u) === 'home');
      if (!s && this.level === 'hard' && view.units('peon').length >= 6) s = view.units('peon').find(p => p.job && p.job.kind === 'gold' && !p.inside && !p.carry);
      if (!s) return;
      this.roles.set(s.id, 'scout');
    }
    // next corner not explored yet
    const g = this.scoutGoals.find(p => !view.explored(p[0], p[1]));
    if (!g) { this.roles.set(s.id, 'home'); return; } // everything looked at
    if (!s.moving && !s.attackTarget) {
      if (s.def.worker) { s.job = null; cmd.move(s, g[0], g[1]); }
      else cmd.attackMove(s, g[0], g[1]);
    }
  }

  // ----- exploring like a human: a peasant looks around the base for mines (and lost ground) -----
  prospecting(view, cmd) {
    const halls = view.halls(); if (!halls.length || !cmd.canAct) return;
    const peons = view.units('peon');
    let p = peons.find(u => this.role(u) === 'prospect');
    const free = view.mines().filter(m => halls.every(h => view.dist(h, m) > 12));
    const k = this.k, W = this.world.W, H = this.world.H, [hx, hy] = this.home;
    // the closest area never seen, within 26 tiles (or anywhere if no free mine is known)
    const radius = free.length ? 26 : 99;
    let best = null, bd = Infinity;
    for (let cy = 0; cy < k.ch; cy++) for (let cx = 0; cx < k.cw; cx++) {
      const x = Math.min(W - 2, cx * 8 + 4), y = Math.min(H - 2, cy * 8 + 4);
      if (k.explored[y * W + x]) continue;
      const d = Math.hypot(x - hx, y - hy); if (d < bd && d <= radius) { bd = d; best = [x, y]; }
    }
    const want = best && peons.length >= (this.level === 'easy' ? 7 : 5) && this.world.time > 60;
    if (!want) { if (p) { this.roles.set(p.id, 'home'); p.job = null; } return; }
    if (!p) {
      p = peons.find(u => u.job && u.job.kind === 'wood' && !u.inside && !u.carry) || peons.find(u => u.job && u.job.kind === 'gold' && !u.inside && !u.carry);
      if (!p) return;
      this.roles.set(p.id, 'prospect');
    }
    if (p.moving) return;
    p.job = null; cmd.move(p, best[0], best[1]);
    if (!p.moving) k.revealExplored(best[0], best[1], 2); // unreachable spot: give it up
  }

  // ----- the way to a mine: walking around, or cutting a road through the forest? -----
  // Dijkstra from the hall; trees cost `treeCost` (cutting) or are walls (Infinity)
  roadField(hall, treeCost) {
    const w = this.world, W = w.W, H = w.H, K = this.k, d = new Float32Array(W * H).fill(Infinity), from = new Int32Array(W * H).fill(-1), heap = new Heap();
    for (let y = hall.ty - 1; y <= hall.ty + hall.h; y++) for (let x = hall.tx - 1; x <= hall.tx + hall.w; x++)
      if (x >= 0 && y >= 0 && x < W && y < H && hall.adjacent(x, y) && w.walk[y * W + x]) { d[y * W + x] = 0; heap.push(y * W + x, 0); }
    const enemy = this.view.enemyBuildings();
    while (heap.size) {
      const i = heap.pop(), x = i % W, y = (i / W) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx;
        let c = K.walkKnown(j) ? 1 : (K.explored[j] && w.isTree(j) ? treeCost : Infinity);
        if (c === Infinity) continue;
        // going close to an enemy base is very expensive for peasants
        for (const b of enemy) if (Math.abs(b.cx / TILE - nx) + Math.abs(b.cy / TILE - ny) < 10) { c += 6; break; }
        if (d[i] + c < d[j]) { d[j] = d[i] + c; from[j] = i; heap.push(j, d[j]); }
      }
    }
    return { d, from };
  }
  mineEnd(f, m) { // best tile next to a mine
    const W = this.world.W; let best = -1, bd = Infinity;
    for (let y = m.ty - 1; y <= m.ty + m.h; y++) for (let x = m.tx - 1; x <= m.tx + m.w; x++) {
      if (x < 0 || y < 0 || x >= W || y >= this.world.H) continue;
      const i = y * W + x; if (f.d[i] < bd) { bd = f.d[i]; best = i; }
    }
    return best;
  }
  // choose the next mine to settle: cheapest way there (walking, or walking + cutting a few trees)
  planRoad(view, hall) {
    if (this.world.time - (this.roadT || -99) < 10) return this.road;
    this.roadT = this.world.time;
    const halls = view.buildings().filter(b => b.def.hall);
    const free = view.mines().filter(m => halls.every(h => view.dist(h, m) > 12) && this.enemyPowerNear(view, m.cx, m.cy, 10) === 0);
    if (!free.length) return (this.road = null);
    const walkF = this.roadField(hall, Infinity), chopF = this.roadField(hall, 5);
    let best = null;
    for (const m of free) {
      const we = this.mineEnd(walkF, m), ce = this.mineEnd(chopF, m);
      const walk = we >= 0 ? walkF.d[we] : Infinity, chop = ce >= 0 ? chopF.d[ce] : Infinity;
      const cost = Math.min(walk, chop);
      if (cost === Infinity) continue;
      if (!best || cost < best.cost) {
        const trees = [];
        if (chop < walk * 0.7) for (let i = ce; i >= 0; i = chopF.from[i]) if (this.world.isTree(i)) trees.push(i);
        best = { mine: m, cost, trees: trees.reverse() }; // from our side first
      }
    }
    return (this.road = best);
  }
  // two peasants cut the planned road, tree after tree
  roadWork(view, cmd) {
    const r = this.road;
    const workers = view.units('peon').filter(p => this.role(p) === 'road');
    if (!r || !r.trees.length) { for (const p of workers) { this.roles.set(p.id, 'home'); } return; }
    r.trees = r.trees.filter(i => this.world.isTree(i));
    if (!r.trees.length) { this.roadT = -99; return; } // road open: plan again (the mine is reachable now)
    while (workers.length < 2) {
      const p = view.units('peon').find(u => u.job && u.job.kind === 'wood' && !u.inside && this.role(u) === 'home');
      if (!p) break;
      this.roles.set(p.id, 'road'); workers.push(p);
    }
    for (const p of workers) {
      if (!cmd.canAct) break;
      const tree = r.trees[0];
      if (p.job && p.job.kind === 'wood' && p.job.anchor === tree) continue;
      cmd.chopWood(p, tree);
    }
    this.state += ` · cutting a road to a mine (${r.trees.length} trees)`;
  }

  // ----- attack waves -----
  offense(view, cmd) {
    const L = this.L, army = this.army(view), now = this.world.time, f = this.force;
    const attackers = army.filter(u => this.role(u) === 'attack');
    const home = army.filter(u => this.role(u) === 'home');
    if (f.state === 'idle') {
      if (now < L.firstAttack) { this.state = `building up (attack in ${Math.ceil(L.firstAttack - now)} s)`; return; }
      const ready = home.length - L.armyReserve;
      const myPower = home.slice(0, Math.max(0, ready)).reduce((s, u) => s + combatPower(u), 0);
      const known = this.enemyArmyEstimate(view);
      if (ready < this.waveSize || (L.margin && myPower < known * L.margin)) { this.state = `gathering army (${Math.max(0, ready)}/${this.waveSize})`; return; }
      // launch: the strongest units go, a few stay home
      const go = home.sort((a, b) => combatPower(b) - combatPower(a)).slice(0, ready);
      for (const u of go) this.roles.set(u.id, 'attack');
      this.wave++; this.waveSize = Math.min(L.waveMax, this.waveSize + L.waveGrow);
      Object.assign(f, { state: L.regroup ? 'gather' : 'march', since: now, target: null });
      f.goal = this.stagingPoint(view);
      for (const u of go) { if (!cmd.canAct) break; cmd.move(u, f.goal[0], f.goal[1]); }
      return;
    }
    if (!attackers.length) { f.state = 'idle'; f.target = null; return; }
    // reinforcements: units trained meanwhile join the wave (a few stay home)
    const spare = home.filter(u => !u.attackTarget).slice(L.armyReserve);
    if (spare.length >= Math.max(3, L.waveMin >> 1)) {
      const [ax, ay] = this.centroid(attackers);
      for (const u of spare) { this.roles.set(u.id, 'attack'); if (cmd.canAct) cmd.attackMove(u, ax / TILE | 0, ay / TILE | 0); }
    }
    const [cx, cy] = this.centroid(attackers), tx = cx / TILE, ty = cy / TILE;
    // retreat when clearly outnumbered
    const ourP = attackers.reduce((s, u) => s + combatPower(u), 0), theirP = this.enemyPowerNear(view, cx, cy, 9);
    if (L.retreat && theirP > 0 && ourP < theirP * L.retreat) { this.callBack(view, cmd); this.state = `wave ${this.wave} retreats`; return; }

    if (f.state === 'gather') { // wait until the group is together (or 20 s)
      const spread = Math.max(...attackers.map(u => Math.hypot(u.x - cx, u.y - cy) / TILE));
      this.state = `wave ${this.wave} gathering`;
      if (spread < 5 || now - f.since > 20) { f.state = 'march'; f.target = null; }
      else return;
    }
    // choose / refresh the target
    if (!f.target || !f.target.targetable) f.target = this.chooseTarget(view, attackers, cx, cy);
    // without a target: keep the current exploring goal until reached, then pick another
    if (!f.target && (!f.explore || Math.hypot(f.explore[0] - tx, f.explore[1] - ty) < 4 || now - (f.exploreT || 0) > 45)) {
      f.explore = this.exploreGoal(view, tx, ty); f.exploreT = now;
    }
    const goal = f.target ? [f.target.cx / TILE | 0, f.target.cy / TILE | 0] : f.explore;
    if (!goal) { this.state = `wave ${this.wave}: nothing found`; this.callBack(view, cmd); return; }
    this.state = `wave ${this.wave} (${attackers.length}) → ${f.target ? f.target.name : 'exploring'}`;
    // keep the group together on the way
    const spread = Math.max(...attackers.map(u => Math.hypot(u.x - cx, u.y - cy) / TILE));
    const regroup = L.regroup && spread > 9 && theirP === 0;
    for (const u of attackers) {
      if (!cmd.canAct) break;
      if (u.attackTarget || u.healTarget) continue;
      if (regroup) { if (Math.hypot(u.x - cx, u.y - cy) / TILE > 4 && !u.moving) cmd.attackMove(u, tx | 0, ty | 0); continue; }
      if (u.moving && u.attackMove >= 0 && Math.abs(u.attackMove % this.world.W - goal[0]) + Math.abs((u.attackMove / this.world.W | 0) - goal[1]) < 3) continue;
      if (f.target && view.dist(u, f.target) < 7) cmd.attack(u, f.target);
      else cmd.attackMove(u, goal[0], goal[1]);
    }
  }
  // how strong the enemy army is believed to be (what is in sight now)
  enemyArmyEstimate(view) { return view.enemyUnits().reduce((s, e) => s + combatPower(e), 0); }
  // what to attack: economy and production first, towers only when strong enough
  chooseTarget(view, attackers, cx, cy) {
    const ourP = attackers.reduce((s, u) => s + combatPower(u), 0);
    const value = { townhall: 7, keep: 7, stables: 5, blacksmith: 4, barracks: 6, farm: 5, lumbermill: 4, scouttower: 3, guardtower: 3, cannontower: 3 };
    let best = null, bs = -Infinity;
    for (const b of view.enemyBuildings()) {
      let s = (value[b.type] || 2) - Math.hypot(b.cx - cx, b.cy - cy) / TILE / 6;
      const guard = this.enemyPowerNear(view, b.cx, b.cy, 7);
      if (guard > ourP * 0.8) s -= 6; // too well defended for now
      if (this.level === 'hard' && b.def.hall) s += 1; // cut the economy
      if (s > bs) { bs = s; best = b; }
    }
    return best;
  }
  exploreGoal(view, tx, ty) {
    if (this.k.lastHit && this.world.time - this.k.lastHit.t < 60) return [this.k.lastHit.x / TILE | 0, this.k.lastHit.y / TILE | 0];
    const g = (this.scoutGoals || []).find(p => !view.explored(p[0], p[1]));
    if (g) return g;
    // everything explored: hunt in the area not seen for the longest time (closer ones first)
    const k = this.k, W = this.world.W, H = this.world.H, now = this.world.time;
    let best = null, bs = -Infinity;
    for (let cy = 0; cy < k.ch; cy++) for (let cx = 0; cx < k.cw; cx++) {
      const x = Math.min(W - 2, cx * 8 + 4), y = Math.min(H - 2, cy * 8 + 4);
      if (!this.k.walkKnown(y * W + x) && !this.k.walkKnown((y + 1) * W + x)) continue;
      const s = Math.min(300, now - k.seenAt[cy * k.cw + cx]) - Math.hypot(x - tx, y - ty) * 2;
      if (s > bs) { bs = s; best = [x, y]; }
    }
    return best;
  }
  stagingPoint(view) {
    const dir = this.enemyDirection(view) || [this.world.W / 2, this.world.H / 2];
    const [hx, hy] = this.home, dx = dir[0] - hx, dy = dir[1] - hy, d = Math.hypot(dx, dy) || 1;
    return [Math.round(hx + dx / d * 7), Math.round(hy + dy / d * 7)].map((v, i) => Math.max(1, Math.min((i ? this.world.H : this.world.W) - 2, v)));
  }
  callBack(view, cmd) {
    const [hx, hy] = this.home;
    for (const u of this.army(view)) if (this.role(u) === 'attack') {
      this.roles.set(u.id, 'home');
      if (cmd.canAct) cmd.move(u, Math.round(hx + 2), Math.round(hy + 3));
    }
    this.force.state = 'idle'; this.force.target = null;
  }

  report(view, threats) {
    const f = view.food();
    this.debug = `${this.L.name} · ${view.units('peon').length}/${this.peonTarget || '?'} peasants · ${view.units('footman').length} footmen · ${view.units('archer').length} archers · ${view.units('knight').length} knights · ` +
      `${view.gold} gold / ${view.wood} lumber · food ${f.used}/${f.supply} · knows ${this.k.known.size} enemy buildings — ${this.state}`;
  }

  // save / load: plain data only (units and buildings are referenced by id)
  save() {
    let ex = ''; // explored map, run-length encoded
    const a = this.k.explored; let v = a[0], n = 0;
    for (let i = 0; i <= a.length; i++) { if (i < a.length && a[i] === v) n++; else { ex += v + ':' + n + ','; v = a[i]; n = 1; } }
    return { level: this.level, wave: this.wave, waveSize: this.waveSize, roles: [...this.roles], scoutGoals: this.scoutGoals, home: this.home,
      force: { state: this.force.state, goal: this.force.goal, since: this.force.since }, known: [...this.k.known.keys()], explored: ex, started: this.started };
  }
  load(d, unitById, buildingById) {
    if (!d) return;
    Object.assign(this, { wave: d.wave || 0, waveSize: d.waveSize || this.L.waveMin, scoutGoals: d.scoutGoals || null, home: d.home, started: !!d.started });
    this.roles = new Map(d.roles || []);
    if (d.force) Object.assign(this.force, d.force);
    if (d.explored) { let i = 0; for (const part of d.explored.split(',')) { if (!part) continue; const [v, n] = part.split(':').map(Number); this.k.explored.fill(v, i, i + n); i += n; } }
    for (const id of d.known || []) { const b = buildingById && buildingById(id); if (b) this.k.known.set(id, { b, type: b.type, x: b.cx, y: b.cy, last: 0 }); }
  }
}
// ---------------------------------------------------------------------------------------------
// HardcoreAI: plays like a determined human player
//  - reads the map: main road to the enemy, a second road around it, the choke point in front of its base
//  - keeps a defence squad on that choke point (and its towers behind it)
//  - expands to new mines before its own runs dry
//  - adapts its army to what it has seen of the enemy, and researches upgrades early
//  - attacks with big waves (by the main road or around it when that road is guarded)
//    and keeps up the pressure with small raids against the enemy peasants, hit and run
// ---------------------------------------------------------------------------------------------
class HardcoreAI extends StrategicAI {
  constructor(world, player, opts = {}) {
    super(world, player, { ...opts, level: 'hardcore' });
    this.level = 'hardcore';
    this.baseL = opts.L || AI_LEVELS.hardcore; // a strategy (StrategyAI) brings its own settings
    this.L = this.baseL; this.interval = this.L.interval;
    this.map = null; this.mapT = -99;
    this.seenTypes = new Map();   // enemy unit id -> { type, t } (what their army is made of)
    this.raid = { state: 'idle', ids: [], target: null, t: 0, next: 0 };
  }

  think(view, cmd) {
    if (!this.started) this.init(view);
    if (this.world.time - this.mapT > 25) { this.analyzeMap(view); this.mapT = this.world.time; }
    for (const e of view.enemyUnits()) this.seenTypes.set(e.id, { type: e.type, t: this.world.time });
    this.L = { ...this.baseL, mix: this.baseL.adapt === 0 ? this.baseL.mix : this.counterMix(view) };
    super.think(view, cmd);
    this.defenceSquad(view, cmd);
    this.raids(view, cmd);
    this.retreatWounded(view, cmd);
  }

  // ----- map analysis: roads and choke point (Dijkstra on the walkable tiles) -----
  distanceField(sources, penalty) {
    const w = this.world, W = w.W, H = w.H, n = W * H, dist = new Float32Array(n).fill(Infinity), from = new Int32Array(n).fill(-1);
    const heap = new Heap();
    for (const i of sources) { dist[i] = 0; heap.push(i, 0); }
    while (heap.size) {
      const i = heap.pop(), x = i % W, y = (i / W) | 0, d0 = dist[i];
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx, K = this.k; if (!K.walkKnown(j) && !w.bAt[j]) continue; // the AI only knows explored ground
        if (dx && dy && (!K.walkKnown(y * W + nx) || !K.walkKnown(ny * W + x))) continue;
        const c = d0 + (dx && dy ? 1.41 : 1) + (penalty ? penalty[j] : 0);
        if (c < dist[j]) { dist[j] = c; from[j] = i; heap.push(j, c); }
      }
    }
    return { dist, from };
  }
  tileOfB(b) { return Math.floor(b.cy / TILE) * this.world.W + Math.floor(b.cx / TILE); }
  enemyGoalTile(view) {
    const W = this.world.W, eh = view.enemyBuildings().find(b => b.def.hall) || view.enemyBuildings()[0];
    if (eh) return this.tileOfB(eh);
    const g = this.scoutGoals && this.scoutGoals[0];
    return g ? g[1] * W + g[0] : null;
  }
  analyzeMap(view) {
    const w = this.world, W = w.W, hall = view.halls()[0];
    const goal = this.enemyGoalTile(view);
    if (!hall || goal === null) return;
    const home = this.tileOfB(hall);
    const f1 = this.distanceField([goal]);
    const road = []; for (let i = home, k = 0; i >= 0 && k < W * W; i = f1.from[i], k++) road.push(i);
    if (road.length < 3) return;
    // second road: same search, but the tiles near the main road cost a lot
    const pen = new Float32Array(W * w.H);
    for (const i of road) { const x = i % W, y = (i / W) | 0;
      for (let yy = y - 4; yy <= y + 4; yy++) for (let xx = x - 4; xx <= x + 4; xx++) if (xx >= 0 && yy >= 0 && xx < W && yy < w.H) pen[yy * W + xx] = Math.max(pen[yy * W + xx], 8 - Math.hypot(xx - x, yy - y)); }
    // (the start and the end are shared by both roads)
    const fAlt = this.distanceField([goal], pen);
    const alt = []; for (let i = home, k = 0; i >= 0 && k < W * W; i = fAlt.from[i], k++) alt.push(i);
    const overlap = alt.filter(i => pen[i] > 4).length / alt.length;
    // choke point: on the main road, 7 to 16 tiles from home, where the passage is narrowest
    let choke = null, best = Infinity;
    for (let k = 7; k < Math.min(17, road.length - 4); k++) {
      const i = road[k], x = i % W, y = (i / W) | 0;
      let open = 0; for (let yy = y - 3; yy <= y + 3; yy++) for (let xx = x - 3; xx <= x + 3; xx++) if (xx >= 0 && yy >= 0 && xx < W && yy < w.H && this.k.walkKnown(yy * W + xx)) open++;
      if (open < best) { best = open; choke = i; }
    }
    const wp = (list, f) => { const i = list[Math.min(list.length - 1, Math.floor(list.length * f))]; return [i % W, (i / W) | 0]; };
    this.map = {
      road, alt, altUseful: overlap < 0.5 && alt.length < road.length * 1.8,
      choke: choke !== null ? [choke % W, (choke / W) | 0] : wp(road, 0.25),
      altWaypoints: [wp(alt, 0.35), wp(alt, 0.7)], roadWaypoints: [wp(road, 0.5)],
    };
  }
  stagingPoint(view) { return this.map ? this.map.choke : super.stagingPoint(view); }
  enemyDirection(view, hall) { return this.map ? this.map.choke : super.enemyDirection(view, hall); }

  // memory of the enemy army seen in the last 150 s, plus the towers we know of
  enemyArmyEstimate(view) {
    const typical = { footman: 540, archer: 470, knight: 1080 }, now = this.world.time;
    let p = 0;
    for (const [, s] of this.seenTypes) if (now - s.t < 150) p += typical[s.type] || 0;
    for (const b of view.enemyBuildings()) p += combatPower(b);
    return Math.max(p, super.enemyArmyEstimate(view));
  }
  // ----- army composition: answer what the enemy fields -----
  counterMix(view) {
    const now = this.world.time, c = { footman: 0, archer: 0, knight: 0, peon: 0 };
    for (const [id, s] of this.seenTypes) { if (now - s.t > 150) { this.seenTypes.delete(id); continue; } if (s.type in c) c[s.type]++; }
    const tot = c.footman + c.archer + c.knight;
    const mix = { ...this.baseL.mix };
    if (tot >= 3) {
      if (c.archer / tot > 0.35) { mix.knight += 2; mix.footman += 1; mix.archer -= 1; } // close the gap fast against archers
      if (c.knight / tot > 0.3) { mix.footman += 2; mix.archer += 1; }                  // cheap tanks + damage behind
      if (c.footman / tot > 0.5) { mix.archer += 2; }                                    // ranged behind a wall
    }
    if (view.enemyBuildings().some(b => b.def.attack)) mix.footman += 1;                  // towers: something to soak the arrows
    return mix;
  }

  // ----- defence squad on the choke point -----
  defenceSquad(view, cmd) {
    if (!this.map) return;
    const army = this.army(view).filter(u => this.role(u) !== 'raid' && this.role(u) !== 'scout');
    const L = this.baseL, share = L.defenceShare ?? 0.2, cap = L.defenceMax ?? 3;
    const want = Math.min(cap, Math.max(Math.min(2, cap), Math.round(army.length * share))); // a small squad: most of the army stays together
    let squad = army.filter(u => this.role(u) === 'defence');
    for (const u of army) {
      if (squad.length >= want) break;
      if (this.role(u) === 'home') { this.roles.set(u.id, 'defence'); squad.push(u); }
    }
    while (squad.length > want + 1) { this.roles.set(squad.pop().id, 'home'); }
    const [cx, cy] = this.map.choke;
    for (const u of squad) {
      if (!cmd.canAct) break;
      if (u.attackTarget || u.moving || u.casting || u.healTarget) continue;
      if (Math.hypot(u.tx - cx, u.ty - cy) > 3) cmd.attackMove(u, cx, cy);
    }
    // the rest of the army waits behind the squad, not in front of the town hall
    const [sx, sy] = this.map.choke, [hx, hy] = this.home;
    const px = Math.round(hx + (sx - hx) * 0.6), py = Math.round(hy + (sy - hy) * 0.6);
    for (const u of army) {
      if (!cmd.canAct) break;
      if (this.role(u) !== 'home' || u.attackTarget || u.moving || u.casting) continue;
      if (Math.hypot(u.tx - px, u.ty - py) > 4) cmd.move(u, px, py);
    }
  }
  // threats: also anything at the choke point
  threats(view) {
    const t = super.threats(view);
    if (!this.map) return t;
    const [cx, cy] = this.map.choke;
    for (const e of view.enemyUnits()) if (!t.includes(e) && Math.hypot(e.tx - cx, e.ty - cy) < 7) t.push(e);
    return t;
  }
  // only the units that are not raiding / defending take part in the waves
  army(view) { return view.units().filter(u => !u.def.worker); }
  offense(view, cmd) {
    // waves use the main army only: hide the squads while the base class works
    const keep = new Map(this.roles);
    for (const [id, r] of keep) if (r === 'defence' || r === 'raid') this.roles.set(id, '_' + r);
    // route: around the main road when it is guarded by towers
    const f = this.force;
    if (f.state === 'march' && !f.route && this.map) {
      const towersOnRoad = view.enemyBuildings().filter(b => b.def.attack && this.map.road.some(i => Math.hypot((i % this.world.W) * TILE - b.cx, ((i / this.world.W) | 0) * TILE - b.cy) < 8 * TILE)).length;
      f.route = (towersOnRoad > 0 || Math.random() < (this.baseL.flank ?? 0.35)) && this.map.altUseful ? [...this.map.altWaypoints] : [];
      if (f.route.length) this.state = 'flanking';
    }
    if (f.state === 'march' && f.route && f.route.length) {
      const att = this.army(view).filter(u => this.role(u) === 'attack');
      if (att.length) {
        const [cx, cy] = this.centroid(att), wp = f.route[0];
        if (!f.routeT) f.routeT = this.world.time;
        if (Math.hypot(cx / TILE - wp[0], cy / TILE - wp[1]) < 4 || this.world.time - f.routeT > 30 || att.every(u => !u.moving && !u.attackTarget && this.world.time - f.routeT > 6)) { f.route.shift(); f.routeT = this.world.time; }
        else {
          for (const u of att) { if (!cmd.canAct) break; if (!u.attackTarget && !u.moving) cmd.attackMove(u, wp[0], wp[1]); }
          this.state = `wave ${this.wave} (${att.length}) going round by the side road`;
          this.restoreRoles(keep); return;
        }
      }
    }
    super.offense(view, cmd);
    if (f.state === 'idle') { f.route = null; f.routeT = 0; }
    this.restoreRoles(keep);
  }
  restoreRoles(keep) { for (const [id, r] of this.roles) if (r[0] === '_') this.roles.set(id, r.slice(1)); }

  // ----- raids: 2-3 fast units hit the enemy peasants and run away -----
  raids(view, cmd) {
    const R = this.raid, now = this.world.time;
    const units = R.ids.map(id => this.world.units.find(u => u.id === id && u.alive)).filter(Boolean);
    R.ids = units.map(u => u.id);
    if (R.state === 'idle') {
      const L = this.baseL;
      if ((L.raidSize ?? 3) <= 0 || now < Math.max(L.raidStart ?? 240, R.next) || !this.map) return;
      const home = this.army(view).filter(u => this.role(u) === 'home' && !u.attackTarget)
        .sort((a, b) => (b.type === 'knight') - (a.type === 'knight') || combatPower(b) - combatPower(a));
      if (home.length < (L.raidMinArmy ?? 6) || this.force.state !== 'idle' && this.army(view).length < 10) return;
      const go = home.slice(0, Math.max(1, (L.raidSize ?? 3) - (home[0].type === 'knight' ? 1 : 0)));
      // where their peasants work: a known enemy hall (or mine next to it)
      const eh = view.enemyBuildings().filter(b => b.def.hall);
      if (!eh.length) return;
      R.target = eh[Math.floor(Math.random() * eh.length)];
      R.ids = go.map(u => u.id); for (const u of go) this.roles.set(u.id, 'raid');
      R.state = 'go'; R.t = now; R.route = this.map.altUseful ? [...this.map.altWaypoints] : [];
      return;
    }
    if (!units.length) { R.state = 'idle'; R.next = now + (this.baseL.raidEvery ?? 75) * 1.2; return; }
    const [cx, cy] = this.centroid(units);
    const ourP = units.reduce((s, u) => s + combatPower(u), 0), theirP = this.enemyPowerNear(view, cx, cy, 7);
    const hurt = units.some(u => u.hp < u.maxHp * 0.4);
    if (R.state !== 'back' && (hurt || theirP > ourP * 0.8 || now - R.t > 120)) { // run
      R.state = 'back';
      const [px, py] = this.map.choke;
      for (const u of units) if (cmd.canAct) cmd.move(u, px, py);
      this.state = 'raid pulls back';
      return;
    }
    if (R.state === 'back') {
      if (units.every(u => !u.moving)) { for (const u of units) this.roles.set(u.id, 'home'); R.state = 'idle'; R.ids = []; R.next = now + (this.baseL.raidEvery ?? 75); }
      return;
    }
    if (R.route && R.route.length) { // sneak in by the side road
      const wp = R.route[0];
      if (!R.wpT) R.wpT = now;
      if (Math.hypot(cx / TILE - wp[0], cy / TILE - wp[1]) < 4 || now - R.wpT > 25) { R.route.shift(); R.wpT = now; }
      else { for (const u of units) if (cmd.canAct && !u.moving && !u.attackTarget) cmd.move(u, wp[0], wp[1]); return; }
    }
    // on site: peasants first, then whatever is close
    const peons = view.enemyUnits().filter(e => e.def.worker);
    for (const u of units) {
      if (!cmd.canAct) break;
      if (u.attackTarget && u.attackTarget.def && u.attackTarget.def.worker) continue;
      const p = view.nearest(u, peons);
      if (p && view.dist(u, p) < 10) cmd.attack(u, p);
      else if (!u.moving && !u.attackTarget && R.target && R.target.targetable) cmd.attackMove(u, R.target.tx + 1, R.target.ty + 1);
    }
    this.state = `raid on ${R.target ? R.target.name : '?'}`;
  }

  // ----- badly hurt units step back next to a knight with mana (or to the choke point) -----
  retreatWounded(view, cmd) {
    if (!this.map) return;
    const healers = view.units('knight').filter(k => k.canHeal && k.canHeal() && k.mana >= 30);
    for (const u of this.army(view)) {
      if (!cmd.canAct) break;
      if (this.role(u) === 'raid' || u.def.spells || u.hp > u.maxHp * (this.baseL.fleeHp ?? 0.3) || u._fleeUntil > this.world.time) continue;
      const k = view.nearest(u, healers);
      if (!k && this.role(u) === 'defence') continue;
      const dest = k ? [k.tx, k.ty] : this.map.choke;
      if (cmd.move(u, dest[0], dest[1]) === true) u._fleeUntil = this.world.time + 8;
    }
  }

  save() { const d = super.save(); d.level = 'hardcore'; d.raid = { state: 'idle', next: this.raid.next }; return d; }
}

// ---------------------------------------------------------------------------------------------
// Strategies found by the optimizer (optimizer.html): a list of "genes" on top of the Hardcore AI.
// A strategy is plain JSON: { name, genes: { key: value }, meta: { fitness, games, ... } }
// ---------------------------------------------------------------------------------------------
const GENES = [
  // economy
  { key: 'peonsPerMine', group: 'Economy', min: 3, max: 8, int: true, def: 5, help: 'gold workers per mine' },
  { key: 'peons', group: 'Economy', min: 6, max: 24, int: true, def: 16, help: 'peasant target (first hall)' },
  { key: 'peonMargin', group: 'Economy', min: 2, max: 16, int: true, def: 8, help: 'max peasants above the army size' },
  { key: 'expandPeons', group: 'Economy', min: 6, max: 18, int: true, def: 10, help: 'peasants before an early expansion' },
  { key: 'expandArmy', group: 'Economy', min: 0, max: 12, int: true, def: 5, help: 'army before an early expansion' },
  // buildings and research
  { key: 'barracksAt', group: 'Build', min: 3, max: 8, int: true, def: 4, help: 'peasants before the first barracks' },
  { key: 'secondBarracksAt', group: 'Build', min: 5, max: 16, int: true, def: 8, help: 'peasants before the second barracks' },
  { key: 'barracks', group: 'Build', min: 1, max: 4, int: true, def: 3, help: 'max barracks' },
  { key: 'towers', group: 'Build', min: 0, max: 3, int: true, def: 2, help: 'defensive towers' },
  { key: 'keepAt', group: 'Build', min: 1400, max: 4000, int: true, def: 2100, help: 'gold before the keep' },
  { key: 'upgradeReserve', group: 'Build', min: 0, max: 2000, int: true, def: 800, help: 'gold kept on top of an upgrade price' },
  { key: 'upgradeArmy', group: 'Build', min: 0, max: 12, int: true, def: 4, help: 'army before researching upgrades' },
  // army
  { key: 'mixFootman', group: 'Army', min: 0, max: 6, int: true, def: 3, help: 'share of footmen' },
  { key: 'mixArcher', group: 'Army', min: 0, max: 6, int: true, def: 2, help: 'share of archers' },
  { key: 'mixKnight', group: 'Army', min: 0, max: 6, int: true, def: 2, help: 'share of knights' },
  { key: 'adapt', group: 'Army', min: 0, max: 1, int: true, def: 1, help: 'adapt the mix to the enemy army (0/1)' },
  // attack
  { key: 'firstAttack', group: 'Attack', min: 90, max: 600, int: true, def: 260, help: 'earliest first attack (s)' },
  { key: 'waveMin', group: 'Attack', min: 3, max: 16, int: true, def: 8, help: 'units in the first wave' },
  { key: 'waveGrow', group: 'Attack', min: 0, max: 8, int: true, def: 4, help: 'extra units per wave' },
  { key: 'waveMax', group: 'Attack', min: 6, max: 40, int: true, def: 26, help: 'max wave size' },
  { key: 'margin', group: 'Attack', min: 0, max: 2.5, def: 1.5, help: 'power needed over the estimated enemy' },
  { key: 'retreat', group: 'Attack', min: 0, max: 0.9, def: 0.55, help: 'retreat below this power ratio' },
  { key: 'flank', group: 'Attack', min: 0, max: 1, def: 0.35, help: 'chance to attack by the side road' },
  // defence and harassment
  { key: 'defenceShare', group: 'Defence', min: 0, max: 0.5, def: 0.2, help: 'share of the army on the choke point' },
  { key: 'defenceMax', group: 'Defence', min: 0, max: 8, int: true, def: 3, help: 'max defenders on the choke point' },
  { key: 'raidSize', group: 'Raids', min: 0, max: 5, int: true, def: 3, help: 'units per raid (0 = no raid)' },
  { key: 'raidStart', group: 'Raids', min: 90, max: 600, int: true, def: 240, help: 'first raid (s)' },
  { key: 'raidEvery', group: 'Raids', min: 30, max: 240, int: true, def: 75, help: 'pause between raids (s)' },
  { key: 'raidMinArmy', group: 'Raids', min: 3, max: 14, int: true, def: 6, help: 'army at home before a raid' },
  { key: 'fleeHp', group: 'Raids', min: 0, max: 0.6, def: 0.3, help: 'wounded units step back below this' },
];
const GENE_DEFAULTS = Object.fromEntries(GENES.map(g => [g.key, g.def]));
// keep a genome inside its bounds
function clampGenes(genes) {
  const out = {};
  for (const g of GENES) {
    let v = Number(genes && genes[g.key]); if (!Number.isFinite(v)) v = g.def;
    v = Math.max(g.min, Math.min(g.max, v)); out[g.key] = g.int ? Math.round(v) : Math.round(v * 1000) / 1000;
  }
  return out;
}
// genes -> the settings the AI code reads
function strategyLevel(genes) {
  const g = clampGenes(genes), base = AI_LEVELS.hardcore;
  const mix = { footman: g.mixFootman, archer: g.mixArcher, knight: g.mixKnight };
  if (!mix.footman && !mix.archer && !mix.knight) mix.footman = 1;
  return { ...base, ...g, name: 'Custom', mix, expandEarly: { peons: g.expandPeons, gold: 1300, army: g.expandArmy }, peonsBeforeArmy: Math.max(g.barracksAt + 2, 8) };
}
class StrategyAI extends HardcoreAI {
  constructor(world, player, opts = {}) {
    const strategy = opts.strategy || { name: 'Default', genes: GENE_DEFAULTS };
    super(world, player, { ...opts, L: strategyLevel(strategy.genes) });
    this.strategy = strategy;
  }
  report(view, threats) { super.report(view, threats); this.debug = `Custom "${this.strategy.name || '?'}" · ` + this.debug.replace(/^\w+ · /, ''); }
  save() { const d = super.save(); d.strategy = this.strategy; return d; }
}
// one place to create a computer player: { kind: 'ai', level } | { kind: 'passive' } | { kind: 'strategy', strategy } | { kind: 'none' }
function makeAI(world, player, spec = {}) {
  if (spec.kind === 'none') return null;
  if (spec.kind === 'passive') return new PassiveAI(world, player, {});
  if (spec.kind === 'strategy') return new StrategyAI(world, player, { strategy: spec.strategy });
  if (spec.level === 'hardcore') return new HardcoreAI(world, player, {});
  return new StrategicAI(world, player, { level: spec.level || 'medium' });
}

function view_queued(world, player, type) {
  let n = 0; for (const b of world.buildings) if (b.owner === player && b.queue) for (const t of b.queue) if (t === type) n++;
  return n;
}

// 'scripted' kept so that older saved games still load
const AI_TYPES = { ai: StrategicAI, hardcore: HardcoreAI, strategy: StrategyAI, scripted: StrategicAI, passive: PassiveAI };
