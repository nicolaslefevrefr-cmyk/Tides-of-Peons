// Computer players.
//
// An AI only talks to the game through two objects, so any strategy (scripted, utility-based,
// planner, learned policy...) can be plugged in without touching the engine:
//   - PlayerView : read-only questions about the world from one player's point of view
//   - Commands   : the orders a player may give, with exactly the same rules as the human UI
//                  (ownership, costs, valid placement). Every call returns true or an error string.
// A strategy extends AIController and implements think(view, cmd, dt), called a few times
// per second. ScriptedAI below is a first baseline built on these three pieces.

class PlayerView {
  constructor(world, player) { this.world = world; this.player = player; }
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
  isIdle(u) { return u.alive && !u.inside && !u.busy && !(u.job) && u.attackMove < 0; }
  // other players — the AI is not limited by the fog of war yet (it sees the whole map)
  enemyUnits() { return this.world.units.filter(u => u.targetable && this.player.hostile(u.owner)); }
  enemyBuildings() { return this.world.buildings.filter(b => b.targetable && this.player.hostile(b.owner)); }
  mines() { return this.world.buildings.filter(b => b.type === 'mine' && b.gold > 0); }
  // mines our workers can walk to from the town hall (forest mines need cutting first)
  reachableMines(from) {
    const w = this.world, ring = from && w.ringTile(from);
    const c0 = ring !== undefined && ring !== null ? w.comp[ring] : -1;
    return this.mines().filter(m => w.mineReachable(m, c0));
  }
  // helpers
  pos(e) { return e instanceof Unit ? [e.x, e.y] : [e.cx, e.cy]; }
  dist(a, b) { const [ax, ay] = this.pos(a), [bx, by] = this.pos(b); return Math.hypot(ax - bx, ay - by) / TILE; }
  nearest(from, list) { let best = null, bd = Infinity; for (const e of list) { const d = this.dist(from, e); if (d < bd) { bd = d; best = e; } } return best; }
  canAfford(cost) { return this.gold >= (cost.gold || 0) && this.wood >= (cost.wood || 0); }
  // a valid spot for `type` between minD and maxD tiles from building `near`, reachable by `builder`
  findBuildSpot(type, near, builder, minD = 4, maxD = 10) {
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
      if (ring) out.push([x, y, d]);
    }
    out.sort((a, b) => a[2] - b[2]);
    return out.length ? out[Math.floor(Math.random() * Math.min(4, out.length))] : null;
  }
  treeNear(x, y, peon) { return this.world.findTreeNear(Math.floor(x / TILE), Math.floor(y / TILE), this.world.comp[peon.tile]); }
}

class Commands {
  constructor(world, player) { this.world = world; this.player = player; }
  mine(e) { return e && e.owner === this.player; }
  move(u, tx, ty) { return this.mine(u) ? u.orderMove(tx, ty) : 'not yours'; }
  stop(u) { if (!this.mine(u)) return 'not yours'; u.stop(); return true; }
  attack(u, target) { return this.mine(u) ? u.orderAttack(target) : 'not yours'; }
  upgrade(b, to) { return this.mine(b) ? this.world.upgrade(b, this.player, to) : 'not yours'; }
  attackMove(u, tx, ty) { return this.mine(u) ? u.orderAttackMove(tx, ty) : 'not yours'; }
  harvestGold(peon, mine) { return this.mine(peon) && peon.def.worker ? peon.orderHarvest(mine) : 'not a worker'; }
  chopWood(peon, tree) { return this.mine(peon) && peon.def.worker ? peon.orderChop(tree) : 'not a worker'; }
  build(peon, type, tx, ty) { return this.mine(peon) ? this.world.orderBuild(peon, type, tx, ty) : 'not yours'; }
  train(building, type) { return this.mine(building) ? this.world.train(building, this.player, type) : 'not yours'; }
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

// share idle workers between gold and wood (woodShare = wanted fraction on wood)
function gatherIdlePeons(view, cmd, woodShare) {
  if (woodShare === undefined) woodShare = view.wood > 1200 ? 0.1 : view.wood < 400 ? 0.5 : 0.3;
  const hall = view.halls()[0];
  if (!hall) return;
  const peons = view.units('peon');
  const onWood = peons.filter(p => p.job && p.job.kind === 'wood').length;
  const onGold = peons.filter(p => p.job && p.job.kind === 'gold').length;
  for (const p of peons) {
    if (!view.isIdle(p)) continue;
    const wantWood = onWood < (onWood + onGold + 1) * woodShare;
    const mine = view.nearest(hall, view.reachableMines(hall));
    if (!wantWood && mine && cmd.harvestGold(p, mine) === true) continue;
    const tree = view.treeNear(hall.cx, hall.cy, p);
    if (tree >= 0) cmd.chopWood(p, tree);
    else if (mine) cmd.harvestGold(p, mine);
  }
  // rebalance busy workers when one resource piles up
  const mine2 = view.nearest(hall, view.reachableMines(hall));
  if (view.wood > 1500 && mine2) {
    const p = peons.find(p => p.job && p.job.kind === 'wood' && !p.carry && !p.inside);
    if (p) cmd.harvestGold(p, mine2);
  } else if (view.gold > 3000 && view.wood < 300) {
    const p = peons.find(p => p.job && p.job.kind === 'gold' && !p.carry && !p.inside);
    const tree = p && view.treeNear(hall.cx, hall.cy, p);
    if (p && tree >= 0) cmd.chopWood(p, tree);
  }
}

// Baseline strategy: economy -> barracks -> footmen -> attack waves, defends its base.
class ScriptedAI extends AIController {
  constructor(world, player, opts) {
    super(world, player, opts);
    this.wave = 0; this.waveSize = opts.firstWave ?? 3;
    this.firstAttackTime = opts.firstAttackTime ?? 180; // seconds of peace before the first wave
    this.attackers = new Set();
    this.state = 'economy';
  }
  think(view, cmd) {
    const hall = view.halls()[0];
    const peons = view.units('peon'), army = view.units().filter(u => !u.def.worker);

    // 1. economy
    gatherIdlePeons(view, cmd);
    if (hall && peons.length < (this.opts.maxPeons ?? 8) && !hall.queue.length && view.canAfford(UNIT_TYPES.peon.cost)) cmd.train(hall, 'peon');

    // 2. buildings: farms before running out of food, one barracks, a second one when rich
    const food = view.food(), farmsBuilding = view.buildings('farm').filter(b => !b.built).length;
    const barracks = view.buildings('barracks');
    const wantBarracks = barracks.length === 0 || (barracks.length < 2 && view.gold > 2200);
    if (hall && food.supply - food.used <= 2 && !farmsBuilding && view.canAfford(BUILDING_TYPES.farm.cost)) this.tryBuild(view, cmd, 'farm', hall);
    else if (hall && wantBarracks && view.canAfford(BUILDING_TYPES.barracks.cost)) this.tryBuild(view, cmd, 'barracks', hall);
    else if (hall && barracks.length && !view.buildings('lumbermill').length && view.canAfford(BUILDING_TYPES.lumbermill.cost)) this.tryBuild(view, cmd, 'lumbermill', hall);
    // one defensive tower once the base is running and rich enough, then upgraded to a guard tower
    else if (hall && view.buildings('lumbermill').length && !view.buildings().some(b => /tower/.test(b.type)) && view.gold > 1800 &&
      view.canAfford(BUILDING_TYPES.scouttower.cost)) this.tryBuild(view, cmd, 'scouttower', hall);
    for (const t of view.buildings('scouttower', true))
      if (!t.upgrading && view.gold > 1400 && view.canAfford(BUILDING_TYPES.guardtower.cost)) cmd.upgrade(t, 'guardtower');

    // 3. army
    for (const b of view.buildings('barracks', true))
      if (!b.queue.length) { // roughly 2 footmen for 1 archer
        const canArcher = this.world.hasBuilt(this.player, 'lumbermill');
        let type = canArcher && view.units('archer').length * 2 < view.units('footman').length ? 'archer' : 'footman';
        // a knight now and then once the economy is running
        if (view.gold > 1600 && view.units('knight').length * 3 < view.units('footman').length && view.canAfford(UNIT_TYPES.knight.cost)) type = 'knight';
        if (view.canAfford(UNIT_TYPES[type].cost) && view.gold >= UNIT_TYPES[type].cost.gold + (peons.length < 5 ? 400 : 0)) cmd.train(b, type);
      }

    // 4. defence: enemies close to our buildings
    const base = view.buildings();
    const threats = view.enemyUnits().filter(e => base.some(b => view.dist(e, b) < 11));
    if (threats.length) {
      this.state = `defending (${threats.length} intruders)`;
      for (const u of army) if (!u.attackTarget) cmd.attack(u, view.nearest(u, threats));
      return this.report(view);
    }

    // 5. attack waves
    for (const u of [...this.attackers]) if (!u.alive) this.attackers.delete(u);
    const home = army.filter(u => !this.attackers.has(u));
    if (home.length >= this.waveSize && view.time >= this.firstAttackTime) {
      home.slice(0, this.waveSize).forEach(u => this.attackers.add(u)); // the rest stays home to defend
      this.wave++; this.waveSize = Math.min(10, this.waveSize + 2);
    }
    if (this.attackers.size) {
      const goal = view.nearest(hall || [...this.attackers][0], view.enemyBuildings()) || view.nearest([...this.attackers][0], view.enemyUnits());
      this.state = goal ? `wave ${this.wave} → ${goal.name}` : 'victory?';
      if (goal) for (const u of this.attackers) {
        if (u.attackTarget || u.moving) continue;
        if (goal instanceof Building && view.dist(u, goal) < 8) cmd.attack(u, goal);
        else { const [gx, gy] = view.pos(goal); cmd.attackMove(u, Math.floor(gx / TILE), Math.floor(gy / TILE)); }
      }
    } else this.state = view.time < this.firstAttackTime && home.length >= this.waveSize
      ? `waiting (attack in ${Math.ceil(this.firstAttackTime - view.time)} s)` : `gathering army (${home.length}/${this.waveSize})`;
    this.report(view);
  }
  tryBuild(view, cmd, type, hall) {
    if (view.units('peon').some(p => p.job && p.job.kind === 'build' && p.job.plan.type === type)) return;
    const builder = view.units('peon').find(p => !p.inside && !p.carry && p.job && p.job.kind === 'gold') || view.units('peon').find(p => !p.inside);
    if (!builder) return;
    const spot = view.findBuildSpot(type, hall, builder, type === 'farm' ? 4 : 5, 11);
    if (spot) cmd.build(builder, type, spot[0], spot[1]);
  }
  // save / load support: plain data only (units are referenced by id)
  save() { return { wave: this.wave, waveSize: this.waveSize, firstAttackTime: this.firstAttackTime, attackers: [...this.attackers].map(u => u.id), state: this.state }; }
  load(d, unitById) {
    Object.assign(this, { wave: d.wave, waveSize: d.waveSize, firstAttackTime: d.firstAttackTime, state: d.state });
    this.attackers = new Set((d.attackers || []).map(unitById).filter(Boolean));
  }
  report(view) {
    const f = view.food();
    this.debug = `${view.units('peon').length} peasants · ${view.units('footman').length} footmen · ${view.units('archer').length} archers · ${view.units('knight').length} knights · ${view.gold} gold / ${view.wood} lumber · food ${f.used}/${f.supply} — ${this.state}`;
  }
}

const AI_TYPES = { scripted: ScriptedAI, passive: PassiveAI };
