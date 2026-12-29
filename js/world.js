// The game world and its simulation step. Used by the game (app.js) and by the AI optimizer
// (optimizer.html, in a Web Worker): no drawing and no page access in this file.
class World {
  constructor(gen) {
    this.W = gen.W; this.H = gen.H; this.map = gen.map; this.seed = gen.seed;
    const n = this.W * this.H;
    this.walk = new Uint8Array(n);
    for (let i = 0; i < n; i++) this.walk[i] = Tiles[this.map[i]].walkable ? 1 : 0;
    this.occ = new Int32Array(n);
    this.bAt = new Int32Array(n); // building id per tile
    this.units = [];
    this.buildings = [];
    this.players = []; this.me = null;
    this.time = 0; this.squads = []; this.visions = []; this.fx = []; this.decals = []; this.counts = {}; this.missiles = []; this.impacts = []; this.heals = [];
    this.rnd = mulberry32(gen.seed ^ 0xc0ffee);
    this.computeComponents();
  }
  computeComponents() {
    const { W, H } = this, comp = new Int32Array(W * H).fill(-1);
    const sizes = [];
    for (let s = 0; s < W * H; s++) {
      if (!this.walk[s] || comp[s] >= 0) continue;
      const id = sizes.length, q = [s]; comp[s] = id; let k = 0;
      while (k < q.length) {
        const c = q[k++], cx = c % W, cy = (c / W) | 0;
        for (const d of DIRS) {
          const nx = cx + d.dx, ny = cy + d.dy;
          if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
          const ni = ny * W + nx;
          if (!this.walk[ni] || comp[ni] >= 0) continue;
          if (d.dx && d.dy && (!this.walk[cy * W + nx] || !this.walk[ny * W + cx])) continue;
          comp[ni] = id; q.push(ni);
        }
      }
      sizes.push(q.length);
    }
    this.comp = comp; this.compSizes = sizes;
    this.mainComp = sizes.indexOf(Math.max(...sizes));
  }
  addPlayer(name, team, human) {
    const p = new Player(this.players.length, name, team, human);
    p.gold = World.START.gold; p.wood = World.START.wood;
    p.stats = { unitsTrained: 0, peonsTrained: 0, soldiersTrained: 0, unitsLost: 0, kills: 0, buildingsBuilt: 0, buildingsLost: 0, razed: 0, gold: 0, wood: 0 };
    this.players.push(p);
    if (human && !this.me) this.me = p;
    return p;
  }
  // messages only for the human player
  notify(msg, owner) { if ((!owner || owner === this.me) && this.onNotify) this.onNotify(msg); }
  // warning with a place on the map (tap it to look there). `key` + `cooldown` (s) avoid repeats.
  alert(owner, msg, x, y, key, cooldown = 0) {
    if (owner && owner !== this.me) return;
    const now = performance.now() / 1000;
    this.alertT = this.alertT || {};
    if (key && this.alertT[key] && now - this.alertT[key] < cooldown) return;
    if (key) this.alertT[key] = now;
    if (this.onAlert) this.onAlert(msg, x, y);
  }
  // something of ours is hit by an enemy (one warning per area every 20 s)
  underAttack(victim, from) {
    // computer players learn where the hits come from (even from out of sight)
    if (victim.owner && victim.owner.ai && victim.owner.ai.onAttacked && from) victim.owner.ai.onAttacked(victim, from);
    if (victim.owner !== this.me || !from || !from.owner || !victim.owner.hostile(from.owner)) return;
    const x = victim.cx ?? victim.x, y = victim.cy ?? victim.y;
    const what = victim instanceof Unit ? (victim.def.worker ? 'Peasants' : 'Our troops') : `${victim.name}`;
    this.alert(this.me, `${what} under attack!`, x, y, 'atk:' + ((x / TILE / 10) | 0) + ',' + ((y / TILE / 10) | 0), 20);
  }
  removeBuildingRaw(b) {
    for (let y = b.ty; y < b.ty + b.h; y++) for (let x = b.tx; x < b.tx + b.w; x++) {
      const i = y * this.W + x; this.bAt[i] = 0; this.walk[i] = Tiles[this.map[i]].walkable ? 1 : 0;
    }
    const k = this.buildings.indexOf(b); if (k >= 0) this.buildings.splice(k, 1);
    b.removed = true;
  }
  // anti-jam 3 (collective): soldiers idling right at the door of a town hall, lumber mill or gold
  // mine are moved a few tiles away so that the peasants can come and go
  unjam(dt) {
    if ((this.unjamT = (this.unjamT || 0) + dt) < 1) return;
    this.unjamT = 0;
    const W = this.W;
    for (const b of this.buildings) {
      if (!(b.def.hall || b.def.lumber || b.type === 'mine') || !b.built) continue;
      for (const u of this.units) {
        if (u.def.worker || !u.canStepAside() || u.guard || !b.adjacent(u.tx, u.ty)) { if (u.parkT && !b.adjacent(u.tx, u.ty)) u.parkT = 0; continue; }
        if ((u.parkT = (u.parkT || 0) + 1) < 3) continue; // 3 s standing at the door
        u.parkT = 0;
        // away from the building, opposite to the nearest gold mine (the peasants' road)
        const mine = b.type === 'mine' ? null : this.buildings.filter(m => m.type === 'mine').sort((p, q) => Math.hypot(p.cx - b.cx, p.cy - b.cy) - Math.hypot(q.cx - b.cx, q.cy - b.cy))[0];
        let dx = u.x - b.cx, dy = u.y - b.cy;
        if (mine) { dx = b.cx - mine.cx; dy = b.cy - mine.cy; }
        const d = Math.hypot(dx, dy) || 1, r = b.w / 2 + 4;
        const i = this.nearestFreeTile(Math.round(b.cx / TILE + dx / d * r), Math.round(b.cy / TILE + dy / d * r), u);
        if (i >= 0) { const sim = this.simulating; this.simulating = true; u.orderMove(i % W, (i / W) | 0); this.simulating = sim; }
      }
    }
  }
  // cancel a building under construction: full refund, the builder walks out
  cancelConstruction(b, player) {
    if (b.built || b.removed || b.owner !== player) return false;
    player.gold += b.def.cost.gold; player.wood += b.def.cost.wood;
    const builder = b.builder;
    this.removeBuildingRaw(b);
    this.computeComponents();
    if (builder && builder.inside === b) {
      b.occupants = Math.max(1, b.occupants);
      if (!builder.placeOutside(b, b.cx, b.bottom + TILE)) {
        const spot = this.nearestFreeTile(b.tx + (b.w >> 1), b.ty + (b.h >> 1), null);
        builder.inside = null;
        if (spot >= 0) { builder.tx = spot % this.W; builder.ty = (spot / this.W) | 0; builder.x = builder.tx * TILE + TILE / 2; builder.y = builder.ty * TILE + TILE / 2; this.occ[spot] = builder.id; }
      }
      builder.job = null; builder.stop();
    }
    if (this.onBuildingDestroyed) this.onBuildingDestroyed(b);
    return true;
  }
  destroyBuilding(b, from) {
    if (b.removed) return;
    if (b.owner && b.owner.stats) b.owner.stats.buildingsLost++;
    if (from && from.owner && from.owner !== b.owner && from.owner.stats) from.owner.stats.razed++;
    const inside = this.units.filter(u => u.inside === b);
    this.removeBuildingRaw(b);
    this.addDebris(b);
    this.computeComponents();
    for (const u of inside) { // workers inside die with the building
      u.inside = null; b.occupants--;
      const spot = this.nearestFreeTile(b.tx + (b.w >> 1), b.ty + (b.h >> 1), null, this.ringTile(b) ?? b.ty * this.W + b.tx);
      if (spot >= 0) { u.tx = spot % this.W; u.ty = (spot / this.W) | 0; u.x = u.tx * TILE + 16; u.y = u.ty * TILE + 16; }
      u.die();
    }
    if (b.owner === this.me) this.alert(this.me, `${b.name} destroyed`, b.cx, b.cy);
    if (this.onBuildingDestroyed) this.onBuildingDestroyed(b);
  }
  // missiles. Arrows home in on their target; cannonballs fly in an arc to the spot aimed at
  // and hurt everything around the impact (small explosion from missiles.png).
  spawnMissile(shooter, target) {
    const mt = MISSILE_TYPES[shooter.def.missile];
    const [tx, ty] = target instanceof Unit ? [target.x, target.y - 6] : [target.cx, target.cy];
    const x = shooter.x, y = shooter instanceof Unit ? shooter.y - 8 : shooter.y;
    this.missiles.push({ type: shooter.def.missile, def: mt, x, y, x0: x, y0: y, h: 0, target, tx, ty,
      dist: Math.hypot(tx - x, ty - y) || 1, angle: Math.atan2(ty - y, tx - x), stats: shooter.stats, shooter, owner: shooter.owner });
  }
  updateMissiles(dt) {
    for (let k = this.missiles.length - 1; k >= 0; k--) {
      const m = this.missiles[k];
      if (m.def.ballistic) { // straight line on the ground, parabola in height
        const p = Math.min(1, Math.hypot(m.x - m.x0, m.y - m.y0) / m.dist + m.def.speed * dt / m.dist);
        m.x = m.x0 + (m.tx - m.x0) * p; m.y = m.y0 + (m.ty - m.y0) * p;
        m.h = 4 * m.def.arc * p * (1 - p) * Math.min(1, m.dist / 160); m.p = p;
        m.angle = Math.atan2(m.ty - m.y0, m.tx - m.x0);
        if (p >= 1) { this.missiles.splice(k, 1); this.explodeShell(m); }
        continue;
      }
      if (m.target.targetable) [m.tx, m.ty] = m.target instanceof Unit ? [m.target.x, m.target.y - 6] : [m.target.cx, m.target.cy];
      const dx = m.tx - m.x, dy = m.ty - m.y, d = Math.hypot(dx, dy), mv = m.def.speed * dt;
      m.angle = Math.atan2(dy, dx);
      if (d <= mv) {
        this.missiles.splice(k, 1);
        if (m.target.targetable) m.target.takeDamage(rollDamage(m.stats, m.target), m.shooter.alive ? m.shooter : null);
        if (m.def.splash) this.splashBolt(m);
      } else { m.x += dx / d * mv; m.y += dy / d * mv; }
    }
    for (let k = this.impacts.length - 1; k >= 0; k--) if ((this.impacts[k].t += dt) > 0.48) this.impacts.splice(k, 1);
    for (let k = this.heals.length - 1; k >= 0; k--) if ((this.heals[k].t += dt) > 0.8) this.heals.splice(k, 1);
  }
  // ballista bolt: the units on the 8 tiles around the target take a quarter of a hit (friend or foe)
  splashBolt(m) {
    const t = m.target, W = this.W, from = m.shooter.alive ? m.shooter : null;
    const at = t instanceof Unit ? t.tile : Math.floor(m.ty / TILE) * W + Math.floor(m.tx / TILE);
    this.impacts.push({ x: m.tx, y: m.ty, t: 0.24 });
    for (const u of [...this.units]) {
      if (u === t || !u.targetable || u.inside || cheb(W, u.tile, at) !== 1) continue;
      const own = !m.owner.hostile(u.owner); // friendly fire: half the splash (the crew aims away from its own men)
      u.takeDamage(Math.max(1, Math.round(rollDamage(m.stats, u) * m.def.splash * (own ? 0.5 : 1))), own ? null : from);
    }
  }
  // Holy Vision: a knight lights up a spot of the map for a few seconds
  addVision(owner, x, y) {
    const R = RULES.research.holyvision;
    this.visions.push({ owner, x, y, r: R.radius, t: R.duration });
  }
  // explored tiles of a player (the human's fog, or an AI's knowledge): registered by them
  exploredOf(player) { return this.exploredMaps ? this.exploredMaps.get(player) : null; }
  // the spot where Holy Vision reveals the most unexplored tiles: the whole circle inside the map
  // (no corners or edges that waste it), not on known land, not under a vision still running
  bestVisionSpot(player) {
    const ex = this.exploredOf(player); if (!ex) return null;
    const W = this.W, H = this.H, r = RULES.research.holyvision.radius;
    // integral image of the unexplored tiles: any square counted in O(1)
    const S = new Int32Array((W + 1) * (H + 1));
    for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += ex[y * W + x] ? 0 : 1; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row; } }
    const box = (x0, y0, x1, y1) => S[y1 * (W + 1) + x1] - S[y0 * (W + 1) + x1] - S[y1 * (W + 1) + x0] + S[y0 * (W + 1) + x0];
    const inner = Math.round(r * 0.7); // a square inside the circle
    let best = [], bs = Math.round((2 * inner + 1) ** 2 * 0.5); // at least half of it unknown
    for (let y = r; y < H - r; y++) for (let x = r; x < W - r; x++) {
      if (ex[y * W + x]) continue;
      if (this.visions.some(v => v.owner === player && Math.hypot(v.x - x, v.y - y) < v.r * 1.6)) continue;
      const n = box(x - inner, y - inner, x + inner + 1, y + inner + 1);
      if (n > bs) { bs = n; best = [[x, y]]; } else if (n === bs && best.length) best.push([x, y]);
    }
    return best.length ? best[Math.floor(Math.random() * best.length)] : null;
  }
  updateVisions(dt) { for (let k = this.visions.length - 1; k >= 0; k--) if ((this.visions[k].t -= dt) <= 0) this.visions.splice(k, 1); }
  // cannonball impact: full damage within half a tile, half damage up to the splash radius.
  // Friendly fire: the blast hurts every unit around, the shooter's own included
  // (they do not strike back at their own tower).
  explodeShell(m) {
    this.impacts.push({ x: m.tx, y: m.ty, t: 0 });
    const R = (m.stats.splash || 0.5) * TILE + TILE / 2, from = m.shooter.alive ? m.shooter : null;
    for (const u of [...this.units]) {
      if (!u.targetable || u.inside) continue;
      const d = Math.hypot(u.x - m.tx, u.y - 6 - m.ty);
      if (d > R) continue;
      const dmg = rollDamage(m.stats, u);
      u.takeDamage(d <= TILE / 2 ? dmg : Math.max(1, Math.round(dmg / 2)), m.owner.hostile(u.owner) ? from : null);
    }
    if (m.target && !(m.target instanceof Unit) && m.target.targetable) m.target.takeDamage(rollDamage(m.stats, m.target), from);
  }
  // towers: shoot at the closest hostile unit in range (cannon towers cannot hit units next to them)
  updateTowers(dt) {
    for (const b of this.buildings) {
      const a = b.def.attack;
      if (!a || !b.built || b.upgrading || b.removed) continue;
      b.reload = Math.max(0, b.reload - dt);
      const inRange = u => { const d = b.distRing(u.tx, u.ty) + 1; return d <= a.range + 0.5 && d > a.minRange; };
      let t = b.shootTarget;
      if (!t || !t.targetable || t.inside || !inRange(t)) {
        t = null; let bd = Infinity;
        for (const u of this.units) {
          if (!u.targetable || u.inside || !b.owner.hostile(u.owner) || !inRange(u)) continue;
          const d = Math.hypot(u.x - b.cx, u.y - b.cy) - (u.type === 'ballista' ? 1e6 : 0); // ballistas first (priority 1)
          if (d < bd) { bd = d; t = u; }
        }
        b.shootTarget = t;
      }
      if (t && b.reload <= 0) { this.spawnMissile(b, t); b.reload = a.cooldown; }
    }
  }
  // remove one unit from a production queue (refunded); the first one restarts the timer
  cancelTrain(b, i, player) {
    if (b.owner !== player || i < 0 || i >= b.queue.length) return false;
    const ut = UNIT_TYPES[b.queue[i]];
    player.gold += ut.cost.gold; player.wood += ut.cost.wood;
    b.queue.splice(i, 1);
    if (i === 0) b.trainT = 0;
    return true;
  }
  // tower upgrades (Scout -> Guard / Cannon)
  upgrade(b, player, to) {
    const def = BUILDING_TYPES[to];
    if (!b.built || b.upgrading || b.owner !== player || !b.def.upgrades || !b.def.upgrades.includes(to)) return 'Not possible';
    if (def.requires && !this.hasBuilt(player, def.requires)) return `Requires ${this.reqText(def.requires)}`;
    if (player.gold < def.cost.gold) return 'Not enough gold';
    if (player.wood < def.cost.wood) return 'Not enough lumber';
    player.gold -= def.cost.gold; player.wood -= def.cost.wood;
    b.upgrading = { to, t: 0 };
    return true;
  }
  cancelUpgrade(b, player) {
    if (!b.upgrading || b.owner !== player) return false;
    const c = BUILDING_TYPES[b.upgrading.to].cost;
    player.gold += c.gold; player.wood += c.wood; b.upgrading = null;
    return true;
  }
  updateUpgrades(dt) {
    for (const b of this.buildings) {
      if (!b.upgrading) continue;
      const def = BUILDING_TYPES[b.upgrading.to];
      if ((b.upgrading.t += dt) < def.buildTime) continue;
      const lost = b.maxHp - b.hp;
      b.type = b.upgrading.to; b.def = def; b.maxHp = def.hp; b.hp = Math.max(1, def.hp - lost);
      b.upgrading = null; b.reload = 0;
      if (this.onUpgraded) this.onUpgraded(b);
    }
  }
  // explosion + ground traces that shrink and fade (destroyed buildings, exhausted mines)
  addDebris(b) {
    const small = b.def.size <= 2;
    this.decals.push({ cx: b.cx, cy: b.cy, t: 0, first: small ? 2 : 0, size: b.def.size });
  }
  // an exhausted mine collapses once the last peon is out
  updateMines() {
    for (const b of [...this.buildings]) {
      if (b.type !== 'mine' || b.gold > 0 || b.occupants > 0 || b.removed) continue;
      if (this.mineKnown && this.mineKnown(b)) this.alert(this.me, 'Gold mine depleted', b.cx, b.cy);
      this.removeBuildingRaw(b);
      this.addDebris(b);
      this.computeComponents();
      if (this.onBuildingDestroyed) this.onBuildingDestroyed(b);
    }
  }
  updateDecals(dt) {
    const T = DEBRIS_TIMING;
    for (let k = this.decals.length - 1; k >= 0; k--) {
      const d = this.decals[k]; d.t += dt;
      const total = T.boom + T.stages.slice(d.first).reduce((a, b) => a + b, 0) + T.fade;
      if (d.t > total) this.decals.splice(k, 1);
    }
  }
  // food: every unit (alive or queued) eats 1, built town halls give 1 and farms 4
  food(player) {
    let supply = 0, used = 0;
    for (const b of this.buildings) if (b.owner === player && b.built && b.def.food) supply += b.def.food;
    for (const b of this.buildings) if (b.owner === player) used += b.queue.length;
    for (const u of this.units) if (u.owner === player && u.alive) used += 1;
    return { used, supply };
  }
  // shared rules for humans and AIs: returns true or an error message
  train(b, player, type) {
    type = type || (b.def.trains && b.def.trains[0]);
    if (!b.built || !b.def.trains || !b.def.trains.includes(type) || b.owner !== player) return 'Not possible';
    if (b.researching) return 'Busy researching';
    if (b.upgrading) return 'Busy upgrading';
    const ut = UNIT_TYPES[type];
    if (ut.requires && !this.hasBuilt(player, ut.requires)) return `Requires ${this.reqText(ut.requires)}`;
    const f = this.food(player);
    if (f.used >= f.supply) return 'Not enough food: build more farms';
    if (player.gold < ut.cost.gold) return 'Not enough gold';
    if (player.wood < ut.cost.wood) return 'Not enough lumber';
    if (b.queue.length >= 5) return 'Production queue is full';
    player.gold -= ut.cost.gold; player.wood -= ut.cost.wood; b.queue.push(type);
    return true;
  }
  orderBuild(peon, type, tx, ty) {
    const def = BUILDING_TYPES[type];
    if (!def.cost || !peon.def.worker) return 'Not possible';
    if (peon.owner.gold < def.cost.gold) return 'Not enough gold';
    if (peon.owner.wood < def.cost.wood) return 'Not enough lumber';
    if (def.requires && !this.hasBuilt(peon.owner, def.requires)) return `Requires ${this.reqText(def.requires)}`;
    if (!this.canPlace(type, tx, ty, peon)) return "Can't build there";
    return peon.orderBuild(new Building(type, tx, ty, peon.owner)) || 'Site unreachable';
  }
  addBuilding(b) {
    b.world = this;
    for (let y = b.ty; y < b.ty + b.h; y++) for (let x = b.tx; x < b.tx + b.w; x++) {
      const i = y * this.W + x; this.walk[i] = 0; this.bAt[i] = b.id;
    }
    this.buildings.push(b);
    return b;
  }
  unitById(id) { return this.units.find(u => u.id === id); }
  buildingAtTile(tx, ty) {
    if (tx < 0 || ty < 0 || tx >= this.W || ty >= this.H) return null;
    const id = this.bAt[ty * this.W + tx];
    return id ? this.buildings.find(b => b.id === id) : null;
  }
  hasBuilt(player, type) { return Array.isArray(type) ? type.every(t => this.hasBuilt(player, t)) : this.buildings.some(b => b.owner === player && b.type === type && b.built); }
  // 'a Blacksmith' / 'a Blacksmith and a Lumber Mill'
  reqText(req) { return [].concat(req).map(t => 'a ' + BUILDING_TYPES[t].name).join(' and '); }
  hasResearched(player, key) { return !!(player && player.researched && player.researched[key]); }
  // research (e.g. Healing at the barracks): paid up front; the building cannot train meanwhile
  research(b, player, key) {
    const R = RULES.research[key];
    if (!R || !b.built || b.type !== R.at || b.owner !== player) return 'Not possible';
    if (this.hasResearched(player, key)) return 'Already researched';
    if (R.after && !this.hasResearched(player, R.after)) return `Research ${RULES.research[R.after].name} first`;
    if (b.queue && b.queue.length) return 'Busy training units';
    if (this.buildings.some(x => x.owner === player && x.researching && x.researching.key === key)) return 'Already being researched';
    if (b.researching) return 'Already researching';
    if (player.gold < R.gold) return 'Not enough gold';
    if (player.wood < R.wood) return 'Not enough lumber';
    player.gold -= R.gold; player.wood -= R.wood;
    b.researching = { key, t: 0 };
    return true;
  }
  cancelResearch(b, player) {
    if (!b.researching || b.owner !== player) return false;
    const R = RULES.research[b.researching.key];
    player.gold += R.gold; player.wood += R.wood; b.researching = null;
    return true;
  }
  updateResearch(dt) {
    for (const b of this.buildings) {
      if (!b.researching || !b.built) continue;
      const R = RULES.research[b.researching.key];
      if ((b.researching.t += dt) < scaleTime(R.time)) continue;
      (b.owner.researched || (b.owner.researched = {}))[b.researching.key] = true;
      b.researching = null;
      this.alert(b.owner, `${R.name} researched`, b.cx, b.cy);
      if (this.onResearched) this.onResearched(b);
    }
  }
  woodBonus(player) { return this.hasBuilt(player, 'lumbermill') ? RULES.harvest.lumberMillBonus : 0; }
  // where to drop resources: town halls take everything, lumber mills take wood
  nearestDepot(x, y, owner, kind) {
    let best = null, bd = Infinity;
    for (const b of this.buildings) if (b.built && b.owner === owner && (b.def.hall || (kind === 'wood' && b.def.lumber))) {
      const d = Math.hypot(b.cx - x, b.cy - y); if (d < bd) { bd = d; best = b; }
    }
    return best;
  }
  nearestHall(x, y, owner) {
    let best = null, bd = Infinity;
    for (const b of this.buildings) if (b.def.hall && b.built && b.owner === owner) { const d = Math.hypot(b.cx - x, b.cy - y); if (d < bd) { bd = d; best = b; } }
    return best;
  }
  // free walkable tile in the ring around b, closest to the point (px,py)
  freeTileAround(b, px, py) {
    const W = this.W; let best = -1, bd = Infinity;
    for (let y = b.ty - 1; y <= b.ty + b.h; y++) for (let x = b.tx - 1; x <= b.tx + b.w; x++) {
      if (!b.adjacent(x, y) || x < 0 || y < 0 || x >= W || y >= this.H) continue;
      const i = y * W + x;
      if (!this.walk[i] || this.occ[i]) continue;
      const d = Math.hypot(x * TILE + 16 - px, y * TILE + 16 - py);
      if (d < bd) { bd = d; best = i; }
    }
    return best;
  }
  // closest walkable tile to (tx,ty), reachable from tile `from`, not held by an idle unit
  nearestFreeTile(tx, ty, unit, from) {
    const { W, H } = this, c0 = this.comp[from ?? unit.tile];
    tx = Math.max(0, Math.min(W - 1, tx)); ty = Math.max(0, Math.min(H - 1, ty));
    let best = -1, bd = Infinity;
    for (let r = 0; r < Math.max(W, H); r++) {
      for (let y = ty - r; y <= ty + r; y++) for (let x = tx - r; x <= tx + r; x++) {
        if (Math.max(Math.abs(x - tx), Math.abs(y - ty)) !== r) continue;
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const i = y * W + x;
        if (!this.walk[i] || this.comp[i] !== c0) continue;
        const o = this.occ[i];
        if (o && (!unit || o !== unit.id)) { const u = this.unitById(o); if (!unit || (u && !u.busy)) continue; }
        const d = Math.hypot(x - tx, y - ty);
        if (d < bd) { bd = d; best = i; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }
  // a mine can be reached from component c0 (forest mines are closed in by trees at first)
  mineReachable(m, c0) {
    for (let y = m.ty - 1; y <= m.ty + m.h; y++) for (let x = m.tx - 1; x <= m.tx + m.w; x++) {
      if (!m.adjacent(x, y) || x < 0 || y < 0 || x >= this.W || y >= this.H) continue;
      const i = y * this.W + x;
      if (this.walk[i] && this.comp[i] === c0) return true;
    }
    return false;
  }
  isTree(i) { return !this.walk[i] && !this.bAt[i] && !Tiles[this.map[i]].walkable; }
  // a tree touching a walkable tile of component c0, closest to (tx,ty)
  findTreeNear(tx, ty, c0, exclude = -1) {
    const { W, H } = this;
    for (let r = 0; r < Math.max(W, H); r++) {
      let best = -1, bd = Infinity;
      for (let y = ty - r; y <= ty + r; y++) for (let x = tx - r; x <= tx + r; x++) {
        if (Math.max(Math.abs(x - tx), Math.abs(y - ty)) !== r || x < 0 || y < 0 || x >= W || y >= H) continue;
        const i = y * W + x;
        if (i === exclude || !this.isTree(i)) continue;
        let reach = false;
        for (const d of DIRS) {
          const nx = x + d.dx, ny = y + d.dy;
          if (nx >= 0 && ny >= 0 && nx < W && ny < H && this.walk[ny * W + nx] && this.comp[ny * W + nx] === c0) { reach = true; break; }
        }
        const dd = Math.hypot(x - tx, y - ty);
        if (reach && dd < bd) { bd = dd; best = i; }
      }
      if (best >= 0) return best;
    }
    return -1;
  }
  // cut a tree: the tile becomes stumps and the surrounding tiles are re-matched
  chopTree(i) {
    if (!this.isTree(i)) return false;
    const changed = retileAround(this.map, this.W, this.H, i, this.rnd);
    for (const c of changed) this.walk[c] = (Tiles[this.map[c]].walkable && !this.bAt[c]) ? 1 : 0;
    this.computeComponents();
    if (this.onTilesChanged) this.onTilesChanged(changed);
    return true;
  }
  ringTile(b) {
    for (let y = b.ty - 1; y <= b.ty + b.h; y++) for (let x = b.tx - 1; x <= b.tx + b.w; x++)
      if (b.adjacent(x, y) && x >= 0 && y >= 0 && x < this.W && y < this.H && this.walk[y * this.W + x]) return y * this.W + x;
    return undefined;
  }
  // can `type` be built with its top-left at (tx,ty)? (the builder may stand on it)
  canPlace(type, tx, ty, builder) {
    const s = BUILDING_TYPES[type].size, { W, H } = this;
    if (tx < 0 || ty < 0 || tx + s > W || ty + s > H) return false;
    if (type === 'townhall' && this.buildings.some(b => b.type === 'mine' && rectGap(b, tx, ty, s, s) < HALL_MINE_GAP)) return false;
    for (let y = ty; y < ty + s; y++) for (let x = tx; x < tx + s; x++) {
      const i = y * W + x;
      if (!this.walk[i] || this.bAt[i] || !Tiles[this.map[i]].buildable) return false; // no building on dirt
      const o = this.occ[i];
      if (o && (!builder || o !== builder.id)) { const u = this.unitById(o); if (u && !u.busy) return false; }
    }
    if (builder) { // must be reachable from the builder
      const c0 = this.comp[builder.tile];
      for (let y = ty - 1; y <= ty + s; y++) for (let x = tx - 1; x <= tx + s; x++) {
        if (x < 0 || y < 0 || x >= W || y >= H) continue;
        const i = y * W + x;
        if ((x < tx || y < ty || x >= tx + s || y >= ty + s) && this.walk[i] && this.comp[i] === c0) return true;
      }
      return false;
    }
    return true;
  }
  // builder reached the site: returns true, 'wait' (units in the way) or an error message
  startConstruction(plan, peon) {
    const def = plan.def, s = def.size, { W } = this;
    for (let y = plan.ty; y < plan.ty + s; y++) for (let x = plan.tx; x < plan.tx + s; x++) {
      const i = y * W + x;
      if (!this.walk[i] || this.bAt[i]) return "Can't build there";
      if (this.occ[i] && this.occ[i] !== peon.id) return 'wait';
    }
    const pl = peon.owner;
    if (pl.gold < def.cost.gold) return 'Not enough gold';
    if (pl.wood < def.cost.wood) return 'Not enough lumber';
    pl.gold -= def.cost.gold; pl.wood -= def.cost.wood;
    const b = new Building(plan.type, plan.tx, plan.ty, pl);
    b.built = false; b.progress = 0; b.builder = peon; b.hp = Math.ceil(b.maxHp * 0.1);
    this.addBuilding(b);
    peon.hide(b, Infinity);
    this.computeComponents();
    return true;
  }
  spawnUnit(type, i, owner) {
    const u = createUnit(this, type, i % this.W, (i / this.W) | 0, owner);
    const ck = type + owner.id;
    this.counts[ck] = (this.counts[ck] || 0) + 1;
    u.name = `${u.def.name} ${this.counts[ck]}${owner === this.me ? '' : ' (enemy)'}`;
    this.units.push(u);
    return u;
  }
  removeUnit(u) {
    u.removed = true;
    const k = this.units.indexOf(u); if (k >= 0) this.units.splice(k, 1);
    if (this.occ[u.tile] === u.id) this.occ[u.tile] = 0;
  }

  // ---------- simulation shared by the game and the AI optimizer (no screen needed) ----------
  // a unit just trained goes to the rally point of its building
  applyRally(u, b) {
    const r = b.rally, W = this.W;
    if (!r) return;
    if (r.kind === 'mine') {
      if (r.mine.removed || r.mine.gold <= 0) { b.rally = null; return; }
      if (u.def.worker) u.orderHarvest(r.mine); else u.orderMove(r.mine.tx + 1, r.mine.ty + r.mine.h);
    } else if (r.kind === 'wood') {
      const tree = this.findTreeNear(r.tile % W, (r.tile / W) | 0, this.comp[u.tile]);
      if (u.def.worker && tree >= 0) u.orderChop(tree); else u.orderMove(r.tile % W, (r.tile / W) | 0);
    } else if (r.kind === 'group') { if (this.onRallyGroup) this.onRallyGroup(u, b, r.g); }
    else u.orderMove(r.tile % W, (r.tile / W) | 0);
  }
  stepConstruction(dt) {
    for (const b of this.buildings) {
      if (b.built) continue;
      b.progress = Math.min(1, b.progress + dt / b.def.buildTime);
      b.hp = Math.min(b.maxHp, b.hp + b.maxHp * 0.9 * dt / b.def.buildTime);
      if (b.progress >= 1) {
        if (b.builder && !b.builder.leaveSite(b)) { b.progress = 0.999; continue; } // wait for room to get out
        b.built = true; b.builder = null;
        if (b.owner && b.owner.stats) b.owner.stats.buildingsBuilt++;
        b.hp = Math.round(b.hp);
        if (this.onBuilt) this.onBuilt(b);
      }
    }
  }
  stepTraining(dt) {
    for (const b of this.buildings) {
      if (!b.def.trains || !b.queue.length || !b.built || b.researching) continue;
      const ut = UNIT_TYPES[b.queue[0]];
      b.trainT += dt;
      if (b.trainT < ut.trainTime) continue;
      let spot = this.freeTileAround(b, b.cx, b.bottom + TILE);
      if (spot < 0) { // ring full: closest free tile reachable from the ring
        const ring = this.ringTile(b);
        if (ring !== undefined) spot = this.nearestFreeTile(ring % this.W, (ring / this.W) | 0, null, ring);
      }
      if (spot < 0) { b.trainT = ut.trainTime; continue; } // wait for room
      const p = this.spawnUnit(b.queue[0], spot, b.owner); p.dir = 4;
      if (b.owner.stats) { b.owner.stats.unitsTrained++; b.owner.stats[p.def.worker ? 'peonsTrained' : 'soldiersTrained'] = (b.owner.stats[p.def.worker ? 'peonsTrained' : 'soldiersTrained'] || 0) + 1; }
      this.applyRally(p, b);
      b.queue.shift(); b.trainT = 0;
      if (this.onTrained) this.onTrained(p, b);
    }
  }
  // starting peasants around a town hall
  spawnPeons(hall, n, owner) {
    const W = this.W, rnd = mulberry32(this.seed ^ 0x5eed);
    const start = this.freeTileAround(hall, hall.cx, hall.bottom + TILE);
    const c0 = this.comp[start], hx = hall.cx / TILE, hy = hall.cy / TILE;
    const cand = [];
    for (let i = 0; i < W * this.H; i++) if (this.comp[i] === c0) cand.push(i);
    cand.sort((a, b) => Math.hypot(a % W + .5 - hx, ((a / W) | 0) + .5 - hy) - Math.hypot(b % W + .5 - hx, ((b / W) | 0) + .5 - hy));
    const pool = cand.slice(0, n * 4);
    for (let k = 0; k < n && pool.length; k++) {
      const i = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
      this.spawnUnit('peon', i, owner).dir = Math.floor(rnd() * 8);
    }
  }
  // a side is out when it has no unit left and cannot train any more
  outOfTheGame(pl) {
    if (this.units.some(u => u.owner === pl && u.alive)) return false;
    if (this.buildings.some(b => b.owner === pl && b.queue && b.queue.length)) return false;
    const f = this.food(pl);
    return !this.buildings.some(b => b.owner === pl && b.built && b.def.trains && b.def.trains.some(t => {
      const ut = UNIT_TYPES[t];
      return pl.gold >= ut.cost.gold && pl.wood >= ut.cost.wood && f.used < f.supply && (!ut.requires || this.hasBuilt(pl, ut.requires));
    }));
  }
  updateDefeats() { for (const pl of this.players) if (!pl.defeated && this.outOfTheGame(pl)) pl.defeated = true; }
  // one simulation step (everything but drawing and the human player's fog)
  step(dt) {
    this.time += dt;
    this.simulating = true; // orders given by the game itself (not by the player) keep guard duties
    for (const u of [...this.units]) u.update(dt);
    for (const pl of this.players) if (pl.ai) pl.ai.update(dt);
    this.simulating = false;
    this.updateMines();
    this.updateDecals(dt);
    this.updateMissiles(dt);
    this.updateVisions(dt);
    this.stepTraining(dt);
    this.stepConstruction(dt);
    this.updateTowers(dt);
    this.updateUpgrades(dt);
    this.updateResearch(dt);
    this.unjam(dt);
  }
  // a new map: fair start (both sides get a home mine and a second mine), peasants placed.
  // opts: { size, forest, dirt, mines, peons, enemy (bool), seed, names, headless }
  static create(opts) {
    let w = null, halls = null;
    const rnd0 = mulberry32(opts.seed ?? ((Math.random() * 1e9) | 0));
    for (let tries = 0; tries < 12 && !(halls && (halls.length > 1 || !opts.enemy) && (halls.fair || tries >= 8)); tries++) {
      const seed = (rnd0() * 1e9) | 0;
      const gen = generateWorld(opts.size, opts.size, seed, { forest: opts.forest, dirt: opts.dirt, mines: opts.mines, scale: opts.size / 4.5 });
      w = new World(gen);
      const a = w.addPlayer((opts.names || [])[0] || 'You', 'blue', !opts.headless);
      const b = opts.enemy ? w.addPlayer((opts.names || [])[1] || 'Enemy', 'red', false) : null;
      halls = placeBuildings(w, mulberry32(seed ^ 0xb11d), opts.mines, [a, b], gen);
    }
    if (!halls) throw new Error('No room for the town hall: lower the forest density.');
    if (opts.enemy && halls.length < 2) w.players.length = 1;
    halls.forEach((h, k) => w.spawnPeons(h, opts.peons, w.players[k]));
    return { world: w, halls };
  }
}
World.START = { gold: 2000, wood: 1000 };
