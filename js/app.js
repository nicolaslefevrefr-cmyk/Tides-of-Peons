// Main app: world, rendering, camera (pan / zoom), selection & commands
(() => {
  'use strict';

  // ---------- assets ----------
  const IMG = {};
  for (const k of ['terrain', 'peon', 'footman', 'archer', 'knight', 'missiles', 'mines', 'buildings', 'resources', 'icons']) { IMG[k] = new Image(); IMG[k].src = ASSETS[k]; }
  const loaded = Promise.all(Object.values(IMG).map(i => i.decode ? i.decode() : new Promise(r => (i.onload = r))));
  // team-coloured copies of the sheets, built on first use
  const teamImgs = {};
  function sheetFor(key, owner) {
    if (!owner || !TEAM_SHEETS.includes(key) || owner.team === SHEET_TEAM) return IMG[key];
    const k = key + ':' + owner.team;
    return teamImgs[k] || (teamImgs[k] = recolorSheet(IMG[key], owner.team));
  }
  // resource icons inside resources.png (cut from the gold mine sheet)
  const RES_ICON = { gold: [0, 0, 27, 15], wood: [0, 20, 28, 18] };

  // ---------- interface texture (brown cracked rock, tileable, see assets/ui-texture.png) ----------
  // absolute URL: a relative one would be resolved from css/ (the stylesheet that uses the variable)
  document.documentElement.style.setProperty("--tex", `url("${new URL(ASSETS.uitex, location.href).href}")`);

  // ---------- DOM ----------
  const $ = s => document.querySelector(s);
  const canvas = $('#view'), ctx = canvas.getContext('2d');
  const stage = $('#stage');
  const mini = $('#minimap'), mctx = mini.getContext('2d');
  const loading = $('#loading');
  const hint = $('#modeHint');

  // ---------- settings ----------
  const settings = { size: 64, forest: 0.42, dirt: 0.14, peons: 1, mines: 5, minimap: true, enemy: 'ai', fog: 'on', difficulty: 'medium' };
  const START_GOLD = 2000, START_WOOD = 1000;

  // ---------- world ----------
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
      this.time = 0; this.fx = []; this.decals = []; this.counts = {}; this.missiles = []; this.impacts = []; this.heals = [];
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
      p.gold = START_GOLD; p.wood = START_WOOD;
      p.stats = { unitsTrained: 0, unitsLost: 0, kills: 0, buildingsBuilt: 0, buildingsLost: 0, razed: 0, gold: 0, wood: 0 };
      this.players.push(p);
      if (human && !this.me) this.me = p;
      return p;
    }
    // messages only for the human player
    notify(msg, owner) { if (!owner || owner === this.me) toast(msg); }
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
        } else { m.x += dx / d * mv; m.y += dy / d * mv; }
      }
      for (let k = this.impacts.length - 1; k >= 0; k--) if ((this.impacts[k].t += dt) > 0.48) this.impacts.splice(k, 1);
      for (let k = this.heals.length - 1; k >= 0; k--) if ((this.heals[k].t += dt) > 0.8) this.heals.splice(k, 1);
    }
    // cannonball impact: full damage within half a tile, half damage up to the splash radius
    explodeShell(m) {
      this.impacts.push({ x: m.tx, y: m.ty, t: 0 });
      const R = (m.stats.splash || 0.5) * TILE + TILE / 2, from = m.shooter.alive ? m.shooter : null;
      for (const u of [...this.units]) {
        if (!u.targetable || u.inside || !m.owner.hostile(u.owner)) continue;
        const d = Math.hypot(u.x - m.tx, u.y - 6 - m.ty);
        if (d > R) continue;
        const dmg = rollDamage(m.stats, u);
        u.takeDamage(d <= TILE / 2 ? dmg : Math.max(1, Math.round(dmg / 2)), from);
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
            const d = Math.hypot(u.x - b.cx, u.y - b.cy); if (d < bd) { bd = d; t = u; }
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
      if (def.requires && !this.hasBuilt(player, def.requires)) return `Requires a ${BUILDING_TYPES[def.requires].name}`;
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
      const ut = UNIT_TYPES[type];
      if (ut.requires && !this.hasBuilt(player, ut.requires)) return `Requires a ${BUILDING_TYPES[ut.requires].name}`;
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
    hasBuilt(player, type) { return this.buildings.some(b => b.owner === player && b.type === type && b.built); }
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
  }

  let world = null, mapCanvas = null, miniBase = null;
  let mode = null; // null | 'move' | 'harvest' | 'attack' | 'place'
  const markers = [];

  function renderMapCanvas() {
    const { W, H, map } = world;
    mapCanvas = document.createElement('canvas');
    mapCanvas.width = W * TILE; mapCanvas.height = H * TILE;
    const m = mapCanvas.getContext('2d');
    for (let i = 0; i < W * H; i++) {
      const t = Tiles[map[i]];
      m.drawImage(IMG.terrain, t.sx, t.sy, TILE, TILE, (i % W) * TILE, ((i / W) | 0) * TILE, TILE, TILE);
    }
    miniBase = document.createElement('canvas');
    miniBase.width = W * 2; miniBase.height = H * 2;
    const b = miniBase.getContext('2d');
    b.imageSmoothingEnabled = true; b.imageSmoothingQuality = 'high';
    b.drawImage(mapCanvas, 0, 0, miniBase.width, miniBase.height);
  }

  function redrawTiles(cells) {
    const m = mapCanvas.getContext('2d'), W = world.W;
    for (const i of cells) {
      const t = Tiles[world.map[i]], x = (i % W) * TILE, y = ((i / W) | 0) * TILE;
      m.clearRect(x, y, TILE, TILE);
      m.drawImage(IMG.terrain, t.sx, t.sy, TILE, TILE, x, y, TILE, TILE);
    }
    const b = miniBase.getContext('2d');
    b.clearRect(0, 0, miniBase.width, miniBase.height);
    b.drawImage(mapCanvas, 0, 0, miniBase.width, miniBase.height);
  }

  function newWorld() {
    loading.classList.add('show');
    setTimeout(() => {
      try {
        let w = null, halls = null;
        const wantEnemy = settings.enemy !== 'none';
        for (let tries = 0; tries < 10 && !(halls && (halls.length > 1 || !wantEnemy)); tries++) {
          const seed = (Math.random() * 1e9) | 0;
          const gen = generateWorld(settings.size, settings.size, seed, { forest: settings.forest, dirt: settings.dirt, mines: settings.mines, scale: settings.size / 4.5 });
          w = new World(gen);
          const me = w.addPlayer('You', 'blue', true);
          const foe = wantEnemy ? w.addPlayer('Enemy', 'red', false) : null;
          halls = placeBuildings(w, mulberry32(seed ^ 0xb11d), settings.mines, [me, foe], gen);
        }
        if (!halls) throw new Error('No room for the town hall: lower the forest density.');
        if (wantEnemy && halls.length < 2) { toast('Map too small for an enemy'); w.players.length = 1; }
        world = w;
        groups = Array.from({ length: NGROUPS }, () => []); activeGroup = -1;
        world.onTilesChanged = redrawTiles;
        world.onBuildingDestroyed = b => { if (selected === b) select(null); };
    world.onUpgraded = onUpgraded;
    world.onAlert = showAlert; world.onResearched = b => { if (selected && (selected === b || isUnit(selected))) renderCommands(); }; world.mineKnown = b => !fogOn() || fog.explored[b.ty * world.W + b.tx] === 1;
        resetFog();
        renderMapCanvas();
        const hall = halls[0];
        spawnPeons(hall, settings.peons, world.me);
        if (halls[1]) {
          const foe = world.players[1];
          spawnPeons(halls[1], settings.peons, foe);
          const AIc = AI_TYPES[settings.enemy];
          if (AIc) foe.ai = new AIc(world, foe, { level: settings.difficulty });
        }
        gameOver = false; $('#endScreen').classList.remove('show');
        if (!pausedByMenu) setPaused(false);
        select(null);
        markers.length = 0;
        cam.z = START_ZOOM;
        centerOn(hall.cx, hall.cy + TILE);
        $('#worldInfo').textContent = `World #${world.seed % 100000} · ${world.W}×${world.H}`;
        for (const r of Object.values(roll)) r.reset(); hudFood = '';
        updateHud();
      } catch (e) { alert(e.message); }
      loading.classList.remove('show');
    }, 30);
  }

  function spawnPeons(hall, n, owner) {
    const { W } = world, rnd = mulberry32(world.seed ^ 0x5eed);
    const start = world.freeTileAround(hall, hall.cx, hall.bottom + TILE);
    const c0 = world.comp[start], hx = hall.cx / TILE, hy = hall.cy / TILE;
    const cand = [];
    for (let i = 0; i < W * world.H; i++) if (world.comp[i] === c0) cand.push(i);
    cand.sort((a, b) => Math.hypot(a % W + .5 - hx, ((a / W) | 0) + .5 - hy) - Math.hypot(b % W + .5 - hx, ((b / W) | 0) + .5 - hy));
    const pool = cand.slice(0, n * 4);
    for (let k = 0; k < n && pool.length; k++) {
      const i = pool.splice(Math.floor(rnd() * pool.length), 1)[0];
      world.spawnUnit('peon', i, owner).dir = Math.floor(rnd() * 8);
    }
  }

  // ---------- fog of war (for the human player) ----------
  // unexplored = black, explored but out of sight = darkened, in sight = clear.
  // Enemy units are only drawn where we see them; buildings stay visible once discovered.
  // Revealing is instant; when a unit leaves (moves, dies, enters a building) the fog comes back
  // progressively (FOG_RETURN seconds) instead of popping in.
  const FOG_RETURN = 1.2, FOG_EXPLORED = 150;
  const fog = { explored: null, visible: null, alpha: null, canvas: document.createElement('canvas'), img: null, t: 0 };
  function resetFog() {
    const n = world.W * world.H;
    fog.explored = new Uint8Array(n).fill(settings.fog === 'explored' ? 1 : 0);
    fog.visible = new Uint8Array(n);
    fog.alpha = new Float32Array(n).fill(255);
    fog.canvas.width = world.W; fog.canvas.height = world.H;
    fog.img = fog.canvas.getContext('2d').createImageData(world.W, world.H);
    fog.t = 1;
    updateFog(1); fadeFog(99);
  }
  function revealCircle(cx, cy, r) {
    const { W, H } = world, r2 = r * r + r;
    for (let y = Math.max(0, Math.floor(cy - r)); y <= Math.min(H - 1, Math.ceil(cy + r)); y++)
      for (let x = Math.max(0, Math.floor(cx - r)); x <= Math.min(W - 1, Math.ceil(cx + r)); x++) {
        if ((x + 0.5 - cx) ** 2 + (y + 0.5 - cy) ** 2 <= r2) fog.visible[y * W + x] = 1;
      }
  }
  // which tiles are in sight (recomputed a few times per second)
  function updateFog(dt) {
    if (!fog.visible || (fog.t += dt) < 0.15) return;
    fog.t = 0;
    const me = world.me;
    fog.visible.fill(0);
    for (const u of world.units) if (u.owner === me && u.alive) {
      if (!u.inside) revealCircle(u.tx + 0.5, u.ty + 0.5, u.stats.sight);
      else revealCircle(u.inside.cx / TILE, u.inside.cy / TILE, u.stats.sight + u.inside.w / 2); // in a mine: still watching around it
    }
    for (const b of world.buildings) if (b.owner === me) revealCircle(b.cx / TILE, b.cy / TILE, (b.built ? b.def.sight || 2 : 2) + b.w / 2);
    for (let i = 0; i < fog.visible.length; i++) if (fog.visible[i]) fog.explored[i] = 1;
  }
  // every frame: ease the fog layer towards the target (clear at once, darken slowly)
  function fadeFog(dt) {
    if (!fog.alpha) return;
    const a = fog.alpha, d = fog.img.data, step = 255 * dt / FOG_RETURN;
    let changed = false;
    for (let i = 0; i < a.length; i++) {
      const target = fog.visible[i] ? 0 : fog.explored[i] ? FOG_EXPLORED : 255;
      let v = a[i];
      if (dt >= 99) { a[i] = target; d[i * 4 + 3] = target; changed = true; continue; } // snap (new world / loaded game)
      if (v === target) continue;
      v = target < v ? target : Math.min(target, v + step);
      a[i] = v; d[i * 4 + 3] = v; changed = true;
    }
    if (changed) fog.canvas.getContext('2d').putImageData(fog.img, 0, 0);
  }
  const fogOn = () => settings.fog !== 'off' && fog.visible;
  // can the human player see this unit right now?
  // (enemies stay visible while the fog is still coming back over them)
  const seen = u => !fogOn() || u.owner === world.me || fog.visible[u.tile] === 1 || fog.alpha[u.tile] < 70;

  // ---------- camera ----------
  // zoom: 100 % (sprites at their real size) down to 50 % (seen from further away)
  // zoom limits: phone / tablet (touch) 50-100 %, computer (mouse) 100-200 %
  const TOUCH_UI = matchMedia('(pointer: coarse)').matches;
  const MIN_ZOOM = TOUCH_UI ? 0.5 : 1, MAX_ZOOM = TOUCH_UI ? 1 : 2, START_ZOOM = TOUCH_UI ? 1 : 1.5;
  const cam = { x: 0, y: 0, z: 1 };
  let vw = 0, vh = 0, dpr = 1;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  function minZoom() { return MIN_ZOOM; }
  function clampCam() {
    if (!world) return;
    cam.z = clamp(cam.z, minZoom(), MAX_ZOOM);
    const mw = world.W * TILE, mh = world.H * TILE, ww = vw / cam.z, wh = vh / cam.z;
    cam.x = ww >= mw ? (mw - ww) / 2 : clamp(cam.x, 0, mw - ww);
    cam.y = wh >= mh ? (mh - wh) / 2 : clamp(cam.y, 0, mh - wh);
  }
  function centerOn(x, y) { cam.x = x - vw / cam.z / 2; cam.y = y - vh / cam.z / 2; clampCam(); }
  const toWorld = (sx, sy) => [sx / cam.z + cam.x, sy / cam.z + cam.y];
  function zoomAt(sx, sy, nz) {
    const [wx, wy] = toWorld(sx, sy);
    cam.z = clamp(nz, minZoom(), MAX_ZOOM);
    cam.x = wx - sx / cam.z; cam.y = wy - sy / cam.z; clampCam();
  }

  function resize() {
    dpr = Math.min(window.devicePixelRatio || 1, 3);
    vw = stage.clientWidth; vh = stage.clientHeight;
    canvas.width = Math.round(vw * dpr); canvas.height = Math.round(vh * dpr);
    canvas.style.width = vw + 'px'; canvas.style.height = vh + 'px';
    const ms = Math.round((mini.clientWidth || 104) * dpr);
    if (ms > 0 && mini.width !== ms) { mini.width = ms; mini.height = ms; }
    clampCam();
  }
  window.addEventListener('resize', resize);
  // the minimap slot changes size with the layout (phone overlay / desktop sidebar)
  if (window.ResizeObserver) new ResizeObserver(() => {
    const ms = Math.round(mini.clientWidth * (window.devicePixelRatio || 1));
    if (ms > 0 && mini.width !== ms) { mini.width = ms; mini.height = ms; }
  }).observe(mini);

  // ---------- input: pan / pinch / tap / long-press rectangle ----------
  const pointers = new Map();
  let gesture = null;
  const rel = e => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  const HOLD_MS = 380;

  canvas.addEventListener('pointerdown', e => {
    canvas.setPointerCapture(e.pointerId);
    const [x, y] = rel(e);
    pointers.set(e.pointerId, { x, y, sx: x, sy: y });
    if (e.pointerType === 'mouse') {
      // desktop: left drag = selection box, right / middle drag = scroll, right click = order
      pointers.clear(); pointers.set(e.pointerId, { x, y, sx: x, sy: y });
      gesture = { type: 'tap', button: e.button, cx: cam.x, cy: cam.y, mouse: true };
      return;
    }
    if (pointers.size === 1) {
      gesture = { type: 'tap', button: e.button, cx: cam.x, cy: cam.y, shift: e.shiftKey };
      // keep the finger still a moment, then drag: selection rectangle
      gesture.hold = setTimeout(() => {
        if (gesture && gesture.type === 'tap' && e.button !== 2) {
          gesture.type = 'rect'; gesture.rect = [x, y, x, y];
          if (navigator.vibrate) navigator.vibrate(12);
        }
      }, HOLD_MS);
    } else if (pointers.size === 2) {
      if (gesture) clearTimeout(gesture.hold);
      const [a, b] = [...pointers.values()];
      gesture = { type: 'pinch', d: Math.hypot(a.x - b.x, a.y - b.y) || 1, z: cam.z, mid: [(a.x + b.x) / 2, (a.y + b.y) / 2] };
      gesture.wmid = toWorld(...gesture.mid);
    }
  });
  canvas.addEventListener('pointermove', e => {
    if (e.pointerType === 'mouse') { [mouse.x, mouse.y] = rel(e); mouse.in = true; }
    const p = pointers.get(e.pointerId); if (!p || !gesture) return;
    [p.x, p.y] = rel(e);
    if (gesture.mouse) {
      if (gesture.type === 'tap' && Math.hypot(p.x - p.sx, p.y - p.sy) > 6) {
        if (gesture.button === 0) { gesture.type = 'rect'; gesture.rect = [p.sx, p.sy, p.x, p.y]; }
        else gesture.type = 'pan';
      }
      if (gesture.type === 'rect') { gesture.rect[2] = p.x; gesture.rect[3] = p.y; }
      if (gesture.type === 'pan') { cam.x = gesture.cx - (p.x - p.sx) / cam.z; cam.y = gesture.cy - (p.y - p.sy) / cam.z; clampCam(); }
      return;
    }
    if (gesture.type === 'pinch' && pointers.size >= 2) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, mid = [(a.x + b.x) / 2, (a.y + b.y) / 2];
      cam.z = clamp(gesture.z * d / gesture.d, minZoom(), MAX_ZOOM);
      cam.x = gesture.wmid[0] - mid[0] / cam.z; cam.y = gesture.wmid[1] - mid[1] / cam.z; clampCam();
    } else if (gesture.type === 'rect') {
      gesture.rect[2] = p.x; gesture.rect[3] = p.y;
    } else if (gesture.type === 'tap' || gesture.type === 'pan') {
      if (gesture.type === 'tap' && Math.hypot(p.x - p.sx, p.y - p.sy) > 8) {
        clearTimeout(gesture.hold);
        if (gesture.shift && gesture.button === 0) { gesture.type = 'rect'; gesture.rect = [p.sx, p.sy, p.x, p.y]; return; } // desktop: shift + drag
        gesture.type = 'pan';
      }
      if (gesture.type === 'pan') { cam.x = gesture.cx - (p.x - p.sx) / cam.z; cam.y = gesture.cy - (p.y - p.sy) / cam.z; clampCam(); }
    }
  });
  const endPointer = e => {
    const p = pointers.get(e.pointerId); if (!p) return;
    pointers.delete(e.pointerId);
    if (gesture) clearTimeout(gesture.hold);
    if (gesture && pointers.size === 0) {
      if (gesture.type === 'tap') onTap(p.x, p.y, gesture.button);
      else if (gesture.type === 'rect') {
        const [x0, y0, x1, y1] = gesture.rect;
        if (Math.abs(x1 - x0) < 10 && Math.abs(y1 - y0) < 10) onTap(p.x, p.y, 0); // long press without dragging = tap
        else selectInRect(x0, y0, x1, y1);
      }
    }
    if (pointers.size === 0) gesture = null;
    else if (gesture && gesture.type === 'pinch') gesture = { type: 'done' };
  };
  canvas.addEventListener('pointerup', endPointer);
  canvas.addEventListener('pointercancel', e => { pointers.delete(e.pointerId); if (gesture) clearTimeout(gesture.hold); if (!pointers.size) gesture = null; });
  canvas.addEventListener('contextmenu', e => e.preventDefault());
  canvas.addEventListener('pointerleave', e => { if (e.pointerType === 'mouse') mouse.in = false; });
  canvas.addEventListener('auxclick', e => e.preventDefault());

  // desktop scrolling: arrows / WASD / ZQSD, and the mouse at the edge of the map
  const mouse = { x: 0, y: 0, in: false };
  const keys = new Set();
  const finePointer = matchMedia('(pointer: fine)').matches;
  window.addEventListener('keydown', e => {
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    const k = e.key.toLowerCase();
    if (['arrowleft', 'arrowright', 'arrowup', 'arrowdown', 'w', 'a', 's', 'd', 'z', 'q'].includes(k)) { keys.add(k); e.preventDefault(); }
    if (k === 'escape') { setMode(null); setSelection([]); }
    if (/^[1-5]$/.test(k)) { const g = +k - 1; if (e.ctrlKey || e.metaKey) { e.preventDefault(); saveGroup(g); } else if (groups[g].length) selectGroup(g); }
  });
  window.addEventListener('keyup', e => keys.delete(e.key.toLowerCase()));
  window.addEventListener('blur', () => { keys.clear(); mouse.in = false; });
  function scrollCamera(dt) {
    if (!world) return;
    let dx = 0, dy = 0;
    if (keys.has('arrowleft') || keys.has('a') || keys.has('q')) dx -= 1;
    if (keys.has('arrowright') || keys.has('d')) dx += 1;
    if (keys.has('arrowup') || keys.has('w') || keys.has('z')) dy -= 1;
    if (keys.has('arrowdown') || keys.has('s')) dy += 1;
    const E = 14;
    if (finePointer && mouse.in && !(gesture && gesture.type !== 'tap')) {
      if (mouse.x < E) dx -= 1; else if (mouse.x > vw - E) dx += 1;
      if (mouse.y < E) dy -= 1; else if (mouse.y > vh - E) dy += 1;
    }
    if (!dx && !dy) return;
    const sp = 700 * dt / cam.z;
    cam.x += Math.sign(dx) * sp; cam.y += Math.sign(dy) * sp; clampCam();
  }
  canvas.addEventListener('wheel', e => {
    e.preventDefault();
    const [x, y] = rel(e);
    zoomAt(x, y, cam.z * Math.exp(-e.deltaY * 0.0015));
  }, { passive: false });

  function unitAt(wx, wy) {
    const r = Math.max(15, 22 / cam.z);
    let best = null, bd = Infinity;
    for (const u of world.units) {
      if (!u.targetable || !seen(u)) continue;
      const d = Math.hypot(u.x - wx, u.y - wy);
      if (d < r && d < bd) { bd = d; best = u; }
    }
    return best;
  }
  const buildingAt = (wx, wy) => world.buildingAtTile(Math.floor(wx / TILE), Math.floor(wy / TILE));
  const isUnit = e => e instanceof Unit;
  const isWorker = e => e instanceof Peon;
  const isMine = e => !!e && e.owner === world.me;
  const posOf = e => isUnit(e) ? [e.x, e.y] : [e.cx, e.cy];

  // rectangle selection: your units first; if none, your buildings; else one other unit
  function selectInRect(sx0, sy0, sx1, sy1) {
    const [ax, ay] = toWorld(Math.min(sx0, sx1), Math.min(sy0, sy1)), [bx, by] = toWorld(Math.max(sx0, sx1), Math.max(sy0, sy1));
    const inR = e => { const [x, y] = posOf(e); return x >= ax && x <= bx && y >= ay && y <= by; };
    let list = world.units.filter(u => u.targetable && isMine(u) && inR(u));
    if (!list.length) list = world.buildings.filter(b => b.alive && isMine(b) && inR(b));
    if (!list.length) list = world.units.filter(u => u.targetable && inR(u)).slice(0, 1);
    setSelection(list);
  }

  // ---------- orders (to every selected unit of yours) ----------
  const myUnits = () => selection.filter(e => isUnit(e) && isMine(e) && e.targetable);

  // distinct free tiles around (tx,ty) so a group does not pile up on one tile
  function spreadTiles(tx, ty, n, from) {
    const W = world.W, H = world.H, c0 = world.comp[from], out = [];
    for (let r = 0; r < Math.max(W, H) && out.length < n; r++) {
      const ring = [];
      for (let y = ty - r; y <= ty + r; y++) for (let x = tx - r; x <= tx + r; x++) {
        if (Math.max(Math.abs(x - tx), Math.abs(y - ty)) !== r || x < 0 || y < 0 || x >= W || y >= H) continue;
        const i = y * W + x;
        if (!world.walk[i] || world.comp[i] !== c0) continue;
        const o = world.occ[i], u = o && world.unitById(o);
        if (u && !u.moving && !selection.includes(u)) continue;
        ring.push([Math.hypot(x - tx, y - ty), i]);
      }
      ring.sort((a, b) => a[0] - b[0]);
      for (const [, i] of ring) { out.push(i); if (out.length >= n) break; }
    }
    return out;
  }
  function moveGroup(units, tx, ty, attackMove) {
    if (!units.length) return false;
    if (units.length === 1) return attackMove ? units[0].orderAttackMove(tx, ty) : units[0].orderMove(tx, ty);
    const tiles = spreadTiles(tx, ty, units.length, units[0].tile);
    const W = world.W, order = [...units].sort((a, b) => Math.hypot(a.tx - tx, a.ty - ty) - Math.hypot(b.tx - tx, b.ty - ty));
    let ok = false;
    order.forEach((u, k) => {
      const i = tiles[k] ?? ty * W + tx;
      ok = (attackMove ? u.orderAttackMove(i % W, (i / W) | 0) : u.orderMove(i % W, (i / W) | 0)) || ok;
    });
    return ok;
  }

  function onTap(sx, sy, button) {
    if (!world) return;
    const [wx, wy] = toWorld(sx, sy);
    const tx = Math.floor(wx / TILE), ty = Math.floor(wy / TILE);
    if (mode === 'rally' && selected && !isUnit(selected)) { setRally(selected, tx, ty, wx, wy); return; }
    const units = myUnits();
    if (units.length) {
      if (mode === 'place') { // (re)position the construction ghost
        const sz = BUILDING_TYPES[placing.type].size;
        placing.at = [tx - Math.floor((sz - 1) / 2), ty - Math.floor((sz - 1) / 2)];
        updateHint();
        return;
      }
      if (menu === 'build' && !mode) { menu = 'main'; renderCommands(); return; } // tap on the map closes the build menu
      const u = unitAt(wx, wy), b = !u && buildingAt(wx, wy);
      const done = () => { setMode(null); refreshPanel(); markAuto(); };
      if (mode === 'repair') {
        const workers = units.filter(isWorker);
        if (b && b.owner === world.me && b.type !== 'mine') {
          if (!b.built) toast('Still under construction');
          else if (b.hp >= b.maxHp) toast('Not damaged');
          else { let ok = false; for (const p of workers) ok = p.orderRepair(b) || ok; markers.push({ x: wx, y: wy, t: 0, ok }); if (!ok) toast('Unreachable'); }
        } else toast('Choose one of your damaged buildings');
        return done();
      }
      if (mode === 'heal') {
        const ks = units.filter(x => x.canHeal && x.canHeal());
        if (!u || u.owner !== world.me) toast('Choose one of your wounded units');
        else if (u.hp >= u.maxHp) toast('Not wounded');
        else if (!ks.some(k => k.mana >= RULES.research.healing.manaPerHp)) toast('Not enough mana');
        else { let ok = false; for (const k of ks) if (k !== u && k.mana >= RULES.research.healing.manaPerHp) { ok = k.orderHeal(u) || ok; if (ok) break; } markers.push({ x: u.x, y: u.y, t: 0, ok }); }
        return done();
      }
      if (mode === 'patrol') {
        const soldiers = units.filter(x => x.def.autoAcquire && !isWorker(x));
        const W = world.W, sp = soldiers.length > 1 ? spreadTiles(tx, ty, soldiers.length, soldiers[0].tile) : null;
        let ok = false;
        soldiers.forEach((x, k) => { const i = sp ? sp[k] : ty * W + tx; ok = (i >= 0 && x.orderPatrol(i % W, (i / W) | 0)) || ok; });
        markers.push({ x: wx, y: wy, t: 0, ok });
        return done();
      }
      if (mode === 'attack') {
        if (u && !(units.length === 1 && u === units[0])) { units.forEach(x => x !== u && x.orderAttack(u)); markers.push({ x: u.x, y: u.y, t: 0, ok: false }); }
        else if (b && b.targetable) { units.forEach(x => x.orderAttack(b)); markers.push({ x: wx, y: wy, t: 0, ok: false }); }
        else if (b) toast("This can't be attacked");
        else {
          moveGroup(units.filter(x => !isWorker(x)), tx, ty, true);
          moveGroup(units.filter(isWorker), tx, ty, false);
          markers.push({ x: wx, y: wy, t: 0, ok: false });
        }
        return done();
      }
      if (mode === 'move' || mode === 'harvest' || button === 2) {
        // smart order: an enemy under the finger means "attack"
        const foe = (u && world.me.hostile(u.owner) && u) || (b && b.targetable && world.me.hostile(b.owner) && b);
        if (foe && mode !== 'harvest') { units.forEach(x => x.orderAttack(foe)); markers.push({ x: wx, y: wy, t: 0, ok: false }); return done(); }
        if (button === 2 && u && !units.includes(u)) { units.forEach(x => x.orderAttack(u)); markers.push({ x: u.x, y: u.y, t: 0, ok: false }); return done(); }
        const workers = units.filter(isWorker), others = units.filter(x => !isWorker(x));
        if (workers.length && button === 2 && b && b.owner === world.me && b.built && b.hp < b.maxHp && b.type !== 'mine') { // right-click: repair
          for (const p of workers) p.orderRepair(b); markers.push({ x: wx, y: wy, t: 0, ok: true }); return done();
        }
        if (workers.length && b && b.type === 'mine' && mode !== 'move') { issueHarvest(b, wx, wy); moveGroup(others, tx, ty); return done(); }
        if (workers.length && b && b.type === 'mine' && mode === 'move' && others.length === 0) { issueHarvest(b, wx, wy); return done(); }
        if (workers.length && (mode === 'harvest' || (button === 2 && world.isTree(ty * world.W + tx)))) { issueChop(tx, ty, wx, wy); moveGroup(others, tx, ty); return done(); }
        if (mode === 'harvest') { toast('Choose a gold mine or a forest'); markers.push({ x: wx, y: wy, t: 0, ok: false }); return done(); }
        issueMove(tx, ty, wx, wy);
        return done();
      }
    }
    setSelection([unitAt(wx, wy) || buildingAt(wx, wy)].filter(Boolean));
  }

  // rally point of a production building: a tile, a gold mine or a patch of forest
  function setRally(b, tx, ty, wx, wy) {
    const m = buildingAt(wx, wy), W = world.W;
    if (m && m.type === 'mine') b.rally = { kind: 'mine', mine: m };
    else if (m === b) b.rally = null; // tap on the building itself clears it
    else if (world.isTree(ty * W + tx)) b.rally = { kind: 'wood', tile: ty * W + tx };
    else b.rally = { kind: 'tile', tile: Math.max(0, Math.min(W - 1, tx)) + Math.max(0, Math.min(world.H - 1, ty)) * W };
    markers.push({ x: wx, y: wy, t: 0, ok: true, gold: b.rally && b.rally.kind === 'mine', wood: b.rally && b.rally.kind === 'wood' });
    setMode(null); refreshPanel();
  }
  // a freshly trained unit heads for the rally point (workers start harvesting there)
  function applyRally(u, b) {
    const r = b.rally, W = world.W;
    if (!r) return;
    if (r.kind === 'mine') {
      if (r.mine.removed || r.mine.gold <= 0) { b.rally = null; return; }
      if (u.def.worker) u.orderHarvest(r.mine); else u.orderMove(r.mine.tx + 1, r.mine.ty + r.mine.h);
    } else if (r.kind === 'wood') {
      const tree = world.findTreeNear(r.tile % W, (r.tile / W) | 0, world.comp[u.tile]);
      if (u.def.worker && tree >= 0) u.orderChop(tree); else u.orderMove(r.tile % W, (r.tile / W) | 0);
    } else u.orderMove(r.tile % W, (r.tile / W) | 0);
  }

  function issueChop(tx, ty, wx, wy) {
    const workers = myUnits().filter(isWorker), W = world.W;
    const tree = world.findTreeNear(tx, ty, world.comp[workers[0].tile]);
    const near = tree >= 0 && Math.max(Math.abs(tree % W - tx), Math.abs(((tree / W) | 0) - ty)) <= 3;
    if (!near) { toast('Choose a gold mine or a forest'); markers.push({ x: wx, y: wy, t: 0, ok: false }); return; }
    let ok = false;
    for (const p of workers) ok = p.orderChop(tree) || ok;
    if (!ok) toast('Forest unreachable');
    markers.push({ x: (tree % W + .5) * TILE, y: (((tree / W) | 0) + .5) * TILE, t: 0, ok, wood: true });
  }
  function issueMove(tx, ty, wx, wy) {
    const ok = moveGroup(myUnits(), tx, ty);
    markers.push({ x: wx, y: wy, t: 0, ok });
  }
  function issueHarvest(mine, wx, wy) {
    if (mine.gold <= 0) { toast('This mine is depleted'); return; }
    let ok = false;
    for (const p of myUnits().filter(isWorker)) ok = p.orderHarvest(mine) || ok;
    if (!ok) toast('Mine unreachable');
    markers.push({ x: wx, y: wy, t: 0, ok, gold: true });
  }

  // ---------- warnings (tap = go there) ----------
  const alertBox = $('#alerts');
  let lastAlert = null;
  function showAlert(msg, x, y) {
    const ok = /complete|ready/.test(msg);
    lastAlert = { x, y };
    const el = document.createElement('button');
    el.className = 'alert wc-box' + (ok ? ' ok' : '');
    el.innerHTML = `<span></span><em>Go ›</em>`; el.firstChild.textContent = msg;
    el.onclick = () => { centerOn(x, y); markers.push({ x, y, t: 0, ok }); el.remove(); };
    alertBox.prepend(el);
    while (alertBox.children.length > 3) alertBox.lastChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 450); }, 6000);
  }
  function goToLastAlert() { if (lastAlert) { centerOn(lastAlert.x, lastAlert.y); markers.push({ x: lastAlert.x, y: lastAlert.y, t: 0, ok: true }); } }

  // ---------- toast ----------
  let toastTimer = 0;
  function toast(msg) {
    const t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 1800);
  }

  // ---------- HUD (gold / wood / food) ----------
  function drawResIcon(cv, key) {
    const [x, y, w, h] = RES_ICON[key], c = cv.getContext('2d');
    cv.width = w; cv.height = h; c.imageSmoothingEnabled = false;
    c.drawImage(IMG.resources, x, y, w, h, 0, 0, w, h);
  }
  let hudFood = '';
  function drawFoodIcon(cv) { // a tiny farm, from the buildings sheet
    const [x, y, w, h] = BUILDING_TYPES.farm.rect, c = cv.getContext('2d');
    cv.width = 36; cv.height = 36; c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high';
    c.drawImage(IMG.buildings, x, y, w, h, 0, 0, 36, 36);
  }
  // "casino" counters: when a value changes, the digits roll quickly from the old value to the new
  // one (in steps of 10 for gold / lumber, 1 for food) instead of jumping.
  const ROLL_TIME = 0.45;
  class Roller {
    constructor(step) { this.step = step; this.shown = null; this.from = 0; this.to = 0; this.t = 1; }
    set(v) {
      if (this.shown === null) { this.shown = this.to = v; this.t = 1; return; }
      if (v === this.to) return;
      this.from = this.shown; this.to = v; this.t = 0;
    }
    reset() { this.shown = null; }
    tick(dt) { // returns the value to display
      if (this.t >= 1) return (this.shown = this.to);
      this.t = Math.min(1, this.t + dt / ROLL_TIME);
      const e = 1 - (1 - this.t) ** 3, v = this.from + (this.to - this.from) * e;
      this.shown = this.t >= 1 ? this.to : Math.round(v / this.step) * this.step;
      return this.shown;
    }
    get rolling() { return this.t < 1; }
  }
  const roll = { gold: new Roller(10), wood: new Roller(10), used: new Roller(1), supply: new Roller(1) };
  let hudLast = performance.now(), hudTxt = { gold: '', wood: '' };
  function updateHud() {
    if (!world) return;
    const now = performance.now(), dt = Math.min(0.1, (now - hudLast) / 1000); hudLast = now;
    for (const [key, v] of [['gold', world.me.gold], ['wood', world.me.wood]]) {
      const r = roll[key], up = r.shown !== null && v > r.to;
      r.set(v);
      const el = $('#' + key + 'Val'), txt = r.tick(dt).toLocaleString('en-US');
      if (txt !== hudTxt[key]) { el.textContent = txt; hudTxt[key] = txt; }
      if (up) { el.classList.remove('bump'); void el.offsetWidth; el.classList.add('bump'); }
      el.classList.toggle('rolling', r.rolling);
    }
    const f = world.food(world.me);
    roll.used.set(f.used); roll.supply.set(f.supply);
    const ft = `${roll.used.tick(dt)}/${roll.supply.tick(dt)}`;
    if (ft !== hudFood) { const el = $('#foodVal'); el.textContent = ft; el.classList.toggle('full', f.used >= f.supply); hudFood = ft; }
    if (menu === 'build') for (const b of cmdGrid.querySelectorAll('.cmd')) {
      const t = b.dataset.cmd.startsWith('b:') && BUILDING_TYPES[b.dataset.cmd.slice(2)].cost;
      if (t) b.classList.toggle('poor', world.me.gold < t.gold || world.me.wood < t.wood);
    }
  }

  // ---------- selection & command panel ----------
  // Each command button holds a 32x32 icon slot: replace .icon-ph with <img src="icons/xxx.png"> later.
  const COMMANDS = {
    peon: [
      { id: 'move', label: 'Move', ph: 'MOV' },
      { id: 'stop', label: 'Stop', ph: 'STP' },
      { id: 'harvest', label: 'Harvest', ph: 'HRV' },
      { id: 'build', label: 'Build', ph: 'BLD' },
      { id: 'attack', label: 'Attack', ph: 'ATK' },
      { id: 'repair', label: 'Repair', ph: 'REP', hold: true },
    ],
    footman: [
      { id: 'move', label: 'Move', ph: 'MOV' },
      { id: 'stop', label: 'Stop', ph: 'STP' },
      { id: 'attack', label: 'Attack', ph: 'ATK' },
      { id: 'guard', label: 'Guard', ph: 'GRD', hold: true },
    ],
    knight: [
      { id: 'move', label: 'Move', ph: 'MOV' },
      { id: 'stop', label: 'Stop', ph: 'STP' },
      { id: 'attack', label: 'Attack', ph: 'ATK' },
      { id: 'guard', label: 'Guard', ph: 'GRD', hold: true },
      { id: 'heal', label: 'Healing', ph: 'HEA', hold: true, spell: 'healing' },
    ],
    researching: [{ id: 'cancelRes', label: 'Cancel research', ph: '✕' }],
    stables: [
      { id: 'train:knight', label: 'Knight', ph: 'KNT', unit: 'knight' },
      { id: 'rally', label: 'Rally point', ph: 'RLY' },
    ],
    blacksmith: [
      { id: 'res:swords1', label: 'Upgrade Swords (+2 damage)', ph: 'SW1', research: 'swords1' },
      { id: 'res:swords2', label: 'Upgrade Swords (+2 damage)', ph: 'SW2', research: 'swords2' },
      { id: 'res:shields1', label: 'Upgrade Shields (+2 armor)', ph: 'SH1', research: 'shields1' },
      { id: 'res:shields2', label: 'Upgrade Shields (+2 armor)', ph: 'SH2', research: 'shields2' },
    ],
    lumbermill: [
      { id: 'res:arrows1', label: 'Upgrade Arrows (+1 damage)', ph: 'AR1', research: 'arrows1' },
      { id: 'res:arrows2', label: 'Upgrade Arrows (+1 damage)', ph: 'AR2', research: 'arrows2' },
    ],
    archer: [
      { id: 'move', label: 'Move', ph: 'MOV' },
      { id: 'stop', label: 'Stop', ph: 'STP' },
      { id: 'attack', label: 'Attack', ph: 'ATK' },
      { id: 'guard', label: 'Guard', ph: 'GRD', hold: true },
    ],
    peonBuild: [
      { id: 'b:farm', label: 'Farm', ph: 'FRM', build: 'farm' },
      { id: 'b:barracks', label: 'Barracks', ph: 'BRK', build: 'barracks' },
      { id: 'b:townhall', label: 'Town Hall', ph: 'TWH', build: 'townhall' },
      { id: 'b:lumbermill', label: 'Lumber Mill', ph: 'LMB', build: 'lumbermill' },
      { id: 'b:scouttower', label: 'Scout Tower', ph: 'TWR', build: 'scouttower' },
      { id: 'b:blacksmith', label: 'Blacksmith', ph: 'BSM', build: 'blacksmith' },
      { id: 'b:stables', label: 'Stables', ph: 'STB', build: 'stables' },
      { id: 'back', label: 'Cancel', ph: '◀' },
    ],
    townhall: [
      { id: 'train:peon', label: 'Peasant', ph: 'PEO', unit: 'peon' },
      { id: 'rally', label: 'Rally', ph: 'RLY' },
      { id: 'upgrade', label: 'Keep', ph: 'UPG', off: true },
    ],
    barracks: [
      { id: 'train:footman', label: 'Footman', ph: 'FTM', unit: 'footman' },
      { id: 'train:archer', label: 'Archer', ph: 'ARC', unit: 'archer' },
      { id: 'res:healing', label: 'Research Healing', ph: 'HEA', research: 'healing' },
      { id: 'rally', label: 'Rally', ph: 'RLY' },
    ],
    scouttower: [
      { id: 'up:guardtower', label: 'Guard Tower', ph: 'GTW', upgrade: 'guardtower' },
      { id: 'up:cannontower', label: 'Cannon Tower', ph: 'CTW', upgrade: 'cannontower' },
    ],
    upgrading: [{ id: 'cancelUp', label: 'Cancel', ph: '✕' }],
    site: [{ id: 'cancelBuild', label: 'Cancel construction', ph: '✕' }],
    guardtower: [], cannontower: [],
    farm: [], mine: [], none: [],
  };
  let selection = [];   // selected entities (units and/or buildings)
  let selected = null;  // the entity when exactly one is selected
  let menu = 'main';    // peon sub-menu: 'main' | 'build'
  let placing = null;   // {type, at:[tx,ty]} while choosing a construction spot
  const costTxt = c => `${c.gold} gold · ${c.wood} lumber`;
  const cmdGrid = $('#commands');

  function commandKey(e) {
    if (!isMine(e)) return 'none';
    if (isUnit(e)) return isWorker(e) ? 'peon' : e.type;
    if (e.upgrading) return 'upgrading';
    if (e.researching) return 'researching';
    return e.built ? e.type : 'site';
  }
  // single selection: its commands; several units: only the commands they all share
  function currentCommands() {
    if (selected) return COMMANDS[commandKey(selected) === 'peon' && menu === 'build' ? 'peonBuild' : commandKey(selected)] || [];
    const units = myUnits();
    if (!units.length) return [];
    const lists = [...new Set(units.map(commandKey))].map(k => COMMANDS[k] || []);
    return lists[0].filter(c => c.id !== 'build' && lists.every(l => l.some(d => d.id === c.id)));
  }
  function renderCommands() {
    const list = currentCommands();
    cmdGrid.innerHTML = list.map(c => {
      const cost = (c.build && BUILDING_TYPES[c.build].cost) || (c.unit && UNIT_TYPES[c.unit].cost) || (c.upgrade && BUILDING_TYPES[c.upgrade].cost) ||
        (c.research && RULES.research[c.research]);
      const poor = cost && (world.me.gold < cost.gold || world.me.wood < cost.wood);
      const req = (c.unit && UNIT_TYPES[c.unit].requires) || (c.upgrade && BUILDING_TYPES[c.upgrade].requires), locked = req && !world.hasBuilt(world.me, req);
      const st = iconStyle(c.id === 'attack' ? attackIcon() : CMD_ICON[c.id], world.me);
      const done = c.research && world.hasResearched(world.me, c.research);
      const noSpell = c.spell && !world.hasResearched(world.me, c.spell);
      const tip = `${c.label}${cost && !done ? ' — ' + costTxt(cost) : ''}${locked ? ` (requires a ${BUILDING_TYPES[req].name})` : ''}${done ? ' (done)' : ''}${noSpell ? ` (research ${RULES.research[c.spell].name} first)` : ''}${c.off ? ' (soon)' : ''}`;
      if (done) return '';
      if (c.research && RULES.research[c.research].after && !world.hasResearched(world.me, RULES.research[c.research].after)) return ''; // next level later
      if (c.research && world.buildings.some(x => x !== selected && x.owner === world.me && x.researching && x.researching.key === c.research)) return '';
      return `
      <button class="cmd${poor && !done ? ' poor' : ''}${locked || noSpell ? ' locked' : ''}" data-cmd="${c.id}" data-hold="${c.hold ? 1 : 0}" ${c.off ? 'disabled' : ''} title="${tip}" aria-label="${tip}">
        <span class="icon-ph${st ? ' has-icon' : ''}" data-icon="${c.id}" style="${st}"><b>${c.ph}</b><small>${c.label}</small></span>
      </button>`;
    }).join('');
    cmdGrid.classList.toggle('empty', !list.length);
    for (const b of cmdGrid.querySelectorAll('.cmd')) b.classList.toggle('active', b.dataset.cmd === mode);
    markAuto();
  }
  // long press on a command (mobile-friendly automatic actions):
  //   Repair → auto-repair on/off for the selected peasants; Guard → guard the current spot
  const CMD_HOLD_MS = 450;
  let holdTimer = 0, holdDone = false;
  function holdAction(id) {
    const units = myUnits();
    if (id === 'repair') {
      const ws = units.filter(isWorker), on = !ws.every(p => p.autoRepair);
      ws.forEach(p => p.autoRepair = on);
      toast(on ? 'Auto-repair on' : 'Auto-repair off');
    }
    if (id === 'heal') {
      const ks = units.filter(u => u.def.spells && u.def.spells.includes('healing'));
      if (!world.hasResearched(world.me, 'healing')) toast('Research Healing at the barracks first');
      else { const on = !ks.every(k => k.autoHeal); ks.forEach(k => k.autoHeal = on); toast(on ? 'Auto-healing on' : 'Auto-healing off'); }
    }
    if (id === 'guard') {
      const sold = units.filter(u => u.def.autoAcquire && !isWorker(u));
      sold.forEach(u => u.orderHold());
      for (const u of sold) markers.push({ x: u.x, y: u.y, t: 0, ok: true });
      toast(sold.length > 1 ? 'Guarding this position' : 'Guarding');
    }
    setMode(null); markAuto(); refreshPanel();
    if (navigator.vibrate) try { navigator.vibrate(30); } catch (e) { }
  }
  // the blinking green frame shows an automatic behaviour that is on
  function markAuto() {
    const units = myUnits(), ws = units.filter(isWorker), sold = units.filter(u => u.def.autoAcquire && !isWorker(u));
    for (const b of cmdGrid.querySelectorAll('.cmd')) {
      const id = b.dataset.cmd;
      const ks = units.filter(u => u.def.spells);
      b.classList.toggle('auto', (id === 'repair' && ws.length > 0 && ws.every(p => p.autoRepair)) ||
        (id === 'heal' && ks.length > 0 && ks.every(k => k.autoHeal)) ||
        (id === 'guard' && sold.length > 0 && sold.every(u => u.guard)));
    }
  }
  cmdGrid.addEventListener('pointerdown', e => {
    const b = e.target.closest('.cmd'); holdDone = false; clearTimeout(holdTimer);
    if (!b || b.disabled || b.dataset.hold !== '1') return;
    holdTimer = setTimeout(() => { holdDone = true; b.classList.add('pressed'); holdAction(b.dataset.cmd); setTimeout(() => b.classList.remove('pressed'), 200); }, CMD_HOLD_MS);
  });
  for (const ev of ['pointerup', 'pointercancel', 'pointerleave']) cmdGrid.addEventListener(ev, () => clearTimeout(holdTimer));
  cmdGrid.addEventListener('contextmenu', e => e.preventDefault());
  cmdGrid.addEventListener('click', e => {
    if (holdDone) { holdDone = false; return; } // the long press already acted
    const b = e.target.closest('.cmd'); if (!b || b.disabled || !selection.length) return;
    const id = b.dataset.cmd;
    if (id === 'move') setMode(mode === 'move' ? null : 'move');
    if (id === 'harvest') setMode(mode === 'harvest' ? null : 'harvest');
    if (id === 'attack') setMode(mode === 'attack' ? null : 'attack');
    if (id === 'repair') setMode(mode === 'repair' ? null : 'repair');
    if (id === 'guard') setMode(mode === 'patrol' ? null : 'patrol');
    if (id === 'heal') {
      if (!world.hasResearched(world.me, 'healing')) toast('Research Healing at the barracks first');
      else setMode(mode === 'heal' ? null : 'heal');
    }
    if (id.startsWith('res:') && selected) { const r = world.research(selected, world.me, id.slice(4)); if (r !== true) toast(r); else { renderCommands(); updateHud(); panelKey = ''; } }
    if (id === 'cancelRes' && selected && world.cancelResearch(selected, world.me)) { renderCommands(); updateHud(); panelKey = ''; }
    if (id === 'stop') { myUnits().forEach(u => u.stop()); setMode(null); markAuto(); }
    if (id.startsWith('train:') && selected) train(selected, id.slice(6));
    if (id.startsWith('up:') && selected) {
      const r = world.upgrade(selected, world.me, id.slice(3));
      if (r !== true) toast(r); else { renderCommands(); updateHud(); }
    }
    if (id === 'cancelUp' && selected && world.cancelUpgrade(selected, world.me)) { renderCommands(); updateHud(); }
    if (id === 'cancelBuild' && selected && world.cancelConstruction(selected, world.me)) { toast('Construction cancelled'); updateHud(); }
    if (id === 'rally') setMode(mode === 'rally' ? null : 'rally');
    if (id === 'build') { setMode(null); menu = 'build'; renderCommands(); }
    if (id === 'back') { setMode(null); menu = 'main'; renderCommands(); }
    if (id.startsWith('b:')) {
      const type = id.slice(2), cost = BUILDING_TYPES[type].cost;
      if (world.me.gold < cost.gold) toast('Not enough gold');
      else if (world.me.wood < cost.wood) toast('Not enough lumber');
      else { placing = { type, at: null }; setMode('place'); }
    }
    refreshPanel();
  });

  function train(b, type) {
    const r = world.train(b, world.me, type);
    if (r !== true) toast(r);
    updateHud();
  }

  const confirmBtn = $('#confirmMode');
  function updateHint() {
    let txt = 'Choose a destination', canConfirm = null;
    if (mode === 'harvest') txt = 'Choose a gold mine or a forest';
    if (mode === 'attack') txt = 'Choose a unit or a building';
    if (mode === 'rally') txt = 'Rally point: ground, gold mine or forest';
    if (mode === 'repair') txt = 'Choose a damaged building';
    if (mode === 'heal') txt = 'Choose a wounded unit to heal';
    if (mode === 'patrol') txt = 'Patrol to… (hold Guard to stay here)';
    if (mode === 'place') {
      const def = BUILDING_TYPES[placing.type];
      if (!placing.at) txt = `${def.name}: choose the site`;
      else {
        canConfirm = world.canPlace(placing.type, placing.at[0], placing.at[1], selected);
        txt = canConfirm ? `${def.name} · ${costTxt(def.cost)}` : "Can't build there";
      }
    }
    $('#modeText').textContent = txt;
    confirmBtn.hidden = canConfirm === null;
    confirmBtn.disabled = !canConfirm;
  }
  function setMode(m) {
    const rallyOk = m === 'rally' && selected && !isUnit(selected) && isMine(selected) && selected.def.trains;
    mode = rallyOk || (myUnits().length && m !== 'rally' && (m !== 'place' || selected)) ? m : null;
    if (mode !== 'place') placing = null;
    hint.classList.toggle('show', !!mode);
    updateHint();
    for (const b of cmdGrid.querySelectorAll('.cmd')) b.classList.toggle('active', b.dataset.cmd === mode || (placing && b.dataset.cmd === 'b:' + placing.type));
    canvas.classList.toggle('targeting', !!mode);
  }
  $('#cancelMode').addEventListener('click', () => {
    const wasPlacing = mode === 'place';
    setMode(null);
    if (wasPlacing) { menu = 'main'; renderCommands(); }
  });
  confirmBtn.addEventListener('click', () => {
    if (mode !== 'place' || !placing.at || !selected) return;
    const [tx, ty] = placing.at, type = placing.type;
    if (!world.canPlace(type, tx, ty, selected)) { toast("Can't build there"); return; }
    const r = world.orderBuild(selected, type, tx, ty), ok = r === true;
    if (!ok) toast(r);
    const s = BUILDING_TYPES[type].size;
    markers.push({ x: (tx + s / 2) * TILE, y: (ty + s / 2) * TILE, t: 0, ok });
    setMode(null); menu = 'main'; renderCommands(); refreshPanel();
  });

  function setSelection(list, groupIdx = -1) {
    selection = list.filter(Boolean);
    selected = selection.length === 1 ? selection[0] : null;
    activeGroup = groupIdx;
    menu = 'main'; placing = null;
    const panel = $('#panel');
    panel.classList.toggle('has-sel', selection.length > 0);
    panel.classList.toggle('multi', selection.length > 1);
    if (!selection.length) renderQuick(true);
    renderCommands();
    setMode(null);
    drawPortrait();
    renderList();
    renderGroups();
    panelKey = '';
    refreshPanel();
  }
  const select = e => setSelection(e ? [e] : []);

  // ---------- icons (icons.png: 10 x 18 grid of 46x38 icons, 49 / 41 px apart) ----------
  const ICON_SHEET = { x0: 6, y0: 5, dx: 49, dy: 41, w: 46, h: 38, W: 500, H: 745 };
  const ICONS = { // [row, column] in the sheet
    peon: [0, 0], footman: [0, 2], archer: [0, 4], knight: [1, 0], heal: [10, 7],
    farm: [3, 8], blacksmith: [4, 5], stables: [5, 6], swords1: [11, 6], swords2: [11, 7], shields1: [16, 4], shields2: [16, 5], arrows1: [12, 4], arrows2: [12, 5], scouttower: [6, 0], guardtower: [7, 5], cannontower: [7, 6], townhall: [4, 0], barracks: [4, 2], lumbermill: [4, 4], mine: [7, 4], keep: [6, 6],
    move: [8, 3], repair: [8, 5], harvest: [8, 6], build: [8, 7], buildAdv: [8, 8], returnGoods: [8, 9],
    cancel: [9, 1], attackSword: [11, 6], attackArrow: [12, 4], stop: [16, 4], patrol: [17, 0], stand: [17, 2], guard: [17, 7],
  };
  const iconSheets = {};
  function iconSheetURL(owner) { // team-coloured copy for other players when the browser allows it
    const team = owner ? owner.team : SHEET_TEAM;
    if (team === SHEET_TEAM) return ASSETS.icons;
    if (!iconSheets[team]) {
      const c = recolorSheet(IMG.icons, team);
      try { iconSheets[team] = c.toDataURL ? c.toDataURL() : ASSETS.icons; } catch (e) { iconSheets[team] = ASSETS.icons; }
    }
    return iconSheets[team];
  }
  // inline style that turns an .icon-ph box into the icon (scales to the box size)
  function iconStyle(name, owner) {
    const rc = ICONS[name]; if (!rc) return '';
    const S = ICON_SHEET, x = S.x0 + rc[1] * S.dx, y = S.y0 + rc[0] * S.dy;
    return `background-image:url(${iconSheetURL(owner)});background-size:${(S.W / S.w * 100).toFixed(3)}% ${(S.H / S.h * 100).toFixed(3)}%;` +
      `background-position:${(x / (S.W - S.w) * 100).toFixed(3)}% ${(y / (S.H - S.h) * 100).toFixed(3)}%`;
  }
  function setIcon(el, name, owner, fallback) {
    const st = iconStyle(name, owner);
    el.setAttribute('style', st); el.classList.toggle('has-icon', !!st);
    el.textContent = st ? '' : fallback;
  }
  const entityIcon = e => isUnit(e) ? e.type : e.type;
  const CMD_ICON = { move: 'move', stop: 'stop', harvest: 'harvest', build: 'build', repair: 'repair', patrol: 'patrol', stand: 'stand',
    back: 'cancel', rally: 'move', upgrade: 'keep', knight: 'knight', 'b:farm': 'farm', 'b:barracks': 'barracks', 'b:townhall': 'townhall',
    'b:lumbermill': 'lumbermill', 'b:scouttower': 'scouttower', 'up:guardtower': 'guardtower', 'up:cannontower': 'cannontower', cancelUp: 'cancel', cancelBuild: 'cancel', 'train:peon': 'peon', 'train:footman': 'footman', 'train:archer': 'archer', 'train:knight': 'knight', heal: 'heal', 'res:healing': 'heal', 'res:swords1': 'swords1', 'res:swords2': 'swords2', 'res:shields1': 'shields1', 'res:shields2': 'shields2', 'res:arrows1': 'arrows1', 'res:arrows2': 'arrows2', 'b:blacksmith': 'blacksmith', 'b:stables': 'stables', cancelRes: 'cancel', guard: 'guard' };
  const attackIcon = () => { const u = selected && isUnit(selected) ? selected : myUnits()[0]; return u && u.def.missile ? 'attackArrow' : 'attackSword'; };

  // icon placeholders (real 32x32 icons will replace the codes later)
  const ICON_CODE = { townhall: 'TWH', barracks: 'BRK', farm: 'FRM', mine: 'MIN', lumbermill: 'LMB', blacksmith: 'BSM', stables: 'STB', scouttower: 'TWR', guardtower: 'GTW', cannontower: 'CTW' };
  const iconCode = e => isUnit(e) ? e.def.ph : (ICON_CODE[e.type] || '?');
  const portrait = $('#portrait');
  function drawPortrait() { if (selected) setIcon(portrait, entityIcon(selected), selected.owner, iconCode(selected)); else setIcon(portrait, null, null, '—'); }

  // several entities: a list of small cards (tap = select it alone, ✕ = remove from the group)
  const selList = $('#selList');
  function renderList() {
    if (selection.length < 2) { selList.innerHTML = ''; return; }
    const head = activeGroup >= 0 ? `Group ${activeGroup + 1} · ${selection.length}` : `${selection.length} selected`;
    selList.innerHTML = `<div class="list-head">${head}</div><div class="cards">` + selection.map((e, i) => `
      <div class="card" data-i="${i}" title="${e.name}">
        <div class="icon-ph${ICONS[entityIcon(e)] ? ' has-icon' : ''}" style="${iconStyle(entityIcon(e), e.owner)}">${iconCode(e)}</div>
        <div class="mini-hp"><i></i></div>
        ${activeGroup >= 0 ? `<button class="rm" data-rm="${i}" aria-label="Remove from group">✕</button>` : ''}
      </div>`).join('') + '</div>';
    updateListHp();
  }
  function updateListHp() {
    selList.querySelectorAll('.card').forEach((card, i) => {
      const e = selection[i]; if (!e) return;
      const r = e.maxHp ? e.hp / e.maxHp : 1;
      const bar = card.querySelector('.mini-hp i');
      bar.style.width = (r * 100) + '%';
      bar.style.background = r > 0.6 ? '#3f8f3a' : r > 0.3 ? '#d4a514' : '#d6452f';
    });
  }
  selList.addEventListener('click', e => {
    const rm = e.target.closest('[data-rm]');
    if (rm) {
      const ent = selection[+rm.dataset.rm], g = activeGroup;
      groups[g] = groups[g].filter(x => x !== ent);
      setSelection(selection.filter(x => x !== ent), groups[g].length ? g : -1);
      return;
    }
    const card = e.target.closest('.card');
    if (card) select(selection[+card.dataset.i]);
  });

  // production queue (all 5 slots; the first one is in progress). Tap = cancel and refund.
  const queueBox = $('#queue');
  let queueKey = '';
  function renderQueue(e) {
    const show = e && !isUnit(e) && e.built && e.def.trains && isMine(e) && e.queue.length > 0;
    const key = show ? e.id + ':' + e.queue.join(',') : '';
    if (key === queueKey) return;
    queueKey = key; queueBox.hidden = !show;
    if (!show) { queueBox.innerHTML = ''; return; }
    let html = '';
    for (let i = 0; i < 5; i++) {
      const t = e.queue[i];
      if (!t) { html += `<button class="q empty" disabled aria-label="Empty slot"></button>`; continue; }
      const st = iconStyle(t, e.owner), name = UNIT_TYPES[t].name;
      html += `<button class="q${i === 0 ? ' cur' : ''}" data-q="${i}" title="Cancel ${name}" aria-label="Cancel ${name}">
        <span class="icon-ph${st ? ' has-icon' : ''}" style="${st}">${st ? '' : UNIT_TYPES[t].ph}</span></button>`;
    }
    queueBox.innerHTML = html;
  }
  queueBox.addEventListener('click', ev => {
    const q = ev.target.closest('[data-q]'); if (!q || !selected) return;
    if (world.cancelTrain(selected, +q.dataset.q, world.me)) { queueKey = ''; panelKey = ''; refreshPanel(); updateHud(); }
  });
  function onUpgraded(b) {
    if (b.owner === world.me) { world.alert(world.me, `${b.name} ready`, b.cx, b.cy); markers.push({ x: b.cx, y: b.cy, t: 0, ok: true, spawn: true }); }
    if (selected === b) { renderCommands(); drawPortrait(); panelKey = ''; }
  }

  let panelKey = '';
  function refreshPanel() {
    if (selection.length > 1) { updateListHp(); renderQueue(null); return; }
    if (!selected) { renderQueue(null); return; }
    const e = selected;
    let bar = null, barTxt = '', gold = false;
    const stats = [];
    if (isUnit(e)) {
      const [a, b] = e.damageRange(), st = e.stats;
      bar = e.hp / e.maxHp; barTxt = `${e.hp}/${e.maxHp}`;
      stats.push(`Armor: ${st.armor}`, `Damage: ${a}-${b}`, `Range: ${st.range}`, `Sight: ${st.sight}`, `Speed: ${Math.round(e.speed / SPEED_TO_PX)}`);
      if (e.carry) stats.push(`Carrying: ${e.carry.amount} ${e.carry.kind === 'gold' ? 'gold' : 'lumber'}`);
      if (e.maxMana) stats.push(`Mana: ${Math.floor(e.mana)}/${e.maxMana}`);
    } else {
      if (e.maxHp) { bar = e.hp / e.maxHp; barTxt = `${Math.round(e.hp)}/${e.maxHp}`; stats.push(`Armor: ${e.armor}`); }
      if (e.def.attack && e.built && !e.upgrading) {
        const a = e.def.attack, lo = Math.max(1, Math.round((a.damage + a.piercing) * RULES.combat.minDamageShare)), hi = a.damage + a.piercing;
        stats.push(`Damage: ${lo}-${hi}`, `Range: ${a.range}`);
      }
      if (e.def.sight && e.built && (e.def.attack || e.def.upgrades)) stats.push(`Sight: ${e.def.sight}`);
      if (!e.built) { stats.push(`Building: ${Math.floor(e.progress * 100)}%`); }
      else if (e.type === 'mine') { gold = true; bar = Math.min(1, e.gold / (e.maxGold || 10000)); barTxt = ''; stats.push(`Gold left: ${e.gold.toLocaleString('en-US')}`); }
      else if (e.def.trains && e.queue.length) stats.push(`Training: ${Math.floor(e.trainT / UNIT_TYPES[e.queue[0]].trainTime * 100)}%`, `Queued: ${e.queue.length}`);
      if (e.def.food && e.owner && e.built) { const f = world.food(e.owner); stats.push(`Food: ${f.used}/${f.supply}`); }
    }
    // production / construction progress, drawn like the original (label, icon, "% Complete" bar)
    let prog = null;
    if (!isUnit(e) && !e.built) prog = { label: 'Building:', icon: entityIcon(e), code: iconCode(e), p: e.progress, owner: e.owner };
    else if (!isUnit(e) && e.researching) { const R = RULES.research[e.researching.key]; prog = { label: 'Researching:', icon: e.researching.key === 'healing' ? 'heal' : e.researching.key, code: 'RES', p: e.researching.t / scaleTime(R.time), owner: e.owner }; }
    else if (!isUnit(e) && e.upgrading) { const to = BUILDING_TYPES[e.upgrading.to]; prog = { label: 'Upgrading:', icon: e.upgrading.to, code: ICON_CODE[e.upgrading.to], p: e.upgrading.t / to.buildTime, owner: e.owner }; }
    else if (!isUnit(e) && e.def.trains && e.queue.length) prog = { label: 'Training:', icon: e.queue[0], code: UNIT_TYPES[e.queue[0]].ph, p: e.trainT / UNIT_TYPES[e.queue[0]].trainTime, owner: e.owner };
    if (prog) stats.splice(0, stats.length, ...stats.filter(t => !/^(Training|Building):/.test(t)));
    const progBox = $('#progress');
    progBox.hidden = !prog;
    if (prog) {
      progBox.querySelector('.prog-label').textContent = prog.label;
      setIcon(progBox.querySelector('.icon-ph'), prog.icon, prog.owner, prog.code);
      progBox.querySelector('.wc-progress i').style.width = (prog.p * 100).toFixed(1) + '%';
      progBox.querySelector('.wc-progress span').textContent = `${Math.floor(prog.p * 100)}% Complete`;
    }
    renderQueue(e);
    $('#panel').classList.toggle('busy', !!prog);
    const key = [e.name, e.status(), bar === null ? '' : bar.toFixed(2), barTxt, stats.join(';')].join('|');
    if (key === panelKey) return;
    panelKey = key;
    $('#selName').textContent = e.name;
    $('#selStatus').textContent = e.status();
    $('.hp').style.visibility = bar === null ? 'hidden' : 'visible';
    $('#selHp').style.width = ((bar || 0) * 100) + '%';
    $('#selHp').classList.toggle('gold', gold);
    $('#selHp').classList.toggle('low', !gold && bar !== null && bar < 0.35);
    $('#selHpTxt').textContent = barTxt;
    const mb = $('#manaBar'), hasMana = !!(e && isUnit(e) && e.maxMana);
    mb.hidden = !hasMana; if (hasMana) $('#selMana').style.width = (e.mana / e.maxMana * 100) + '%';
    $('#selStats').innerHTML = stats.map(t => `<span>${t}</span>`).join('');
  }

  // ---------- groups (saved selections in slots) ----------
  const NGROUPS = 5;
  let groups = Array.from({ length: NGROUPS }, () => []), activeGroup = -1;
  const groupBar = $('#groups'), groupMenu = $('#groupMenu');
  const aliveMember = e => isUnit(e) ? e.alive && !e.removed : !e.removed;
  function renderGroups() {
    const canSave = selection.some(isMine);
    groupBar.innerHTML = groups.map((g, k) => {
      const n = g.length;
      return `<button class="gslot${n ? ' filled' : ''}${k === activeGroup ? ' active' : ''}${!n && canSave ? ' can-save' : ''}" data-g="${k}"
        aria-label="Group ${k + 1}">${n ? `<b>${k + 1}</b><small>${n}</small>` : (canSave ? '+' : `<span>${k + 1}</span>`)}</button>`;
    }).join('');
  }
  function selectGroup(k) {
    groups[k] = groups[k].filter(aliveMember);
    if (!groups[k].length) { renderGroups(); return; }
    const visible = groups[k].filter(e => isUnit(e) ? e.targetable : true);
    setSelection(visible, k);
    const pts = groups[k].map(posOf);
    centerOn(pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length);
  }
  function saveGroup(k, add) {
    const mine = selection.filter(isMine);
    if (!mine.length) { toast('Select units, then tap an empty slot'); return; }
    groups[k] = add ? [...new Set([...groups[k], ...mine])] : mine;
    activeGroup = k;
    toast(`Group ${k + 1}: ${groups[k].length} item${groups[k].length > 1 ? 's' : ''}`);
    setSelection(groups[k].filter(e => isUnit(e) ? e.targetable : true), k);
  }
  let slotHold = null, slotHeld = false;
  groupBar.addEventListener('pointerdown', e => {
    const b = e.target.closest('.gslot'); if (!b) return;
    slotHeld = false;
    slotHold = setTimeout(() => { slotHeld = true; openGroupMenu(+b.dataset.g, b); }, 500);
  });
  ['pointerup', 'pointerleave', 'pointercancel'].forEach(ev => groupBar.addEventListener(ev, () => clearTimeout(slotHold)));
  groupBar.addEventListener('click', e => {
    const b = e.target.closest('.gslot'); if (!b || slotHeld) return;
    const k = +b.dataset.g;
    groups[k] = groups[k].filter(aliveMember);
    if (groups[k].length) selectGroup(k); else saveGroup(k);
  });
  groupBar.addEventListener('contextmenu', e => e.preventDefault());
  function openGroupMenu(k, btn) {
    const canSave = selection.some(isMine), n = groups[k].length;
    groupMenu.innerHTML = `<div class="gm-title">Group ${k + 1}</div>
      <button data-a="replace" ${canSave ? '' : 'disabled'}>${n ? 'Replace with selection' : 'Save selection'}</button>
      <button data-a="add" ${canSave && n ? '' : 'disabled'}>Add selection</button>
      <button data-a="clear" ${n ? '' : 'disabled'}>Clear group</button>`;
    const r = btn.getBoundingClientRect(), sr = stage.getBoundingClientRect();
    groupMenu.style.left = (r.right - sr.left + 8) + 'px'; groupMenu.style.top = (r.top - sr.top) + 'px';
    groupMenu.dataset.g = k; groupMenu.classList.add('show');
  }
  groupMenu.addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b || b.disabled) return;
    const k = +groupMenu.dataset.g;
    if (b.dataset.a === 'replace') saveGroup(k);
    if (b.dataset.a === 'add') saveGroup(k, true);
    if (b.dataset.a === 'clear') { groups[k] = []; if (activeGroup === k) activeGroup = -1; renderGroups(); renderList(); }
    groupMenu.classList.remove('show');
  });
  document.addEventListener('pointerdown', e => { if (!e.target.closest('#groupMenu') && !e.target.closest('.gslot')) groupMenu.classList.remove('show'); });

  // ---------- quick access (shown when nothing is selected) ----------
  // first town hall, barracks and lumber mill, the next idle peasant and the whole army
  const quick = $('#quick');
  let quickSig = '', idleIdx = 0;
  function quickItems() {
    const me = world.me, own = t => world.buildings.find(b => b.owner === me && b.type === t && !b.removed);
    const items = [];
    for (const [t, label] of [['townhall', 'Town Hall'], ['barracks', 'Barracks'], ['lumbermill', 'Lumber Mill']]) {
      const b = own(t); if (b) items.push({ key: t, label, icon: t, owner: me, pick: () => [b] });
    }
    const idle = world.units.filter(u => u.owner === me && u.def.worker && u.targetable && !u.busy && !u.job);
    if (idle.length) items.push({ key: 'idle' + idle.length, label: `Idle (${idle.length})`, icon: 'peon', owner: me, pick: () => [idle[idleIdx++ % idle.length]] });
    const army = world.units.filter(u => u.owner === me && !u.def.worker && u.targetable);
    if (army.length) items.push({ key: 'army' + army.length, label: `Army (${army.length})`, icon: army.some(u => u.type === 'footman') ? 'footman' : army[0].type, owner: me, pick: () => army });
    return items;
  }
  let quickList = [];
  function renderQuick(force) {
    if (!world || selection.length) return;
    quickList = quickItems();
    const sig = quickList.map(q => q.key).join('|');
    if (!force && sig === quickSig) return;
    quickSig = sig;
    quick.innerHTML = quickList.map((q, i) => `
      <button class="quick-item" data-q="${i}" title="${q.label}">
        <span class="icon-ph has-icon" style="${iconStyle(q.icon, q.owner)}"></span><small>${q.label}</small>
      </button>`).join('') || '<span class="hint">Nothing yet</span>';
  }
  quick.addEventListener('click', e => {
    const b = e.target.closest('.quick-item'); if (!b) return;
    const q = quickList[+b.dataset.q]; if (!q) return;
    const list = q.pick().filter(Boolean);
    setSelection(list);
    if (list.length) { const pts = list.map(posOf); centerOn(pts.reduce((a, p) => a + p[0], 0) / pts.length, pts.reduce((a, p) => a + p[1], 0) / pts.length); }
  });

  // drop dead / hidden entities from the selection, dead ones from the groups
  let cleanT = 0;
  function cleanSelection(dt) {
    const keep = selection.filter(e => isUnit(e) ? e.targetable && seen(e) : !e.removed);
    if (keep.length !== selection.length) setSelection(keep, keep.length ? activeGroup : -1);
    if ((cleanT += dt) > 1) {
      cleanT = 0;
      renderQuick();
      let changed = false;
      groups = groups.map(g => { const f = g.filter(aliveMember); if (f.length !== g.length) changed = true; return f; });
      if (changed) renderGroups();
    }
  }

  // ---------- simulation ----------
  function updateConstruction(dt) {
    for (const b of world.buildings) {
      if (b.built) continue;
      b.progress = Math.min(1, b.progress + dt / b.def.buildTime);
      b.hp = Math.min(b.maxHp, b.hp + b.maxHp * 0.9 * dt / b.def.buildTime);
      if (b.progress >= 1) {
        if (b.builder && !b.builder.leaveSite(b)) { b.progress = 0.999; continue; } // wait for room to get out
        b.built = true; b.builder = null;
        if (b.owner && b.owner.stats) b.owner.stats.buildingsBuilt++;
        if (b.owner === world.me) markers.push({ x: b.cx, y: b.cy, t: 0, ok: true, spawn: true });
        b.hp = Math.round(b.hp);
        if (b.owner === world.me) world.alert(world.me, `${b.name} complete`, b.cx, b.cy);
        if (selected === b) { renderCommands(); drawPortrait(); }
      }
    }
  }

  function updateTraining(dt) {
    for (const b of world.buildings) {
      if (!b.def.trains || !b.queue.length || !b.built || b.researching) continue;
      const ut = UNIT_TYPES[b.queue[0]];
      b.trainT += dt;
      if (b.trainT >= ut.trainTime) {
        let spot = world.freeTileAround(b, b.cx, b.bottom + TILE);
        if (spot < 0) { // ring full: closest free tile reachable from the ring
          let ring = -1;
          for (let y = b.ty - 1; y <= b.ty + b.h && ring < 0; y++) for (let x = b.tx - 1; x <= b.tx + b.w; x++)
            if (b.adjacent(x, y) && x >= 0 && y >= 0 && x < world.W && y < world.H && world.walk[y * world.W + x]) { ring = y * world.W + x; break; }
          if (ring >= 0) spot = world.nearestFreeTile(ring % world.W, (ring / world.W) | 0, null, ring);
        }
        if (spot < 0) { b.trainT = ut.trainTime; continue; } // wait for room
        const p = world.spawnUnit(b.queue[0], spot, b.owner); p.dir = 4;
        if (b.owner.stats) b.owner.stats.unitsTrained++;
        applyRally(p, b);
        b.queue.shift(); b.trainT = 0;
        if (b.owner === world.me) markers.push({ x: p.x, y: p.y, t: 0, ok: true, spawn: true });
      }
    }
  }

  // ---------- rendering ----------
  function drawBuilding(b) {
    const [sheet, [sx, sy, w, h]] = b.spriteInfo(), fw = b.w * TILE, fh = b.h * TILE;
    const dx = Math.round(b.tx * TILE + (fw - w) / 2), dy = Math.round(b.ty * TILE + (fh - h) / 2);
    ctx.drawImage(sheetFor(sheet, b.owner), sx, sy, w, h, dx, dy, w, h);
    // fire: small flames below 2/3 of the hit points, big flames below 1/3 (missiles.png)
    const hpRef = b.built ? b.maxHp : b.maxHp * (0.1 + 0.9 * b.progress); // what a healthy site would have
    if (b.maxHp && b.hp < hpRef * 2 / 3 && b.hp < b.maxHp * 2 / 3) {
      const big = b.hp < hpRef / 3, frames = big ? FIRE_BIG : FIRE_SMALL;
      const [fx, fy, fw2, fh2] = frames[Math.floor(world.time * (big ? 9 : 10) + b.id * 3) % frames.length];
      const by = b.cy + (big ? 14 : 8);
      ctx.drawImage(IMG.missiles, fx, fy, fw2, fh2, Math.round(b.cx - fw2 / 2), Math.round(by - fh2), fw2, fh2);
    }
    if (b.built && b.maxHp && b.hp < b.maxHp) { // damaged building: health bar
      const r = b.hp / b.maxHp, bw = Math.min(fw - 8, 56), bx = b.cx - bw / 2, by = b.ty * TILE + 2;
      ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(bx - 1, by - 1, bw + 2, 5);
      ctx.fillStyle = r > 0.6 ? '#3cff3c' : r > 0.3 ? '#ffd23c' : '#ff4a3c'; ctx.fillRect(bx, by, bw * r, 3);
    }
    if (!b.built) { // small progress bar under the site
      const bw = Math.min(fw - 8, 56), bx = b.cx - bw / 2, by = b.bottom - 7;
      ctx.fillStyle = 'rgba(0,0,0,.6)'; ctx.fillRect(bx - 1, by - 1, bw + 2, 5);
      ctx.fillStyle = '#3cff3c'; ctx.fillRect(bx, by, bw * b.progress, 3);
    }
  }
  function drawUnit(u) {
    const { sheet, f, flip, alpha } = u.frame();
    if (!f) return;
    const [sx, sy, w, h, ax, ay] = f;
    const dx = Math.round(flip ? u.x - (w - ax) : u.x - ax), dy = Math.round(u.y - 2 - ay);
    if (alpha < 1) ctx.globalAlpha = Math.max(0, alpha);
    if (flip) {
      ctx.save(); ctx.translate(dx + w, dy); ctx.scale(-1, 1);
      ctx.drawImage(sheetFor(sheet, u.owner), sx, sy, w, h, 0, 0, w, h); ctx.restore();
    } else ctx.drawImage(sheetFor(sheet, u.owner), sx, sy, w, h, dx, dy, w, h);
    ctx.globalAlpha = 1;
    if (u.dying) return;
    if (selection.includes(u) || u.hp < u.maxHp) { // health bar
      const r = u.hp / u.maxHp, bw = 22, bx = Math.round(u.x - bw / 2), by = Math.round(u.y - 24);
      ctx.fillStyle = 'rgba(0,0,0,.65)'; ctx.fillRect(bx - 1, by - 1, bw + 2, 4);
      ctx.fillStyle = r > 0.6 ? '#3cff3c' : r > 0.3 ? '#ffd23c' : '#ff4a3c'; ctx.fillRect(bx, by, Math.ceil(bw * r), 2);
    }
  }

  function draw(dt) {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!world) return;
    const s = cam.z * dpr;
    ctx.setTransform(s, 0, 0, s, -cam.x * s, -cam.y * s);
    ctx.imageSmoothingEnabled = false;
    const x0 = Math.max(0, Math.floor(cam.x)), y0 = Math.max(0, Math.floor(cam.y));
    const x1 = Math.min(mapCanvas.width, Math.ceil(cam.x + vw / cam.z) + 1), y1 = Math.min(mapCanvas.height, Math.ceil(cam.y + vh / cam.z) + 1);
    if (x1 > x0 && y1 > y0) ctx.drawImage(mapCanvas, x0, y0, x1 - x0, y1 - y0, x0, y0, x1 - x0, y1 - y0);

    const px = 1 / cam.z;

    if (selected && isUnit(selected) && selected.path.length) {
      ctx.fillStyle = 'rgba(120,255,120,0.75)';
      const W = world.W;
      for (const i of selected.path) ctx.fillRect((i % W) * TILE + 15, ((i / W) | 0) * TILE + 15, 2, 2);
    }

    // traces of destroyed buildings / mines (ground decals; the explosion itself is drawn on top later)
    for (const d of world.decals) drawDebris(d, false);

    // buildings and visible units, back to front
    const items = [];
    for (const b of world.buildings) items.push([b.bottom, b]);
    for (const u of world.units) if (!u.inside) items.push([u.dying ? u.y - 10000 : u.y + 10, u]);
    items.sort((a, b) => a[0] - b[0]);
    const viewR = cam.x + vw / cam.z, viewB = cam.y + vh / cam.z;
    for (const [, e] of items) {
      if (isUnit(e)) {
        if (!seen(e)) continue;
        if (e.x < cam.x - 40 || e.x > viewR + 40 || e.y < cam.y - 40 || e.y > viewB + 40) continue;
        if (selection.includes(e)) { ctx.strokeStyle = selColor(e); ctx.lineWidth = Math.max(1, 1.5 * px); ctx.strokeRect(e.x - 15, e.y - 16, 30, 32); }
        drawUnit(e);
      } else {
        if ((e.tx + e.w) * TILE < cam.x - 64 || e.tx * TILE > viewR + 64 || (e.ty + e.h) * TILE < cam.y - 64 || e.ty * TILE > viewB + 64) continue;
        drawBuilding(e);
        if (selection.includes(e)) {
          ctx.strokeStyle = selColor(e); ctx.lineWidth = Math.max(1, 1.5 * px);
          ctx.strokeRect(e.tx * TILE + 1, e.ty * TILE + 1, e.w * TILE - 2, e.h * TILE - 2);
        }
      }
    }

    if (mode === 'place' && placing && placing.at) drawGhost();

    for (const d of world.decals) drawDebris(d, true);
    for (const m of world.missiles) drawMissile(m);
    for (const h of world.heals) { // healing: a soft green glow with sparkles rising
      const k = h.t / 0.8, a = 1 - k;
      ctx.save(); ctx.globalAlpha = a * 0.5; ctx.fillStyle = '#7dff6a';
      ctx.beginPath(); ctx.ellipse(h.x, h.y + 6, 12 + 6 * k, 5 + 2 * k, 0, 0, 7); ctx.fill();
      ctx.globalAlpha = a;
      for (let i = 0; i < 6; i++) {
        const ang = i * 1.05 + h.t * 3, r = 9 + 3 * Math.sin(i * 2.1);
        ctx.fillStyle = i % 2 ? '#e8ffe0' : '#6dff5a';
        ctx.fillRect(Math.round(h.x + Math.cos(ang) * r), Math.round(h.y - k * 22 - (i % 3) * 4 + Math.sin(ang) * 3), 2, 2);
      }
      ctx.restore();
    }
    for (const f of world.impacts) { // cannonball explosion (missiles.png, 2nd row)
      const fr = CANNON_IMPACT_FRAMES[Math.min(CANNON_IMPACT_FRAMES.length - 1, Math.floor(f.t / 0.12))], [sx, sy, w, h] = fr;
      ctx.drawImage(IMG.missiles, sx, sy, w, h, Math.round(f.x - w / 2), Math.round(f.y - h / 2), w, h);
    }

    if (fogOn()) { // soft-edged fog: one pixel per tile, smoothed when scaled up
      ctx.imageSmoothingEnabled = true;
      ctx.drawImage(fog.canvas, 0, 0, world.W, world.H, 0, 0, world.W * TILE, world.H * TILE);
      ctx.imageSmoothingEnabled = false;
    }
    if (selected && !isUnit(selected) && isMine(selected) && selected.rally) drawRally(selected);

    for (let k = markers.length - 1; k >= 0; k--) {
      const m = markers[k]; m.t += dt;
      if (m.t > 0.7) { markers.splice(k, 1); continue; }
      const r = 10 * (1 - m.t / 0.7) + 2;
      ctx.strokeStyle = !m.ok ? '#ff5a4d' : m.gold ? '#ffd23c' : m.wood ? '#e0a050' : '#4dff4d'; ctx.lineWidth = 2 * px;
      if (m.spawn) { ctx.beginPath(); ctx.arc(m.x, m.y, 20 * m.t / 0.7 + 6, 0, 7); ctx.stroke(); continue; }
      ctx.beginPath(); ctx.moveTo(m.x - r, m.y - r); ctx.lineTo(m.x + r, m.y + r); ctx.moveTo(m.x + r, m.y - r); ctx.lineTo(m.x - r, m.y + r); ctx.stroke();
    }

    // floating damage numbers
    ctx.font = `bold ${Math.round(11)}px ui-sans-serif, sans-serif`; ctx.textAlign = 'center';
    for (let k = world.fx.length - 1; k >= 0; k--) {
      const f = world.fx[k]; f.t += dt;
      if (f.t > 0.9) { world.fx.splice(k, 1); continue; }
      ctx.globalAlpha = 1 - f.t / 0.9;
      ctx.fillStyle = '#000'; ctx.fillText(f.text, f.x + 1, f.y - f.t * 18 + 1);
      ctx.fillStyle = f.heal ? '#6dff5a' : '#ff5040'; ctx.fillText(f.text, f.x, f.y - f.t * 18);
    }
    ctx.globalAlpha = 1;

    if (gesture && gesture.type === 'rect') { // selection rectangle (screen space)
      const [x0, y0, x1, y1] = gesture.rect;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.fillStyle = 'rgba(60,255,60,.12)'; ctx.strokeStyle = '#3cff3c'; ctx.lineWidth = 1.5;
      ctx.fillRect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
      ctx.strokeRect(Math.min(x0, x1) + .5, Math.min(y0, y1) + .5, Math.abs(x1 - x0), Math.abs(y1 - y0));
    }

    drawMinimap();
  }

  // fire animation frames in missiles.png (bottom-aligned when drawn)
  const FIRE_SMALL = [[605, 124, 30, 22], [637, 124, 30, 23], [669, 123, 30, 24], [702, 123, 29, 25], [734, 121, 29, 26], [768, 122, 28, 25]];
  const FIRE_BIG = [[532, 4, 47, 46], [587, 4, 47, 46], [643, 4, 47, 46], [698, 2, 47, 48], [751, 5, 47, 45],
    [533, 59, 46, 45], [587, 58, 47, 46], [645, 60, 45, 44], [698, 57, 47, 47], [751, 56, 47, 47]];

  function drawMissile(m) {
    if (m.def.ballistic) { // cannonball: straight line, middle-sized ball
      const [sx, sy, w, h] = m.def.frames[1];
      ctx.drawImage(IMG[m.def.sheet], sx, sy, w, h, Math.round(m.x - w / 2), Math.round(m.y - m.h - h / 2), w, h);
      return;
    }
    // 8 directions from the flight angle; the sheet has N..S, the west side is mirrored
    const a = ((m.angle * 180 / Math.PI) + 90 + 360) % 360;           // 0 = north, clockwise
    const d8 = Math.round(a / 45) % 8, col = d8 <= 4 ? d8 : 8 - d8, flip = d8 > 4;
    const [sx, sy, w, h] = m.def.frames[col];
    ctx.save(); ctx.translate(Math.round(m.x), Math.round(m.y)); if (flip) ctx.scale(-1, 1);
    ctx.drawImage(IMG[m.def.sheet], sx, sy, w, h, -w / 2, -h / 2, w, h);
    ctx.restore();
  }

  function drawRally(b) {
    const r = b.rally; if (!r) return;
    const W = world.W;
    let x, y;
    if (r.kind === 'mine') { x = r.mine.cx; y = r.mine.cy; } else { x = (r.tile % W + .5) * TILE; y = (((r.tile / W) | 0) + .5) * TILE; }
    const px = 1 / cam.z;
    ctx.strokeStyle = 'rgba(255,230,120,.8)'; ctx.lineWidth = 1.5 * px; ctx.setLineDash([6 * px, 5 * px]);
    ctx.beginPath(); ctx.moveTo(b.cx, b.cy); ctx.lineTo(x, y); ctx.stroke(); ctx.setLineDash([]);
    // small flag
    ctx.strokeStyle = '#2a1606'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(x, y + 6); ctx.lineTo(x, y - 16); ctx.stroke();
    ctx.fillStyle = r.kind === 'mine' ? '#ffd23c' : r.kind === 'wood' ? '#e0a050' : '#3cff3c';
    ctx.beginPath(); ctx.moveTo(x + 1, y - 16); ctx.lineTo(x + 13, y - 12); ctx.lineTo(x + 1, y - 8); ctx.closePath(); ctx.fill();
    ctx.strokeStyle = '#000'; ctx.lineWidth = 1; ctx.stroke();
  }

  function drawDebris(d, top) {
    const T = DEBRIS_TIMING, sc = d.size / 3; // traces sized for a 3x3 footprint
    if (top) { // explosion: the original sprite sequence, plus the fragments sprite flying out
      if (d.t >= T.boom) return;
      const k = d.t / T.boom, f = Math.max(1, sc * 1.15);
      const [fx, fy, fw, fh] = EXPLOSION_FRAMES[Math.min(EXPLOSION_FRAMES.length - 1, Math.floor(k * EXPLOSION_FRAMES.length))];
      ctx.drawImage(IMG.missiles, fx, fy, fw, fh, Math.round(d.cx - fw * f / 2), Math.round(d.cy + 18 * f - fh * f), Math.round(fw * f), Math.round(fh * f));
      if (k > 0.25) {
        const [, [sx, sy, w, h]] = EXPLOSION_FRAGMENTS, g = (0.8 + 0.9 * k) * Math.max(0.8, sc);
        ctx.globalAlpha = Math.max(0, 1 - k * k);
        ctx.drawImage(IMG.mines, sx, sy, w, h, d.cx - w * g / 2, d.cy - h * g / 2 - 10 * k, w * g, h * g);
        ctx.globalAlpha = 1;
      }
      return;
    }
    if (d.t < T.boom * 0.45) return;
    let t = d.t - T.boom * 0.45, st = d.first;
    while (st < RUBBLE_STAGES.length - 1 && t > T.stages[st]) { t -= T.stages[st]; st++; }
    let alpha = 1;
    if (st === RUBBLE_STAGES.length - 1 && t > T.stages[st]) alpha = Math.max(0, 1 - (t - T.stages[st]) / T.fade);
    const [sheet, [sx, sy, w, h]] = RUBBLE_STAGES[st];
    ctx.globalAlpha = alpha;
    ctx.drawImage(IMG[sheet], sx, sy, w, h, Math.round(d.cx - w / 2), Math.round(d.cy - h / 2), w, h);
    ctx.globalAlpha = 1;
  }

  // selection colour like the original: green = yours, red = enemy, yellow = neutral
  const selColor = e => !e.owner ? '#ffd23c' : e.owner === world.me ? '#3cff3c' : '#ff4a3c';

  function drawGhost() {
    const { type, at: [tx, ty] } = placing, def = BUILDING_TYPES[type], s = def.size;
    const ok = world.canPlace(type, tx, ty, selected);
    const [sx, sy, w, h] = def.rect;
    ctx.globalAlpha = 0.6;
    ctx.drawImage(IMG[def.sheet], sx, sy, w, h, Math.round(tx * TILE + (s * TILE - w) / 2), Math.round(ty * TILE + (s * TILE - h) / 2), w, h);
    ctx.globalAlpha = 1;
    for (let y = ty; y < ty + s; y++) for (let x = tx; x < tx + s; x++) {
      const i = y * world.W + x, good = x >= 0 && y >= 0 && x < world.W && y < world.H && world.walk[i] && !world.bAt[i] && Tiles[world.map[i]].buildable;
      ctx.fillStyle = good ? 'rgba(60,255,60,.22)' : 'rgba(255,60,50,.4)';
      ctx.fillRect(x * TILE, y * TILE, TILE, TILE);
    }
    ctx.strokeStyle = ok ? '#3cff3c' : '#ff5a4d'; ctx.lineWidth = 2 / cam.z;
    ctx.strokeRect(tx * TILE, ty * TILE, s * TILE, s * TILE);
  }

  function drawMinimap() {
    if (!settings.minimap) return;
    const S = mini.width;
    mctx.imageSmoothingEnabled = true;
    mctx.clearRect(0, 0, S, S);
    mctx.drawImage(miniBase, 0, 0, S, S);
    const k = S / (world.W * TILE);
    for (const b of world.buildings) {
      mctx.fillStyle = b.type === 'mine' ? (b.gold > 0 ? '#ffd23c' : '#8a7a50') : b.owner.css;
      mctx.globalAlpha = b.built ? 1 : 0.55;
      mctx.fillRect(b.tx * TILE * k, b.ty * TILE * k, b.w * TILE * k, b.h * TILE * k);
    }
    mctx.globalAlpha = 1;
    if (fogOn()) mctx.drawImage(fog.canvas, 0, 0, S, S);
    for (const u of world.units) if (u.targetable && seen(u)) {
      mctx.fillStyle = u.owner === world.me ? '#3cff3c' : '#ff4a3c';
      mctx.fillRect(u.x * k - 1.5, u.y * k - 1.5, 3, 3);
    }
    mctx.strokeStyle = '#fff'; mctx.lineWidth = 1;
    mctx.strokeRect(cam.x * k + 0.5, cam.y * k + 0.5, vw / cam.z * k, vh / cam.z * k);
  }
  const miniMove = e => {
    const r = mini.getBoundingClientRect(), k = (world.W * TILE) / r.width;
    centerOn((e.clientX - r.left) * k, (e.clientY - r.top) * k);
  };
  mini.addEventListener('pointerdown', e => { mini.setPointerCapture(e.pointerId); miniMove(e); });
  mini.addEventListener('pointermove', e => { if (mini.hasPointerCapture(e.pointerId)) miniMove(e); });

  // ---------- victory / defeat ----------
  let gameOver = false, victoryT = 0;
  // A side is beaten when it has no unit left and no way to get one back
  // (nothing in training and no town hall / barracks able to pay for a new unit).
  function outOfTheGame(pl) {
    if (world.units.some(u => u.owner === pl && u.alive)) return false;
    if (world.buildings.some(b => b.owner === pl && b.queue && b.queue.length)) return false;
    const f = world.food(pl);
    return !world.buildings.some(b => b.owner === pl && b.built && b.def.trains && b.def.trains.some(t => {
      const ut = UNIT_TYPES[t];
      return pl.gold >= ut.cost.gold && pl.wood >= ut.cost.wood && f.used < f.supply && (!ut.requires || world.hasBuilt(pl, ut.requires));
    }));
  }
  function checkVictory(dt) {
    if (gameOver || world.players.length < 2 || (victoryT += dt) < 1) return;
    victoryT = 0;
    for (const pl of world.players) if (!pl.defeated && outOfTheGame(pl)) pl.defeated = true;
    const me = world.me, foes = world.players.filter(p => p !== me);
    if (me.defeated || foes.every(p => p.defeated)) {
      gameOver = true;
      $('#endTitle').textContent = me.defeated ? 'Defeat' : 'Victory!';
      $('#endText').textContent = me.defeated ? 'Your forces have been wiped out.' : 'The enemy has no units left.';
      const foe = foes[0], m = Math.floor(world.time / 60), sec = Math.floor(world.time % 60);
      const row = (label, k) => `<tr><td>${label}</td><td>${me.stats ? me.stats[k] : '-'}</td><td>${foe && foe.stats ? foe.stats[k] : '-'}</td></tr>`;
      $('#endStats').innerHTML = `<tr><th></th><th>You</th><th>Enemy</th></tr>` +
        row('Units trained', 'unitsTrained') + row('Units lost', 'unitsLost') + row('Kills', 'kills') +
        row('Buildings built', 'buildingsBuilt') + row('Buildings lost', 'buildingsLost') + row('Buildings razed', 'razed') +
        row('Gold mined', 'gold') + row('Lumber harvested', 'wood') +
        `<tr><td>Time</td><td colspan="2">${m}:${String(sec).padStart(2, '0')}</td></tr>`;
      $('#endScreen').classList.add('show');
    }
  }
  $('#endNew').addEventListener('click', () => { $('#endScreen').classList.remove('show'); showStart(); });
  $('#endStay').addEventListener('click', () => $('#endScreen').classList.remove('show'));

  // AI state, shown in the settings drawer (useful while developing the AI)
  setInterval(() => {
    const foe = world && world.players.find(p => p.ai);
    $('#aiDebug').textContent = foe ? `${foe.ai.constructor.name} : ${foe.ai.debug}` : 'No opponent';
  }, 500);

  // ---------- pause ----------
  let paused = false;
  function setPaused(p) {
    paused = p;
    $('#pauseBtn').classList.toggle('on', p);
    $('#pauseBtn').setAttribute('aria-pressed', p);
    $('#pauseOverlay').classList.toggle('show', p);
  }
  $('#pauseBtn').addEventListener('click', () => { pausedByMenu = false; setPaused(!paused); });
  window.addEventListener('keydown', e => {
    if (e.target.closest && e.target.closest('input, select, textarea')) return;
    if (e.key === 'p' || e.key === 'P' || e.key === 'Pause') { pausedByMenu = false; setPaused(!paused); }
    if (e.key === ' ') { e.preventDefault(); goToLastAlert(); } // space: look at the last warning
  });

  // ---------- save / load (JSON file, or browser storage slots) ----------
  const SAVE_VERSION = 1, SAVE_KEY = 'tides-of-peasants-save-', SLOTS = 3;
  const refOf = e => !e ? null : e instanceof Unit ? { u: e.id } : { b: e.id };
  function serialize() {
    const w = world;
    const job = j => !j ? null : j.kind === 'gold' ? { kind: 'gold', mine: j.mine.id }
      : j.kind === 'wood' ? { kind: 'wood', anchor: j.anchor }
      : j.kind === 'repair' ? { kind: 'repair', b: j.b.id }
      : { kind: 'build', type: j.plan.type, tx: j.plan.tx, ty: j.plan.ty };
    return {
      v: SAVE_VERSION, game: 'tides-of-peasants', date: new Date().toISOString(),
      settings: { ...settings }, W: w.W, H: w.H, seed: w.seed, time: w.time, counts: w.counts,
      map: Array.from(w.map).join(','),
      players: w.players.map(p => ({ name: p.name, team: p.team, human: p.human, gold: p.gold, wood: p.wood, defeated: p.defeated, stats: p.stats, researched: p.researched || {},
        ai: p.ai ? { type: p.ai instanceof StrategicAI ? 'ai' : 'passive', state: p.ai.save ? p.ai.save() : null } : null })),
      buildings: w.buildings.filter(b => !b.removed).map(b => ({ id: b.id, type: b.type, tx: b.tx, ty: b.ty, owner: b.owner ? b.owner.id : null,
        hp: b.hp, built: b.built, progress: b.progress, queue: b.queue, trainT: b.trainT, upgrading: b.upgrading, researching: b.researching, gold: b.gold, maxGold: b.maxGold, inForest: !!b.inForest,
        rally: !b.rally ? null : b.rally.kind === 'mine' ? { kind: 'mine', mine: b.rally.mine.id } : { kind: b.rally.kind, tile: b.rally.tile } })),
      units: w.units.filter(u => u.alive).map(u => ({ id: u.id, type: u.type, owner: u.owner.id, name: u.name, tx: u.tx, ty: u.ty, dir: u.dir, hp: u.hp,
        carry: u.carry || null, job: job(u.job), inside: u.inside ? u.inside.id : null, insideT: u.inside ? (isFinite(u.insideT) ? u.insideT : 0) : 0,
        chop: u.chop || null, attack: refOf(u.attackTarget), resume: refOf(u.resumeTarget), attackMove: u.attackMove,
        move: u.target && u.target.tile !== undefined ? u.target.tile : null,
        guard: u.guard ? { ...u.guard, pts: u.guard.pts ? [...u.guard.pts] : undefined } : null, autoRepair: !!u.autoRepair,
        mana: u.maxMana ? u.mana : undefined, autoHeal: !!u.autoHeal })),
      decals: w.decals,
      fog: fog.explored ? Array.from(fog.explored).join('') : null,
      groups: groups.map(g => g.map(refOf)),
      cam: { x: cam.x, y: cam.y, z: cam.z },
    };
  }

  function deserialize(d) {
    if (!d || d.game !== 'tides-of-peasants') throw new Error('Not a saved game');
    if (d.v > SAVE_VERSION) throw new Error('Saved with a newer version');
    const w = new World({ W: d.W, H: d.H, seed: d.seed, map: Int16Array.from(d.map.split(','), Number) });
    w.time = d.time; w.counts = d.counts || {};
    d.players.forEach(p => { const P = w.addPlayer(p.name, p.team, p.human); Object.assign(P, { gold: p.gold, wood: p.wood, defeated: p.defeated, researched: p.researched || {} }); if (p.stats) P.stats = p.stats; });
    const B = new Map(), U = new Map();
    for (const s of d.buildings) {
      const b = new Building(s.type, s.tx, s.ty, s.owner === null ? null : w.players[s.owner]);
      b.id = s.id; w.addBuilding(b);
      Object.assign(b, { hp: s.hp, built: s.built, progress: s.progress, queue: s.queue || [], trainT: s.trainT, upgrading: s.upgrading || null, researching: s.researching || null, gold: s.gold, maxGold: s.maxGold, inForest: s.inForest });
      B.set(s.id, b);
    }
    for (const s of d.units) {
      const u = createUnit(w, s.type, s.tx, s.ty, w.players[s.owner]);
      w.occ[s.ty * w.W + s.tx] = 0; u.id = s.id;
      Object.assign(u, { name: s.name, dir: s.dir, hp: s.hp, carry: s.carry });
      if (s.inside !== null && B.has(s.inside)) {
        const b = B.get(s.inside); u.inside = b; b.occupants++; u.insideT = s.insideT;
        if (!b.built) { b.builder = u; u.insideT = Infinity; }
      } else w.occ[s.ty * w.W + s.tx] = u.id;
      w.units.push(u); U.set(s.id, u);
    }
    nextUnitId = Math.max(nextUnitId, ...d.units.map(s => s.id + 1), 1);
    nextBuildingId = Math.max(nextBuildingId, ...d.buildings.map(s => s.id + 1), 1);
    w.computeComponents();
    const deref = r => !r ? null : r.u !== undefined ? U.get(r.u) : B.get(r.b);
    for (const s of d.buildings) {
      const b = B.get(s.id);
      if (s.rally) b.rally = s.rally.kind === 'mine' ? (B.get(s.rally.mine) ? { kind: 'mine', mine: B.get(s.rally.mine) } : null) : { kind: s.rally.kind, tile: s.rally.tile };
    }
    // give every unit its orders back
    for (const s of d.units) {
      const u = U.get(s.id);
      if (s.job && s.job.kind === 'gold' && B.get(s.job.mine)) u.job = { kind: 'gold', mine: B.get(s.job.mine) };
      if (s.job && s.job.kind === 'wood') u.job = { kind: 'wood', anchor: s.job.anchor };
      if (u.inside) continue;
      if (u.job && u.job.kind === 'gold') { if (u.carry) u.goHome(); else u.goTo(u.job.mine); }
      else if (u.job && u.job.kind === 'wood') {
        if (s.chop && w.isTree(s.chop.tree)) u.chop = { ...s.chop };
        else if (u.carry) u.goHome(); else u.nextTree();
      }
      else if (s.job && s.job.kind === 'build') u.orderBuild(new Building(s.job.type, s.job.tx, s.job.ty, u.owner));
      else if (s.attack && deref(s.attack)) { u.orderAttack(deref(s.attack)); u.attackMove = s.attackMove; u.resumeTarget = deref(s.resume); }
      else if (s.attackMove >= 0) u.orderAttackMove(s.attackMove % w.W, (s.attackMove / w.W) | 0);
      else if (s.move !== null && s.move !== undefined) u.orderMove(s.move % w.W, (s.move / w.W) | 0);
      if (s.job && s.job.kind === 'repair' && B.get(s.job.b) && u.orderRepair) u.orderRepair(B.get(s.job.b));
      if (s.guard) u.guard = s.guard;
      if (s.autoRepair) u.autoRepair = true;
      if (s.mana !== undefined && u.maxMana) u.mana = s.mana;
      if (s.autoHeal) u.autoHeal = true;
    }
    d.players.forEach((p, i) => {
      if (!p.ai || !AI_TYPES[p.ai.type]) return;
      const P = w.players[i]; P.ai = new AI_TYPES[p.ai.type](w, P, { level: p.ai.state && p.ai.state.level });
      if (p.ai.state && P.ai.load) P.ai.load(p.ai.state, id => U.get(id), id => B.get(id));
    });
    w.decals = d.decals || [];
    // install
    world = w;
    world.onTilesChanged = redrawTiles;
    world.onBuildingDestroyed = b => { if (selected === b) select(null); };
    world.onUpgraded = onUpgraded;
    world.onAlert = showAlert; world.onResearched = b => { if (selected && (selected === b || isUnit(selected))) renderCommands(); }; world.mineKnown = b => !fogOn() || fog.explored[b.ty * world.W + b.tx] === 1;
    renderMapCanvas();
    resetFog();
    if (d.fog && d.fog.length === fog.explored.length) for (let i = 0; i < fog.explored.length; i++) fog.explored[i] = d.fog.charCodeAt(i) === 49 ? 1 : 0;
    fog.t = 1; updateFog(1); fadeFog(99);
    groups = (d.groups || []).map(g => g.map(deref).filter(Boolean));
    while (groups.length < NGROUPS) groups.push([]);
    activeGroup = -1;
    markers.length = 0;
    setSelection([]);
    gameOver = false; $('#endScreen').classList.remove('show');
    cam.z = d.cam.z; cam.x = d.cam.x; cam.y = d.cam.y; clampCam();
    $('#worldInfo').textContent = `World #${world.seed % 100000} · ${world.W}×${world.H} (loaded)`;
    for (const r of Object.values(roll)) r.reset(); hudFood = ''; updateHud();
  }

  function saveToFile() {
    const blob = new Blob([JSON.stringify(serialize())], { type: 'application/json' });
    const a = document.createElement('a'), t = new Date();
    const pad = n => String(n).padStart(2, '0');
    a.download = `tides-save-${t.getFullYear()}${pad(t.getMonth() + 1)}${pad(t.getDate())}-${pad(t.getHours())}${pad(t.getMinutes())}.json`;
    a.href = URL.createObjectURL(blob); document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('Game saved to file');
  }
  $('#loadFile').addEventListener('change', e => {
    const f = e.target.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => { try { deserialize(JSON.parse(r.result)); toast('Game loaded'); afterLoad(); } catch (err) { toast('Load failed: ' + err.message); } };
    r.readAsText(f); e.target.value = '';
  });
  $('#saveFileBtn').addEventListener('click', saveToFile);
  for (const b of document.querySelectorAll('.load-file-btn')) b.addEventListener('click', () => $('#loadFile').click());

  function readSlot(k) { try { return JSON.parse(localStorage.getItem(SAVE_KEY + k)); } catch (e) { return null; } }
  // save / load slots, shown in the Save pane (save), the Load pane and the main menu (load)
  function storageOk() { try { localStorage.getItem('x'); return true; } catch (e) { return false; } }
  function renderSlots() {
    for (const [id, kind] of [['saveSlots', 'save'], ['loadSlots', 'load'], ['startSlots', 'load']]) {
      const box = $('#' + id); if (!box) continue;
      box.innerHTML = !storageOk() ? '<div class="hint">Browser storage is not available here: use the file buttons.</div>'
        : Array.from({ length: SLOTS }, (_, k) => {
          const s = readSlot(k);
          const when = s ? new Date(s.data.date).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'Empty';
          const btn = kind === 'save' ? `<button class="wc-btn" data-save="${k}" ${world ? '' : 'disabled'}>Save</button>`
            : `<button class="wc-btn" data-load="${k}" ${s ? '' : 'disabled'}>Load</button>`;
          return `<div class="slot"><span>Slot ${k + 1} <small>${when}</small></span>${btn}</div>`;
        }).join('');
    }
  }
  function onSlotClick(e) {
    const sv = e.target.closest('[data-save]'), ld = e.target.closest('[data-load]');
    try {
      if (sv) { localStorage.setItem(SAVE_KEY + sv.dataset.save, JSON.stringify({ data: serialize() })); toast(`Saved in slot ${+sv.dataset.save + 1}`); renderSlots(); }
      if (ld) { const s = readSlot(ld.dataset.load); deserialize(s.data); toast(`Slot ${+ld.dataset.load + 1} loaded`); afterLoad(); }
    } catch (err) { toast((sv ? 'Save' : 'Load') + ' failed: ' + err.message); }
  }
  for (const id of ['saveSlots', 'loadSlots', 'startSlots']) $('#' + id).addEventListener('click', onSlotClick);
  function afterLoad() { openDrawer(false); hideStart(); pausedByMenu = false; setPaused(false); }

  // ---------- loop ----------
  let last = performance.now();
  const sim = { speed: 1 };
  function simulate(dt) {
    world.time += dt;
    world.simulating = true; // orders given by the game itself (not by the player) keep guard duties
    for (const u of [...world.units]) u.update(dt);
    for (const pl of world.players) if (pl.ai) pl.ai.update(dt);
    world.simulating = false;
    checkVictory(dt);
    world.updateMines();
    world.updateDecals(dt);
    world.updateMissiles(dt);
    updateFog(dt);
    fadeFog(dt);
    updateTraining(dt);
    updateConstruction(dt);
    world.updateTowers(dt);
    world.updateUpgrades(dt);
    world.updateResearch(dt);
  }
  function loop(now) {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (world) {
      if (!paused) for (let k = 0; k < sim.speed; k++) simulate(dt); // sim.speed > 1: fast-forward (debug / AI tests)
      scrollCamera(dt);
      cleanSelection(dt); // units that died or went into a building leave the selection
      refreshPanel();
      updateHud();
      if (mode === 'place' && placing.at) updateHint();
    }
    draw(dt);
    requestAnimationFrame(loop);
  }

  // ---------- drawer / settings ----------
  const drawer = $('#drawer'), scrim = $('#scrim');
  // the game pauses while the menu is open (like the original)
  let pausedByMenu = false;
  // the drawer shows one pane: save, load or options
  const PANE_TITLES = { save: 'Save game', load: 'Load game', options: 'Options' };
  const openDrawer = (o, pane) => {
    if (o && pane) {
      $('#drawerTitle').textContent = PANE_TITLES[pane];
      for (const p of drawer.querySelectorAll('.pane')) p.classList.toggle('show', p.dataset.pane === pane);
    }
    drawer.classList.toggle('open', o); scrim.classList.toggle('show', o);
    if (o && !paused) { pausedByMenu = true; setPaused(true); }
    if (!o && pausedByMenu) { pausedByMenu = false; setPaused(false); }
    if (o) renderSlots();
  };
  $('#saveBtn').addEventListener('click', () => openDrawer(true, 'save'));
  $('#loadBtn').addEventListener('click', () => openDrawer(true, 'load'));
  $('#optionsBtn').addEventListener('click', () => openDrawer(true, 'options'));
  $('#closeDrawer').addEventListener('click', () => openDrawer(false));
  scrim.addEventListener('click', () => openDrawer(false));
  $('#mainMenuBtn').addEventListener('click', () => { openDrawer(false); showStart(); });

  // ---------- main menu ----------
  const startScreen = $('#startScreen');
  const DIFF_TEXT = {
    easy: 'Slow to react, one barracks, small late attacks. Good to learn the game.',
    medium: 'Scouts, builds a tower, focuses its attacks, regroups and retreats when beaten.',
    hard: 'Fast economy, expands, larger waves with knights, healing and cannon towers.',
  };
  function showView(v) { for (const el of startScreen.querySelectorAll('.start-view')) el.hidden = el.dataset.view !== v; if (v === 'load') renderSlots(); }
  function setDiff(d) {
    settings.difficulty = d;
    for (const b of startScreen.querySelectorAll('[data-diff]')) b.classList.toggle('on', b.dataset.diff === d);
    $('#diffText').textContent = DIFF_TEXT[d];
  }
  function showStart() { showView('main'); startScreen.classList.add('show'); if (world && !paused) setPaused(true); }
  function hideStart() { startScreen.classList.remove('show'); }
  startScreen.addEventListener('click', e => {
    const go = e.target.closest('[data-go]'), d = e.target.closest('[data-diff]');
    if (go) showView(go.dataset.go);
    if (d) setDiff(d.dataset.diff);
  });
  $('#startBtn').addEventListener('click', () => { hideStart(); pausedByMenu = false; newWorld(); });
  setDiff(settings.difficulty);

  const bind = (id, key, fmt, parse) => {
    const el = $('#' + id), out = $('#' + id + 'Val');
    const sync = () => { settings[key] = parse(el.value); if (out) out.textContent = fmt(settings[key]); };
    el.addEventListener('input', sync); sync();
  };
  bind('optForest', 'forest', v => Math.round(v * 100) + ' %', parseFloat);
  bind('optPeons', 'peons', v => v, v => parseInt(v, 10));
  bind('optDirt', 'dirt', v => Math.round(v * 100) + ' %', parseFloat);
  bind('optMines', 'mines', v => v, v => parseInt(v, 10));
  bind('optSize', 'size', v => `${v}×${v}`, v => parseInt(v, 10));
  $('#optEnemy').addEventListener('change', e => { settings.enemy = e.target.value; });
  $('#optFog').addEventListener('change', e => { settings.fog = e.target.value; if (world) resetFog(); });
  $('#optMini').addEventListener('change', e => { settings.minimap = e.target.checked; $('#miniWrap').classList.toggle('hidden', !settings.minimap); });

  // ---------- PWA install button (only fires when a manifest + SW are present) ----------
  let deferredPrompt = null;
  const installBtn = $('#installBtn');
  const installOpt = $('#installOpt');
  window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); deferredPrompt = e; installBtn.hidden = false; installOpt.hidden = false; });
  async function install() {
    if (!deferredPrompt) return;
    deferredPrompt.prompt(); await deferredPrompt.userChoice; deferredPrompt = null; installBtn.hidden = installOpt.hidden = true;
  }
  installBtn.addEventListener('click', install); installOpt.addEventListener('click', install);
  window.addEventListener('appinstalled', () => (installBtn.hidden = installOpt.hidden = true));

  // debug handle (console): __game.world, __game.cam
  window.__game = { serialize: () => serialize(), deserialize: d => deserialize(d), get paused() { return paused; }, setPaused: p => setPaused(p), get world() { return world; }, cam, sim, get selected() { return selected; }, get selection() { return selection; }, get groups() { return groups; }, select: e => select(e), setSelection: l => setSelection(l), fogAlpha: i => fog.alpha[i] };

  // ---------- start ----------
  loaded.then(() => {
    drawResIcon($('#goldIcon'), 'gold'); drawResIcon($('#woodIcon'), 'wood'); drawFoodIcon($('#foodIcon'));
    resize(); showStart(); requestAnimationFrame(loop);
  });
})();
