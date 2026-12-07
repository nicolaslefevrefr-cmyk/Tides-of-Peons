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
  halls() { return this.buildings('townhall', true); }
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
  findBuildSpot(type, near, builder, minD = 4, maxD = 10, toward = null) {
    const w = this.world, s = BUILDING_TYPES[type].size, out = [];
    const cx = near.cx / TILE, cy = near.cy / TILE;
    for (let y = Math.floor(cy - maxD); y <= cy + maxD; y++) for (let x = Math.floor(cx - maxD); x <= cx + maxD; x++) {
      const d = Math.hypot(x + s / 2 - cx, y + s / 2 - cy);
      if (d < minD || d > maxD) continue;
      if (!w.canPlace(type, x, y, builder)) continue;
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
function gatherIdlePeons(view, cmd, woodShare) {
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
    if (!view.isIdle(p) || !cmd.canAct) continue;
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
  if (view.wood > Math.max(1000, view.gold * 2) && mine2 && onWood > 1) {
    const p = peons.find(p => p.job && p.job.kind === 'wood' && !p.carry && !p.inside);
    if (p) cmd.harvestGold(p, mine2);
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
    lumbermill: 'early', towers: 2, research: true, expand: true, repair: true,
    firstAttack: 170, waveMin: 6, waveGrow: 3, waveMax: 22, margin: 1.3, micro: true, retreat: 0.5, regroup: true,
    mix: { footman: 3, archer: 3, knight: 2 }, scout: true, pullPeons: true, keepQueued: 1, armyReserve: 2,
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
    if (hall) this.k.reveal(hall.cx / TILE, hall.cy / TILE, 15); // our own surroundings (home mine included)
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
    const hall = view.halls()[0] || view.buildings('townhall')[0];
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
    if (!threats.length) this.offense(view, cmd);
    this.fights(view, cmd);
    this.report(view, threats);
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
    const target = Math.min(L.peons + (halls.length - 1) * L.peonsPerHall, 30);
    const food = view.food();
    // peasants first: one in training per hall at a time
    const waitBarracks = (peons.length >= L.barracksAt + 1 && !view.buildings('barracks').length && view.gold < 900) ||
      (view.buildings('barracks', true).length && this.army(view).length < 2 && peons.length >= L.barracksAt + 2 && view.gold < 700);
    for (const h of halls) {
      if (waitBarracks || peons.length + this.queued('peon') >= target) break;
      if (!h.queue.length && food.used < food.supply && view.canAfford(UNIT_TYPES.peon.cost)) cmd.train(h, 'peon');
    }
    // wood is needed for buildings (and archers, knights); gold for everything
    // gold pays for everything, wood mostly for buildings: keep wood around half of the gold
    const g = view.gold, w = view.wood;
    const share = w < 300 || (w < g * 0.4 && w < 1000) ? 0.4 : w > Math.max(800, g * 1.5) ? 0.08 : 0.25;
    gatherIdlePeons(view, cmd, share);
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
    if ((this.level !== 'easy' && L.mix.knight && built('blacksmith') && !has('stables') && view.gold > 1300) && this.tryBuild(view, cmd, 'stables', hall)) return;
    // upgrades when rich: swords, shields (blacksmith), arrows (lumber mill)
    if (this.level !== 'easy' && view.gold > 1500 && this.army(view).length >= 4) {
      for (const key of ['swords1', 'shields1', 'arrows1', 'swords2', 'shields2', 'arrows2']) {
        const R = RULES.research[key];
        if (this.world.hasResearched(this.player, key) || (R.after && !this.world.hasResearched(this.player, R.after))) continue;
        if (this.world.buildings.some(b => b.owner === this.player && b.researching && b.researching.key === key)) continue;
        const b = view.buildings(R.at, true).find(b => !b.researching && !b.queue.length);
        if (b && view.gold > R.gold + 800 && view.wood >= R.wood) { cmd.research(b, key); break; }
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
    if (L.expand && !planned('townhall') && view.buildings('townhall').length < 3) {
      const homeMines = view.reachableMines(hall).filter(m => view.dist(m, hall) < 12);
      const left = homeMines.reduce((s, m) => s + m.gold, 0);
      const early = this.level === 'hard' && peons.length >= 12 && view.gold > 1600;
      if ((left < 6000 || early) && view.canAfford(BUILDING_TYPES.townhall.cost)) {
        const halls = view.buildings('townhall');
        const free = view.mines().filter(m => halls.every(h => view.dist(h, m) > 12) && this.enemyPowerNear(view, m.cx, m.cy, 10) === 0)
          .filter(m => view.reachableMines(hall).includes(m));
        const m = view.nearest(hall, free);
        if (m) this.tryBuild(view, cmd, 'townhall', m, null, 4, 7);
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
    const foundBase = view.enemyBuildings().some(b => b.type === 'townhall');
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

  // ----- attack waves -----
  offense(view, cmd) {
    const L = this.L, army = this.army(view), now = this.world.time, f = this.force;
    const attackers = army.filter(u => this.role(u) === 'attack');
    const home = army.filter(u => this.role(u) === 'home');
    if (f.state === 'idle') {
      if (now < L.firstAttack) { this.state = `building up (attack in ${Math.ceil(L.firstAttack - now)} s)`; return; }
      const ready = home.length - L.armyReserve;
      const myPower = home.slice(0, Math.max(0, ready)).reduce((s, u) => s + combatPower(u), 0);
      const known = view.enemyUnits().reduce((s, e) => s + combatPower(e), 0);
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
  // what to attack: economy and production first, towers only when strong enough
  chooseTarget(view, attackers, cx, cy) {
    const ourP = attackers.reduce((s, u) => s + combatPower(u), 0);
    const value = { townhall: 7, barracks: 6, farm: 5, lumbermill: 4, scouttower: 3, guardtower: 3, cannontower: 3 };
    let best = null, bs = -Infinity;
    for (const b of view.enemyBuildings()) {
      let s = (value[b.type] || 2) - Math.hypot(b.cx - cx, b.cy - cy) / TILE / 6;
      const guard = this.enemyPowerNear(view, b.cx, b.cy, 7);
      if (guard > ourP * 0.8) s -= 6; // too well defended for now
      if (this.level === 'hard' && b.type === 'townhall') s += 1; // cut the economy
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
      if (!this.world.walk[y * W + x] && !this.world.walk[(y + 1) * W + x]) continue;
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
    this.debug = `${this.L.name} · ${view.units('peon').length} peasants · ${view.units('footman').length} footmen · ${view.units('archer').length} archers · ${view.units('knight').length} knights · ` +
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
function view_queued(world, player, type) {
  let n = 0; for (const b of world.buildings) if (b.owner === player && b.queue) for (const t of b.queue) if (t === type) n++;
  return n;
}

// 'scripted' kept so that older saved games still load
const AI_TYPES = { ai: StrategicAI, scripted: StrategicAI, passive: PassiveAI };
