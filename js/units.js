// Units: unit types (sprites, animations, stats), base Unit class, Peon (economy)
//
// Adding a unit = one UNIT_TYPES entry (+ its frame table in unitframes.js). Behaviour that
// every unit shares (moving, fighting, dying, animating) lives in Unit; workers extend it.

// stats, cost, food and training time of the original game (time scaled by TIME_FACTOR)
function unitRules(k) {
  const r = RULES.units[k];
  return {
    stats: { hp: r.hp, armor: r.armor, damage: r.damage, piercing: r.piercing, range: r.range, sight: r.sight,
      speed: r.speed * SPEED_TO_PX, speedLoaded: (r.speedLoaded || r.speed) * SPEED_TO_PX, wc2Speed: r.speed },
    cost: { gold: r.gold, wood: r.wood }, food: r.food, trainTime: scaleTime(r.time), requires: r.requires || null,
    mana: r.mana || null,
  };
}

const UNIT_TYPES = {
  peon: {
    name: 'Peasant', sheet: 'peon', frames: UNIT_FRAMES.peon, cls: 'Peon', ph: 'PEO',
    anims: {
      stand: [0], walk: [1, 2, 3, 4], attack: [5, 6, 7, 8, 9], death: [10, 11],
      standGold: [12], walkGold: [13, 14, 15, 16], standWood: [17], walkWood: [18, 19, 20, 21],
    },
    hitFrame: 3,           // index in anims.attack where the blow lands
    attackFrameTime: 0.12, attackCycle: 1.0,
    ...unitRules('peon'),
    worker: true, retaliate: false, autoAcquire: false,
  },
  footman: {
    name: 'Footman', sheet: 'footman', frames: UNIT_FRAMES.footman, cls: 'Unit', ph: 'FTM',
    anims: { stand: [0], walk: [1, 2, 3, 4], attack: [5, 6, 7, 8], death: [9, 10] },
    hitFrame: 2,
    attackFrameTime: 0.13, attackCycle: 1.0,
    ...unitRules('footman'),
    worker: false, retaliate: true, autoAcquire: true,
  },
  knight: {
    name: 'Knight', sheet: 'knight', frames: UNIT_FRAMES.knight, cls: 'Unit', ph: 'KNT',
    anims: { stand: [0], walk: [1, 2, 3, 4], attack: [5, 6, 7, 8], death: [9, 10] },
    hitFrame: 2,
    attackFrameTime: 0.13, attackCycle: 1.0,
    ...unitRules('knight'),
    worker: false, retaliate: true, autoAcquire: true, organic: true, spells: ['healing', 'holyvision'],
  },
  ballista: {
    name: 'Ballista', sheet: 'ballista', frames: UNIT_FRAMES.ballista, cls: 'Unit', ph: 'BAL',
    anims: { stand: [0], walk: [0, 1], attack: [2, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3], death: [3] }, // aim, release, then reload
    hitFrame: 1, missile: 'bolt',
    attackFrameTime: 0.35, attackCycle: 5,
    ...unitRules('ballista'),
    worker: false, retaliate: true, autoAcquire: true, organic: false, machine: true, corpseTime: 1.2, power: 0.15,
    minRange: 1, // cannot shoot an adjacent enemy
  },
  archer: {
    name: 'Archer', sheet: 'archer', frames: UNIT_FRAMES.archer, cls: 'Unit', ph: 'ARC',
    anims: { stand: [0], walk: [1, 2, 3, 4], attack: [5, 6], death: [7, 8] }, // draw the bow, release
    hitFrame: 1, missile: 'arrow',
    attackFrameTime: 0.28, attackCycle: 1.4,
    ...unitRules('archer'),
    worker: false, retaliate: true, autoAcquire: true,
  },
};

// Missiles (missiles.png): one frame per direction N, NE, E, SE, S (west side mirrored)
// cannonball: 3 sizes (missiles.png top-left) used for the height of its arc; impact = small explosion (2nd row)
const CANNONBALL_FRAMES = [[12, 16, 9, 7], [29, 15, 11, 9], [47, 14, 13, 11]];
const CANNON_IMPACT_FRAMES = [[8, 45, 18, 16], [43, 40, 23, 22], [84, 44, 23, 17], [119, 47, 25, 15]];
const MISSILE_TYPES = {
  cannonball: { sheet: 'missiles', speed: 700, ballistic: true, arc: 0, frames: CANNONBALL_FRAMES, impact: CANNON_IMPACT_FRAMES },
  arrow: { sheet: 'missiles', speed: 420, frames: [[821, 116, 3, 30], [852, 120, 21, 23], [888, 131, 30, 3], [931, 121, 23, 21], [981, 116, 3, 30]] },
  // ballista bolt: the tower's arrow, faster, with splash damage around the target
  bolt: { sheet: 'missiles', speed: 520, splash: 0.25, frames: [[322, 5, 13, 46], [347, 9, 39, 38], [398, 19, 50, 15], [457, 9, 38, 39], [508, 6, 13, 46]] }, // the big ballista bolts
};
const DEATH_FRAME_TIME = 0.45, CORPSE_TIME = 10;

// 8 directions, clockwise from north. col = sheet column, flip = mirror horizontally.
const DIRS = [
  { dx: 0, dy: -1, col: 0, flip: false }, // N
  { dx: 1, dy: -1, col: 1, flip: false }, // NE
  { dx: 1, dy: 0, col: 2, flip: false },  // E
  { dx: 1, dy: 1, col: 3, flip: false },  // SE
  { dx: 0, dy: 1, col: 4, flip: false },  // S
  { dx: -1, dy: 1, col: 3, flip: true },  // SW
  { dx: -1, dy: 0, col: 2, flip: true },  // W
  { dx: -1, dy: -1, col: 1, flip: true }, // NW
];
function dirIndex(dx, dy) { return DIRS.findIndex(d => d.dx === Math.sign(dx) && d.dy === Math.sign(dy)); }

// ---------- binary heap ----------
class Heap {
  constructor() { this.a = []; }
  get size() { return this.a.length; }
  push(n, k) {
    const a = this.a; a.push([k, n]); let i = a.length - 1;
    while (i > 0) { const p = (i - 1) >> 1; if (a[p][0] <= a[i][0]) break; [a[p], a[i]] = [a[i], a[p]]; i = p; }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last; let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1; let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break; [a[m], a[i]] = [a[i], a[m]]; i = m;
      }
    }
    return top[1];
  }
}

// A* on the tile grid, 8 directions, no corner cutting (like the original game).
// isGoal(i) ends the search, h(x,y) is the heuristic, blocked(i) -> tile cannot be entered.
function findPathGeneric(world, sx, sy, isGoal, h, blocked) {
  const W = world.W, H = world.H, start = sy * W + sx;
  if (isGoal(start)) return [];
  const g = new Float32Array(W * H).fill(Infinity), from = new Int32Array(W * H).fill(-1), closed = new Uint8Array(W * H);
  const open = new Heap();
  g[start] = 0; open.push(start, h(sx, sy));
  const free = (x, y) => x >= 0 && y >= 0 && x < W && y < H && world.walk[y * W + x] && !blocked(y * W + x);
  let found = -1;
  while (open.size) {
    const cur = open.pop();
    if (closed[cur]) continue; closed[cur] = 1;
    if (isGoal(cur)) { found = cur; break; }
    const cx = cur % W, cy = (cur / W) | 0;
    for (const d of DIRS) {
      const nx = cx + d.dx, ny = cy + d.dy;
      if (!free(nx, ny)) continue;
      if (d.dx && d.dy && (!free(cx + d.dx, cy) || !free(cx, cy + d.dy))) continue;
      const ni = ny * W + nx, ng = g[cur] + (d.dx && d.dy ? 1.4142 : 1);
      if (ng < g[ni]) { g[ni] = ng; from[ni] = cur; open.push(ni, ng + h(nx, ny)); }
    }
  }
  if (found < 0) return null;
  const path = [];
  for (let c = found; c !== start; c = from[c]) path.push(c);
  return path.reverse();
}

function findPath(world, sx, sy, tx, ty, blocked) {
  const goal = ty * world.W + tx;
  const h = (x, y) => { const dx = Math.abs(x - tx), dy = Math.abs(y - ty); return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy); };
  return findPathGeneric(world, sx, sy, i => i === goal, h, blocked);
}

// path to any free tile next to building b
function findPathToBuilding(world, sx, sy, b, blocked) {
  const W = world.W;
  return findPathGeneric(world, sx, sy, i => b.adjacent(i % W, (i / W) | 0) && !blocked(i), (x, y) => b.distRing(x, y), blocked);
}

// path to a free tile from which `target` (unit or building) is within `range` tiles
// round distance, the same circle as the fog of war (in sight when dx² + dy² <= r² + r): a unit never shoots
// or picks a target in the corners of a square range that its sight circle does not cover
function rdist(dx, dy) {
  const s = dx * dx + dy * dy;
  return s <= 2 ? Math.max(Math.abs(dx), Math.abs(dy)) : Math.ceil((Math.sqrt(1 + 4 * s) - 1) / 2 - 1e-9);
}
const rtiles = (W, a, b) => rdist(a % W - b % W, ((a / W) | 0) - ((b / W) | 0));
function findPathInRange(world, sx, sy, target, range, blocked) {
  const W = world.W, isU = target instanceof Unit;
  const d = (x, y) => isU ? rdist(x - target.tx, y - target.ty)
    : rdist(Math.max(target.tx - x, 0, x - (target.tx + target.w - 1)), Math.max(target.ty - y, 0, y - (target.ty + target.h - 1)));
  return findPathGeneric(world, sx, sy, i => { const x = i % W, y = (i / W) | 0; return d(x, y) <= range && d(x, y) > 0 && !blocked(i); },
    (x, y) => Math.max(0, d(x, y) - range), blocked);
}

// path to any free tile touching tile `goal` (8-neighbourhood): trees, enemies...
function findPathNextTo(world, sx, sy, goal, blocked) {
  const W = world.W, tx = goal % W, ty = (goal / W) | 0;
  const touches = i => { const x = i % W, y = (i / W) | 0; return i !== goal && Math.abs(x - tx) <= 1 && Math.abs(y - ty) <= 1; };
  return findPathGeneric(world, sx, sy, i => touches(i) && !blocked(i),
    (x, y) => Math.max(0, Math.max(Math.abs(x - tx), Math.abs(y - ty)) - 1), blocked);
}
const cheb = (W, a, b) => Math.max(Math.abs(a % W - b % W), Math.abs(((a / W) | 0) - ((b / W) | 0)));
// tile distance from a unit to an attack target (unit or building footprint)
function distTo(u, t) {
  if (t instanceof Unit) return rtiles(u.world.W, u.tile, t.tile);
  const dx = Math.max(t.tx - u.tx, 0, u.tx - (t.tx + t.w - 1)), dy = Math.max(t.ty - u.ty, 0, u.ty - (t.ty + t.h - 1));
  return rdist(dx, dy);
}

// Warcraft II: (basic damage - armor) + piercing damage, then a random 50-100 %
// research bonuses: one cached stats object per (player, unit type, set of researches)
function upgradedStats(player, type, base) {
  const R = player && player.researched;
  if (!R) return base;
  const key = type + ':' + Object.keys(R).join(',');
  const cache = player._stats || (player._stats = {});
  if (cache[key]) return cache[key];
  const s = { ...base };
  for (const k in R) {
    const r = RULES.research[k];
    if (!r || !r.units || !r.units.includes(type)) continue;
    s.damage += r.damage || 0; s.armor += r.armor || 0; s.piercing += r.piercing || 0;
  }
  return (cache[key] = s);
}
// group tactics: lower score = preferred target
const TACTIC_LOCK = 3; // seconds a chosen target is kept at least
const TACTIC_RULES = ['none', 'nearest', 'weakest', 'strongest', 'ranged'];
function tacticScore(rule, e, d) {
  const s = e.stats || {}, hit = (s.damage || 0) + (s.piercing || 0);
  switch (rule) {
    case 'weakest': return e.hp + d * 0.1;                        // fewest hit points left
    case 'strongest': return -(e.hp * Math.max(1, hit)) + d * 0.1; // most hit points x damage
    case 'ranged': return ((s.range || 1) > 1 || e.def.spells ? 0 : 100) + d; // archers and casters first
    default: return d;                                            // nearest
  }
}
// how much better another target must score before the group switches
function tacticMargin(rule, cur) {
  const s = cur.stats || {}, hit = (s.damage || 0) + (s.piercing || 0);
  if (rule === 'weakest') return Math.max(5, cur.hp * 0.3);
  if (rule === 'strongest') return Math.max(50, cur.hp * Math.max(1, hit) * 0.3);
  return 2.5; // nearest / ranged: at least 2-3 tiles closer
}
function rollDamage(stats, target) {
  const base = Math.max(0, stats.damage - target.armor) + stats.piercing;
  return Math.max(1, Math.round(base * (RULES.combat.minDamageShare + Math.random() * (1 - RULES.combat.minDamageShare))));
}

let nextUnitId = 1;
class Unit {
  constructor(world, type, tx, ty, owner) {
    this.id = nextUnitId++;
    this.world = world;
    this.owner = owner;      // Player
    this.type = type; this.def = UNIT_TYPES[type];
    this.name = this.def.name;
    this.hp = this.maxHp = this.def.stats.hp;
    this.tx = tx; this.ty = ty;
    this.x = tx * TILE + TILE / 2; this.y = ty * TILE + TILE / 2;
    this.dir = 4;            // facing south
    this.path = [];
    this.target = null;      // movement goal: {tile} | {building} | {site} | {nextTo}
    this.step = null;        // current tile-to-tile move {to, fx, fy}
    this.wait = 0;
    this.anim = 0;
    this.attackTarget = null; this.swingT = 0; this.hitDone = false; this.chaseT = 0;
    this.attackMove = -1; this.scanT = Math.random() * 0.5; // attack-move destination, enemy scan timer
    this.dying = false; this.deathT = 0; this.removed = false;
    this.inside = null;
    this.guard = null;       // {kind:'hold', post} | {kind:'patrol', pts:[a, b], i}
    // magic (knights): mana 0..max, regenerates over time; healing target / automatic healing
    if (this.def.mana) { this.mana = this.def.mana.start; this.maxMana = this.def.mana.max; }
    this.healTarget = null; this.casting = null; this.autoHeal = !!this.def.spells; this.healScan = Math.random() * 0.5;
    this.leash = null;        // {tile, r}: how far an automatic fight may lead away
    world.occ[ty * world.W + tx] = this.id;
  }
  get tile() { return this.ty * this.world.W + this.tx; }
  get moving() { return !!this.step || this.path.length > 0; }
  get busy() { return this.moving || !!this.attackTarget; }
  get alive() { return !this.dying && !this.removed; }
  get targetable() { return this.alive && !this.inside; }
  // stats with the upgrades researched by our side (blacksmith, lumber mill)
  get stats() { return upgradedStats(this.owner, this.type, this.def.stats); }
  get armor() { return this.stats.armor; }
  get speed() { return this.def.stats.speed; }

  // ---------- orders ----------
  stop() {
    this.path = []; this.target = null; this.attackTarget = null; this.swingT = 0; this.attackMove = -1; this.resumeTarget = null; this.healTarget = null; if (this.casting) this.endCasting();
    if (!this.world.simulating) { this.guard = null; this.leash = null; this.afterFight = null; } // a new order from the player ends guard / patrol duty
  }
  // ---------- Healing (knights) ----------
  // Healing is channelled: 1 hit point every healTime seconds (6 mana each). The knight does not
  // fight while healing, and automatic healing only starts when it is not fighting.
  // Holy Vision: 70 mana, any spot of the map (even unexplored) is revealed for a few seconds
  canVision() { return !!(this.def.spells && this.def.spells.includes('holyvision') && this.world.hasResearched(this.owner, 'holyvision')); }
  castVision(tx, ty) {
    const R = RULES.research.holyvision;
    if (!this.alive || !this.canVision() || this.mana < R.mana) return false;
    this.mana -= R.mana;
    this.world.addVision(this.owner, tx + 0.5, ty + 0.5);
    this.world.heals.push({ x: this.x, y: this.y - 8, t: 0 });
    return true;
  }
  // auto Holy Vision: reveal, now and then, the spot that uncovers the most unknown land
  scanVision(dt) {
    if ((this.visionT = (this.visionT || 0) + dt) < 1) return;
    this.visionT = 0;
    const R = RULES.research.holyvision, w = this.world;
    // with auto-healing on too, healing keeps its 100 mana
    if (!this.canVision() || this.mana < R.mana + (this.autoHeal ? RULES.research.healing.minMana : 0)) return;
    const last = w.autoVisionAt || (w.autoVisionAt = new Map());
    if (w.time - (last.get(this.owner) ?? -1e9) < R.duration + 1) return; // one knight at a time, after the fog has caught up
    const spot = w.bestVisionSpot(this.owner);
    if (spot && this.castVision(spot[0], spot[1])) last.set(this.owner, w.time);
  }
  canHeal() { return !!(this.def.spells && this.def.spells.includes('healing') && this.world.hasResearched(this.owner, 'healing')); }
  healable(u) {
    return u && u instanceof Unit && u !== this && u.targetable && u.def.organic !== false && u.owner === this.owner && u.hp < u.maxHp;
  }
  orderHeal(u) {
    if (!this.canHeal() || !this.healable(u) || this.mana < RULES.research.healing.minMana) return false;
    this.stop(); this.healTarget = u;
    return true;
  }
  startCasting(u) {
    this.casting = { target: u, t: 0, gained: 0, fxT: 0 };
    this.attackTarget = null; this.swingT = 0; this.path = []; this.target = null;
    const d = dirIndex(u.tx - this.tx, u.ty - this.ty); if (d >= 0) this.dir = d;
    this.world.heals.push({ x: u.x, y: u.y - 8, t: 0 });
  }
  endCasting() {
    const c = this.casting; this.casting = null;
    if (c && c.gained) this.world.fx.push({ x: c.target.x, y: c.target.y - 20, t: 0, text: '+' + c.gained, heal: true });
  }
  updateCasting(dt) {
    const c = this.casting, u = c.target, R = RULES.research.healing;
    if (!this.healable(u) || this.mana < R.manaPerHp || cheb(this.world.W, this.tile, u.tile) > R.range) return this.endCasting();
    c.t += dt; c.fxT += dt;
    while (c.t >= R.healTime && this.mana >= R.manaPerHp && u.hp < u.maxHp) {
      c.t -= R.healTime; this.mana -= R.manaPerHp; u.hp = Math.min(u.maxHp, u.hp + 1); c.gained++;
    }
    if (c.fxT >= 0.6) { // glow + "+N" every 0.6 s while it lasts
      c.fxT = 0; this.world.heals.push({ x: u.x, y: u.y - 8, t: 0 });
      if (c.gained) { this.world.fx.push({ x: u.x, y: u.y - 20, t: 0, text: '+' + c.gained, heal: true }); c.gained = 0; }
    }
    const d = dirIndex(u.tx - this.tx, u.ty - this.ty); if (d >= 0) this.dir = d;
  }
  updateHeal(dt) {
    const u = this.healTarget, R = RULES.research.healing;
    if (!this.healable(u) || this.mana < R.manaPerHp) { this.healTarget = null; this.path = []; this.target = null; return; }
    if (!this.step && cheb(this.world.W, this.tile, u.tile) <= R.range) { this.healTarget = null; this.startCasting(u); return; }
    if (!this.step && (!this.target || this.target.inRange !== u || !this.path.length)) {
      this.target = { inRange: u, range: R.range };
      if (!this.repath(false) && !this.repath(true)) { this.healTarget = null; this.target = null; }
    }
  }
  // automatic healing: the most wounded friend within range, only when not fighting
  scanHeal(dt) {
    if ((this.healScan += dt) < 0.5) return;
    this.healScan = 0;
    const R = RULES.research.healing;
    if (!this.canHeal() || this.mana < R.minMana || this.healTarget || this.casting || this.attackTarget || this.moving) return;
    let best = null, bd = Infinity;
    for (const u of this.world.units) {
      if (!this.healable(u)) continue;
      const d = cheb(this.world.W, this.tile, u.tile);
      if (d <= R.range && u.hp / u.maxHp < bd) { bd = u.hp / u.maxHp; best = u; }
    }
    if (best) this.startCasting(best);
  }

  // stop chasing: go back where the fight started (or back to work for a peasant)
  giveUpFight() {
    const home = this.leash ? this.leash.tile : this.tile, after = this.afterFight;
    const sim = this.world.simulating; this.world.simulating = true;
    this.stop(); this.leash = null; this.afterFight = null;
    if (after && this.resumeWork) this.resumeWork(after);
    else this.orderMove(home % this.world.W, (home / this.world.W) | 0);
    this.world.simulating = sim;
  }
  // an automatic fight: remember where it started
  fightFrom(target, r) {
    const sim = this.world.simulating; this.world.simulating = true;
    const keep = this.leash, after = this.afterFight;
    const ok = this.orderAttack(target, true);
    this.leash = keep || { tile: this.tile, r }; this.afterFight = after;
    this.world.simulating = sim;
    return ok;
  }

  // guard: stay at the current spot and fight any enemy that comes into sight
  orderHold() { this.stop(); this.guard = { kind: 'hold', post: this.tile }; return true; }
  // patrol between the current spot and (tx, ty), attacking any enemy seen on the way
  orderPatrol(tx, ty) {
    const dest = this.world.nearestFreeTile(tx, ty, this);
    if (dest < 0) return false;
    this.stop(); this.guard = { kind: 'patrol', pts: [this.tile, dest], i: 1 };
    return true;
  }
  updateGuard() {
    const g = this.guard, W = this.world.W;
    if (!g || this.attackTarget || this.moving || this.inside) return;
    const sim = this.world.simulating; this.world.simulating = true; // keep the duty while re-ordering
    if (g.kind === 'hold') { if (this.tile !== g.post) this.orderMove(g.post % W, (g.post / W) | 0); }
    else {
      if (cheb(W, this.tile, g.pts[g.i]) <= 1) g.i = 1 - g.i;
      const p = g.pts[g.i];
      if (!this.orderAttackMove(p % W, (p / W) | 0)) g.i = 1 - g.i;
    }
    this.world.simulating = sim;
  }
  orderMove(tx, ty) {
    this.stop();
    const dest = this.world.nearestFreeTile(tx, ty, this);
    if (dest < 0) return false;
    this.target = { tile: dest };
    return this.repath(false);
  }
  // target: a Unit or a Building (any owner: friendly fire is allowed on explicit orders)
  orderAttack(u, keepAttackMove) {
    if (!u || u === this || !u.targetable) return false;
    const am = this.attackMove;
    // a building we were ordered to hit is remembered while we deal with a soldier
    const resume = keepAttackMove ? (this.attackTarget && !(this.attackTarget instanceof Unit) ? this.attackTarget : this.resumeTarget) : null;
    this.stop();
    if (keepAttackMove) { this.attackMove = am; this.resumeTarget = resume; }
    this.attackTarget = u; this.chaseT = 1;
    this.playerTarget = this.world.simulating ? null : u; // the player's own choice: group tactics leave it alone
    return true;
  }
  // walk to (tx,ty) but fight any enemy met on the way
  orderAttackMove(tx, ty) {
    const ok = this.orderMove(tx, ty);
    if (ok) this.attackMove = this.target.tile;
    return ok;
  }
  // ---------- group tactics ----------
  // The player can give a group a rule for choosing enemies (world.squads[k] = {rule, focus}).
  // To stay coherent, a chosen target is kept for TACTIC_LOCK seconds at least, and afterwards
  // only given up for one that is clearly better (TACTIC_MARGIN), or when it dies / gets away.
  squadTarget(avoid) {
    const sq = this.squad != null && this.world.squads[this.squad];
    if (!sq || !sq.rule || sq.rule === 'none' || !this.def.autoAcquire) return null;
    const W = this.world.W, now = this.world.time, R = this.stats.sight + 1;
    // melee units only pick enemies they can actually reach: a free tile next to them (or already there)
    const melee = this.stats.range <= 1, w = this.world;
    const reachable = e => {
      if (!melee || cheb(W, this.tile, e.tile) <= 1) return true;
      const ex = e.tx, ey = e.ty;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = ex + dx, y = ey + dy; if ((!dx && !dy) || x < 0 || y < 0 || x >= W || y >= w.H) continue;
        const i = y * W + x; if (w.walk[i] && (!w.occ[i] || w.occ[i] === this.id)) return true;
      }
      return false;
    };
    const near = (e, r) => e && e !== avoid && e.targetable && e instanceof Unit && this.owner.hostile(e.owner) && rtiles(W, this.tile, e.tile) <= r && rtiles(W, this.tile, e.tile) > (this.def.minRange || 0) && reachable(e);
    const score = e => tacticScore(sq.rule, e, cheb(W, this.tile, e.tile));
    const lock = sq.focus ? sq : (this.tLock || (this.tLock = { target: null, since: 0 }));
    const alive = lock.target && lock.target.targetable;
    // the rule chooses among the enemies we can hit right away (in reach, or one step away);
    // only when there is none does it look further, up to the sight range
    const reach = this.stats.range + 1;
    let best = null, bs = Infinity, close = false;
    for (const e of this.world.units) {
      if (!near(e, R)) continue;
      const c = cheb(W, this.tile, e.tile) <= reach, s = score(e);
      if ((c && !close) || (c === close && s < bs)) { bs = s; best = e; close = c; }
    }
    let cur = near(lock.target, R + 3) ? lock.target : null;
    if (cur && close && cheb(W, this.tile, cur.tile) > reach) cur = null; // never walk past enemies to reach it
    if (cur && now - lock.since < TACTIC_LOCK) return cur;
    if (!best) return cur;
    if (cur && bs > score(cur) - tacticMargin(sq.rule, cur)) return cur;   // not clearly better: keep it
    // focus fire: a member far from the shared target fights locally without moving the group's target
    if ((sq.focus && alive && !cur && now - lock.since < TACTIC_LOCK) || avoid) return best;
    lock.target = best; lock.since = now;
    return best;
  }
  // while fighting: switch to the tactic's target (never away from a target the player chose)
  followTactic(dt) {
    if ((this.tacT = (this.tacT || 0) + dt) < 0.5) return;
    this.tacT = 0;
    const cur = this.attackTarget, now = this.world.time;
    if (this.playerTarget && this.playerTarget === cur && cur.targetable) return;
    if (this.swinging() && this.swingT > 0) return;                  // never break a blow in the middle
    const t = this.squadTarget();
    if (!t || t === cur) return;
    const reach = x => distTo(this, x) <= this.stats.range;
    if (cur.targetable && reach(cur) && !reach(t)) return;            // keep hitting the enemy in front of us
    if (cur.targetable && now - (this.tacSwitch ?? -9) < 2) return;  // and never hop around: 2 s per target at least
    this.tacSwitch = now;
    const sim = this.world.simulating; this.world.simulating = true;
    this.orderAttack(t, true);
    this.world.simulating = sim;
  }

  // closest hostile building within `radius` tiles (edge distance)
  findEnemyBuilding(radius) {
    let best = null, bd = Infinity;
    for (const b of this.world.buildings) {
      if (!b.targetable || !this.owner.hostile(b.owner)) continue;
      const d = distTo(this, b); if (d <= radius && d > (this.def.minRange || 0) && d < bd) { bd = d; best = b; }
    }
    return best;
  }
  // closest hostile unit within `radius` tiles
  findEnemy(radius) {
    let best = null, bd = Infinity;
    const min = this.def.minRange || 0;
    for (const u of this.world.units) {
      if (!u.targetable || !this.owner.hostile(u.owner)) continue;
      const d = rtiles(this.world.W, this.tile, u.tile);
      if (d <= radius && d > min && d < bd) { bd = d; best = u; }
    }
    return best;
  }

  // ---------- pathing ----------
  repath(avoidUnits) {
    const w = this.world, W = w.W, t = this.target;
    if (!t) return false;
    const from = this.step ? this.step.to : this.tile;
    const fx = from % W, fy = (from / W) | 0;
    const others = i => w.occ[i] && w.occ[i] !== this.id;
    const stationary = i => { const u = others(i) && w.unitById(w.occ[i]); return !!u && !u.moving; };
    const blocked = avoidUnits ? others : stationary;
    let p;
    if (t.building) p = findPathToBuilding(w, fx, fy, t.building, blocked);
    else if (t.site) p = findPathToBuilding(w, fx, fy, t.site, blocked);
    else if (t.near) p = findPathToBuilding(w, fx, fy, t.near, blocked);
    else if (t.inRange) p = findPathInRange(w, fx, fy, t.inRange, t.range, blocked);
    else if (t.nextTo !== undefined) p = findPathNextTo(w, fx, fy, t.nextTo, blocked);
    else p = findPath(w, fx, fy, t.tile % W, (t.tile / W) | 0, avoidUnits ? (i => others(i) && i !== t.tile) : (() => false));
    if (!p) { this.path = []; return false; }
    this.path = p;
    return true;
  }
  reached() {
    const t = this.target; if (!t) return false;
    if (t.building) return t.building.adjacent(this.tx, this.ty);
    if (t.site) return t.site.adjacent(this.tx, this.ty);
    if (t.near) return t.near.adjacent(this.tx, this.ty);
    if (t.inRange) return distTo(this, t.inRange) <= t.range;
    if (t.nextTo !== undefined) return this.tile !== t.nextTo && cheb(this.world.W, this.tile, t.nextTo) <= 1;
    return false;
  }
  onReached(t) { }        // hook for subclasses (enter a mine, start chopping...)
  onBlocked(t) { return false; } // hook: return true if handled

  // ---------- combat ----------
  damageRange() { const s = this.stats; return [Math.max(1, Math.ceil((s.damage + s.piercing) / 2)), s.damage + s.piercing]; }
  strike(t) {
    if (this.def.missile) return this.world.spawnMissile(this, t); // damage when the missile lands
    t.takeDamage(rollDamage(this.stats, t), this);
  }
  takeDamage(dmg, from) {
    if (!this.alive) return;
    this.hp = Math.max(0, this.hp - dmg);
    this.world.fx.push({ x: this.x, y: this.y - 20, t: 0, text: '-' + dmg });
    this.world.underAttack(this, from);
    if (this.hp <= 0) {
      if (from && from.owner && from.owner !== this.owner && from.owner.stats) from.owner.stats.kills++;
      return this.die();
    }
    // units fight back against other units and against towers shooting at them
    if (this.def.retaliate && from && from.targetable && (from instanceof Unit || (from.def && from.def.attack)) &&
        (!this.attackTarget || !(this.attackTarget instanceof Unit)) && !this.moving && !this.casting) this.fightFrom(from, this.stats.sight + 7);
    // a unit of a group with a tactic that cannot hit its chosen target answers whoever is hitting it
    else if (this.squad != null && from instanceof Unit && from.targetable && this.attackTarget && this.attackTarget !== from && !this.casting &&
        this.def.autoAcquire && rtiles(this.world.W, this.tile, from.tile) <= this.stats.range &&
        (!this.attackTarget.targetable || distTo(this, this.attackTarget) > this.stats.range) && !(this.playerTarget && this.playerTarget === this.attackTarget)) {
      const sim = this.world.simulating; this.world.simulating = true;
      this.orderAttack(from, true); if (this.tLock) { this.tLock.target = from; this.tLock.since = this.world.time; }
      this.world.simulating = sim;
    }
  }
  die() {
    const w = this.world;
    this.stop();
    this.dying = true; this.deathT = 0; this.hp = 0;
    if (this.owner && this.owner.stats) this.owner.stats.unitsLost++;
    // the body keeps its tile while the death animation plays, so nobody steps onto it at once
    if (this.step) { if (w.occ[this.step.to] === this.id) w.occ[this.step.to] = 0; this.step = null; }
    w.occ[this.tile] = this.id;
    this.anim = 0;
    if (this.def.machine) { w.impacts.push({ x: this.x, y: this.y - 6, t: 0 }); } // wrecked: a burst, no corpse
  }
  // current target is out of reach (crowd, walls...): fight something else nearby
  retarget() {
    const cur = this.attackTarget;
    const e = this.squadTarget(cur) || this.findEnemy(this.stats.sight + 3);
    if (e && e !== cur) { this.orderAttack(e, true); return true; }
    let best = null, bd = Infinity;
    for (const b of this.world.buildings) {
      if (b === cur || !b.targetable || !this.owner.hostile(b.owner)) continue;
      const d = distTo(this, b);
      if (d < bd && d <= this.stats.sight + 6) { bd = d; best = b; }
    }
    if (best) {
      const am = this.attackMove; this.stop(); this.attackMove = am;
      this.attackTarget = best; this.target = { near: best };
      if (this.repath(false)) return true;
      this.attackTarget = cur; this.target = null;
    }
    return false;
  }

  // returns true when the unit is busy swinging (no movement this frame)
  updateAttack(dt) {
    const t = this.attackTarget, W = this.world.W;
    if (!t.targetable) {
      this.attackTarget = null; this.swingT = 0; this.target = null; this.path = [];
      const r = this.resumeTarget; this.resumeTarget = null;
      if (r && r.targetable) { this.attackTarget = r; this.chaseT = 1; }  // back to the original target
      return false;
    }
    const range = this.stats.range, isUnit = t instanceof Unit;
    // too close to shoot (ballista): another target, else back off a few tiles
    if (this.def.minRange && !this.step && distTo(this, t) <= this.def.minRange) {
      const e = this.findEnemy(this.stats.sight);
      if (e) { this.orderAttack(e, true); return false; }
      const dx = Math.sign(this.tx - t.tx) || 1, dy = Math.sign(this.ty - t.ty), W2 = this.world.W;
      const sim = this.world.simulating; this.world.simulating = true;
      this.orderMove(Math.max(0, Math.min(W2 - 1, this.tx + dx * 3)), Math.max(0, Math.min(this.world.H - 1, this.ty + dy * 3)));
      this.world.simulating = sim;
      return false;
    }
    // hitting a building: switch to enemy soldiers that come close (like the original game)
    if (!isUnit && this.def.autoAcquire && (this.scanT += dt) > 0.5) {
      this.scanT = 0;
      const e = this.findEnemy(2);
      if (e) { this.orderAttack(e, true); return false; }
    }
    if (!this.step && distTo(this, t) <= range) {
      this.path = []; this.target = null;
      const fx = isUnit ? t.tx : Math.max(t.tx, Math.min(t.tx + t.w - 1, this.tx));
      const fy = isUnit ? t.ty : Math.max(t.ty, Math.min(t.ty + t.h - 1, this.ty));
      const d = dirIndex(fx - this.tx, fy - this.ty); if (d >= 0) this.dir = d;
      const ft = this.def.attackFrameTime;
      if (!this.hitDone && this.swingT >= this.def.hitFrame * ft) { this.strike(t); this.hitDone = true; }
      this.swingT += dt;
      if (this.swingT >= this.def.attackCycle) { this.swingT = 0; this.hitDone = false; }
      return true;
    }
    // chase: re-plan when the victim changed tile (or regularly)
    this.swingT = 0; this.hitDone = false;
    this.chaseT += dt;
    if (range > 1) { // ranged: get within range, no need to touch the target
      if (!this.step && this.chaseT > 0.25 && (!this.target || this.target.inRange !== t || !this.path.length)) {
        this.chaseT = 0; this.target = { inRange: t, range };
        if (!this.repath(false) && !this.repath(true)) { this.target = null; if (!this.retarget()) this.chaseT = -0.5; }
      }
      return false;
    }
    if (!isUnit) {
      if (!this.step && (!this.target || this.target.near !== t || !this.path.length) && this.chaseT > 0.25) {
        this.chaseT = 0; this.target = { near: t };
        if (!this.repath(false)) { // every free side is taken: hit something else rather than wait
          this.target = null;
          if (!this.retarget()) { this.blockedT = (this.blockedT || 0) + 0.25; if (this.blockedT > 6) { this.blockedT = 0; this.attackTarget = null; } }
        } else this.blockedT = 0;
      }
      return false;
    }
    if (!this.step && (!this.target || this.target.nextTo !== t.tile || !this.path.length) && this.chaseT > 0.25) {
      this.chaseT = 0;
      this.target = { nextTo: t.tile };
      if (!this.repath(false) && !this.repath(true)) { this.target = null; this.retarget(); }
    }
    return false;
  }

  // ---------- per-frame update ----------
  update(dt) {
    if (this.dying) {
      const w = this.world, before = this.deathT;
      this.deathT += dt;
      const release = this.def.anims.death.length * DEATH_FRAME_TIME + 0.6;
      if (before < release && this.deathT >= release && w.occ[this.tile] === this.id) w.occ[this.tile] = 0;
      if (this.deathT > (this.def.corpseTime || CORPSE_TIME)) w.removeUnit(this);
      return;
    }
    if (this.def.mana) this.mana = Math.min(this.maxMana, this.mana + this.def.mana.regen * dt);
    this.watchdog(dt);
    if (this.casting) { this.updateCasting(dt); return; }
    if (this.autoHeal) { this.scanHeal(dt); if (this.casting) return; }
    if (this.autoVision) this.scanVision(dt);
    if (this.healTarget) { this.updateHeal(dt); this.updateMove(dt); return; }
    // leash: an automatic fight (retaliation, enemy in sight, computer defence) is not chased across the map
    if (this.attackTarget && this.leash && cheb(this.world.W, this.tile, this.leash.tile) > this.leash.r) { this.giveUpFight(); return; }
    // a guard does not chase too far from its post
    if (this.guard && this.guard.kind === 'hold' && this.attackTarget && cheb(this.world.W, this.tile, this.guard.post) > this.stats.sight + 2) {
      this.attackTarget = null; this.resumeTarget = null; this.path = []; this.target = null;
    }
    if (this.attackTarget && this.squad != null) this.followTactic(dt);
    if (this.attackTarget && this.updateAttack(dt)) return;
    if (!this.attackTarget) this.updateIdleCombat(dt);
    if (this.guard) this.updateGuard();
    this.updateMove(dt);
  }

  // auto-acquire enemies when idle, fight on the way during an attack-move
  updateIdleCombat(dt) {
    const idle = !this.moving && !this.inside;
    if (!this.def.autoAcquire || !(idle || this.attackMove >= 0)) return;
    if ((this.scanT += dt) < 0.5) return;
    this.scanT = 0;
    // units first; with none around, an enemy building in sight
    const e = this.squadTarget() || this.findEnemy(this.stats.sight) || this.findEnemyBuilding(this.stats.sight);
    if (e) { this.fightFrom(e, this.stats.sight + (this.attackMove >= 0 ? 10 : 7)); return; }
    if (idle && this.attackMove >= 0) { // resume the attack-move after a fight
      if (this.tile === this.attackMove || !this.orderAttackMove(this.attackMove % this.world.W, (this.attackMove / this.world.W) | 0)) this.attackMove = -1;
    }
  }

  updateMove(dt) {
    const w = this.world, W = w.W, t = this.target;
    if (!this.step && t && this.reached()) { this.path = []; this.target = null; this.wait = 0; this.onReached(t); return; }
    if (!this.step && this.path.length && !w.walk[this.path[0]]) { // a building appeared on the way
      if (!this.repath(false) && !this.repath(true)) { if (!this.onBlocked(t)) this.stop(); return; }
    }
    if (!this.step && this.path.length) {
      const next = this.path[0];
      const occ = w.occ[next];
      if (occ && occ !== this.id) {
        const other = w.unitById(occ);
        if (t && t.tile !== undefined && this.path.length === 1 && other && !other.busy) { this.stop(); } // destination taken: stay here
        else {
          // anti-jam 1: an idle unit of ours standing in the way steps aside
          if (other && other.owner === this.owner && other.canStepAside() && this.wait === 0)
            other.stepAside([this.tile, next, ...this.path.slice(1, 4)]);
          this.wait += dt;
          if (this.wait > 0.35) {
            this.wait = 0;
            if (this.repath(true)) return;               // a way around the crowd
            if (this.attackTarget) { this.path = []; this.target = null; if (!this.retarget()) this.chaseT = 0; return; }
            if (!this.repath(false) && !this.onBlocked(t)) this.stop();
          }
        }
      } else {
        this.wait = 0;
        this.path.shift();
        const nx = next % W, ny = (next / W) | 0;
        this.dir = dirIndex(nx - this.tx, ny - this.ty);
        w.occ[next] = this.id;
        this.step = { to: next, fx: nx * TILE + TILE / 2, fy: ny * TILE + TILE / 2 };
      }
    }
    if (this.step) {
      const s = this.step, dx = s.fx - this.x, dy = s.fy - this.y, d = Math.hypot(dx, dy), mv = this.speed * dt;
      this.anim += dt;
      if (d <= mv) {
        this.x = s.fx; this.y = s.fy;
        if (w.occ[this.tile] === this.id) w.occ[this.tile] = 0;
        this.tx = s.to % W; this.ty = (s.to / W) | 0;
        this.step = null;
        if (!this.path.length && t && t.tile !== undefined) this.target = null;
        // re-plan the rest of the way at every tile: the world changes (units, buildings, trees)
        else if (this.path.length > 1 && t) { const keep = this.path; if (!this.repath(false)) this.path = keep; }
      } else { this.x += dx / d * mv; this.y += dy / d * mv; }
    } else if (!this.path.length) {
      this.anim = 0;
      if (t && t.tile === undefined && !this.attackTarget) { // could not reach the goal (blocked): retry
        this.wait += dt;
        if (this.wait > 0.5) { this.wait = 0; if (!this.onBlocked(t) && !this.repath(true)) this.repath(false); }
      }
    }
  }

  // ---------- anti-jam ----------
  // an idle unit can be asked to make room
  canStepAside() {
    return this.alive && !this.dying && !this.inside && !this.moving && !this.attackTarget && !this.casting &&
      !this.chop && !this.repairing && !this.swinging();
  }
  stepAside(avoid) {
    const w = this.world, W = w.W, bad = new Set(avoid);
    let best = -1, bd = Infinity;
    for (let r = 1; r <= 3 && best < 0; r++)
      for (let y = this.ty - r; y <= this.ty + r; y++) for (let x = this.tx - r; x <= this.tx + r; x++) {
        if (x < 0 || y < 0 || x >= W || y >= w.H) continue;
        const i = y * W + x;
        if (bad.has(i) || !w.walk[i] || w.occ[i] || w.comp[i] !== w.comp[this.tile]) continue;
        // prefer spots away from the units that need to pass
        let d = Math.hypot(x - this.tx, y - this.ty);
        for (const a of avoid) d -= Math.hypot(x - a % W, y - ((a / W) | 0)) * 0.3;
        if (d < bd) { bd = d; best = i; }
      }
    if (best < 0) return false;
    const work = this.job && this.workSnapshot ? this.workSnapshot() : null; // a worker goes back to its job afterwards
    const sim = w.simulating; w.simulating = true; // keeps guard duties
    const ok = this.orderMove(best % W, (best / W) | 0);
    w.simulating = sim;
    if (work && (work.job || work.move !== undefined)) this.retryWork = { t: 0.6, r: work };
    return ok;
  }
  // anti-jam 2: a unit that wants to move but has not moved for a while tries harder, step by step
  watchdog(dt) {
    const wd = this.wd || (this.wd = { t: 0, tile: this.tile, n: 0 });
    if ((wd.t += dt) < 2) return;
    wd.t = 0;
    const wants = (this.path.length > 0 || (this.target && !this.swinging())) && !this.inside && !this.dying && !this.casting;
    if (!wants || this.tile !== wd.tile || this.step) { wd.n = 0; wd.tile = this.tile; return; }
    wd.n++;
    const w = this.world, W = w.W;
    if (wd.n === 2) { // 4 s: clear the way around us, look for another way
      for (const u of w.units) if (u !== this && u.owner === this.owner && cheb(W, u.tile, this.tile) <= 1 && u.canStepAside()) u.stepAside([this.tile, ...this.path.slice(0, 3)]);
      this.repath(true) || this.repath(false);
    } else if (wd.n === 4) { // 8 s: settle for a nearby free tile, or start the job again
      if (this.job && this.resumeWork) { const r = this.workSnapshot(); const sim = w.simulating; w.simulating = true; this.stop(); this.resumeWork(r); w.simulating = sim; }
      else if (this.target && this.target.tile !== undefined) {
        const i = w.nearestFreeTile(this.target.tile % W, (this.target.tile / W) | 0, this);
        if (i >= 0 && i !== this.target.tile) { this.target = { tile: i }; this.repath(false); }
      }
    } else if (wd.n >= 6) { // 12 s: give up (a worker tries its job again a bit later)
      const r = this.job && this.workSnapshot ? this.workSnapshot() : null;
      const sim = w.simulating; w.simulating = true; this.stop(); w.simulating = sim;
      if (r && (r.job || r.move !== undefined)) this.retryWork = { t: 1 + Math.random() * 2, r };
      wd.n = 0;
    }
  }

  // ---------- animation ----------
  animSet() { return { stand: this.def.anims.stand, walk: this.def.anims.walk }; }
  // current sprite: {sheet, f:[sx,sy,w,h,ax,ay], flip, alpha}
  frame() {
    const A = this.def.anims, F = this.def.frames, d = DIRS[this.dir];
    const pick = row => F[row][d.col];
    let f, alpha = 1;
    if (this.dying) {
      const k = Math.min(A.death.length - 1, Math.floor(this.deathT / DEATH_FRAME_TIME));
      for (let i = k; i >= 0 && !f; i--) f = pick(A.death[i]); // some death rows only exist for a few directions
      if (!f) f = F[A.death[0]][0];
      alpha = Math.min(1, ((this.def.corpseTime || CORPSE_TIME) - this.deathT) / (this.def.corpseTime ? 1 : 2.5));
    } else if (this.swinging()) {
      const ft = this.def.attackFrameTime, n = A.attack.length;
      f = pick(A.attack[Math.min(n - 1, Math.floor(this.swingT / ft))]);
      if (this.swingT >= n * ft) f = pick(this.animSet().stand[0]);
    } else {
      const set = this.animSet();
      const seq = this.step ? set.walk : set.stand;
      f = pick(seq[Math.floor(this.anim / 0.13) % seq.length]);
    }
    return { sheet: this.def.sheet, f, flip: d.flip, alpha };
  }
  swinging() { return !!this.attackTarget && !this.step && this.attackTarget.targetable && distTo(this, this.attackTarget) <= this.stats.range; }

  status() {
    if (this.attackTarget) return this.swinging() ? `Attacking: ${this.attackTarget.name}` : `Chasing: ${this.attackTarget.name}`;
    if (this.healTarget) return `Going to heal: ${this.healTarget.name}`;
    if (this.guard) return this.guard.kind === 'hold' ? 'Guarding' : 'Patrolling';
    if (this.attackMove >= 0) return 'Attack-moving';
    return this.moving ? 'Moving' : 'Idle';
  }
}

// ---------- worker: gold, wood, construction ----------
class Peon extends Unit {
  constructor(world, tx, ty, owner) {
    super(world, 'peon', tx, ty, owner);
    this.job = null;    // {kind:'gold', mine} | {kind:'wood', anchor} | {kind:'build', plan}
    this.carry = null;  // {kind:'gold'|'wood', amount}
    this.chop = null;   // {tree, t} while cutting wood
    this.insideT = 0;
    this.repairing = null; // building being repaired
    this.autoRepair = false; this.repairScan = Math.random() * 0.5;
  }
  get busy() { return super.busy || !!this.inside || !!this.chop || !!this.repairing; }
  get speed() { return this.carry ? this.def.stats.speedLoaded : this.def.stats.speed; } // slower when loaded

  stop() { super.stop(); this.job = null; this.chop = null; this.repairing = null; }

  // repair a damaged building; `resume` = what to go back to afterwards (auto-repair)
  orderRepair(b, resume) {
    if (!b || !b.built || b.removed || b.owner !== this.owner || b.hp >= b.maxHp || b.type === 'mine') return false;
    this.stop();
    this.job = { kind: 'repair', b, resume: resume || null };
    this.target = { building: b };
    if (this.repath(false)) return true;
    this.job = null; this.target = null; return false;
  }
  // snapshot of the current work, to pick it up again after an automatic repair
  workSnapshot() {
    const j = this.job;
    if (j && (j.kind === 'gold' || j.kind === 'wood')) return { job: j };
    if (this.target && this.target.tile !== undefined) return { move: this.target.tile };
    return {};
  }
  resumeWork(r) {
    const W = this.world.W;
    if (!r) return;
    if (r.job && r.job.kind === 'gold' && !r.job.mine.removed && r.job.mine.gold > 0) this.orderHarvest(r.job.mine);
    else if (r.job && r.job.kind === 'wood') this.orderChop(r.job.anchor);
    else if (r.move !== undefined) this.orderMove(r.move % W, (r.move / W) | 0);
    else if (this.carry) this.goHome(); // drop what we carry
  }
  startRepair(b) {
    if (!b.targetable || b.hp >= b.maxHp) return this.finishRepair();
    this.repairing = b;
    const w = this.world, fx = Math.max(b.tx, Math.min(b.tx + b.w - 1, this.tx)), fy = Math.max(b.ty, Math.min(b.ty + b.h - 1, this.ty));
    const d = dirIndex(fx - this.tx, fy - this.ty); if (d >= 0) this.dir = d;
    this.anim = 0;
  }
  finishRepair() {
    const r = this.job && this.job.kind === 'repair' ? this.job.resume : null;
    this.repairing = null; this.job = null;
    if (r) this.resumeWork(r);
  }
  // repairing costs a share of the building price (RULES.repair) and goes as fast as building it
  updateRepair(dt) {
    const b = this.repairing, w = this.world, pl = this.owner;
    this.anim += dt;
    if (!b.targetable || b.hp >= b.maxHp || !b.adjacent(this.tx, this.ty)) return this.finishRepair();
    const hp = Math.min(b.maxHp - b.hp, b.maxHp / b.def.buildTime * dt);
    const debt = pl.repairDebt || (pl.repairDebt = { gold: 0, wood: 0 });
    debt.gold += b.def.cost.gold * RULES.repair.costShare * hp / b.maxHp;
    debt.wood += b.def.cost.wood * RULES.repair.costShare * hp / b.maxHp;
    const g = Math.floor(debt.gold), wd = Math.floor(debt.wood);
    if (pl.gold < g || pl.wood < wd) {
      w.alert(pl, pl.gold < g ? 'Not enough gold to repair' : 'Not enough lumber to repair', b.cx, b.cy, 'repair-money', 10);
      return this.finishRepair();
    }
    pl.gold -= g; pl.wood -= wd; debt.gold -= g; debt.wood -= wd;
    b.hp = Math.min(b.maxHp, b.hp + hp);
    if (b.hp >= b.maxHp) { b.hp = b.maxHp; this.finishRepair(); }
  }
  // auto-repair: a peasant passing by a damaged building of ours repairs it, then goes back to work
  scanRepair(dt) {
    if ((this.repairScan += dt) < 0.5) return;
    this.repairScan = 0;
    if (this.inside || this.repairing || this.attackTarget || (this.job && (this.job.kind === 'build' || this.job.kind === 'repair'))) return;
    let best = null, bd = 4;
    for (const b of this.world.buildings) {
      if (b.owner !== this.owner || !b.built || b.removed || b.hp >= b.maxHp || b.type === 'mine') continue;
      const d = distTo(this, b);
      if (d < bd) { bd = d; best = b; }
    }
    if (best) this.orderRepair(best, this.workSnapshot());
  }

  orderHarvest(mine) {
    if (mine.gold <= 0) return false;
    this.stop();
    this.job = { kind: 'gold', mine };
    return this.carry ? this.goHome() : this.goTo(mine);
  }
  orderChop(tree) {
    this.stop();
    this.job = { kind: 'wood', anchor: tree };
    return this.carry ? this.goHome() : this.goToTree(tree);
  }
  orderBuild(plan) {
    this.stop();
    this.job = { kind: 'build', plan };
    this.target = { site: plan };
    if (this.repath(false)) return true;
    this.stop(); return false;
  }

  goHome() {
    const hall = this.world.nearestDepot(this.x, this.y, this.owner, this.carry ? this.carry.kind : 'gold');
    if (hall) return this.goTo(hall);
    this.job = null; return false;
  }
  goTo(b) {
    this.chop = null;
    this.target = { building: b };
    if (this.repath(false)) return true;
    this.job = null; this.target = null;
    return false;
  }
  goToTree(tree) {
    this.chop = null;
    this.target = { nextTo: tree, tree: true };
    if (this.repath(false)) return true;
    const w = this.world, alt = w.findTreeNear(tree % w.W, (tree / w.W) | 0, w.comp[this.tile], tree);
    if (alt >= 0 && alt !== tree) { this.target = { nextTo: alt, tree: true }; if (this.repath(false)) return true; }
    this.job = null; this.target = null;
    return false;
  }
  nextTree() {
    const w = this.world, a = this.job.anchor;
    const t = w.findTreeNear(a % w.W, (a / w.W) | 0, w.comp[this.tile]);
    if (t < 0) { this.job = null; return false; }
    return this.goToTree(t);
  }

  onReached(t) {
    if (t.building && this.job && this.job.kind === 'repair' && this.job.b === t.building) return this.startRepair(t.building);
    if (t.building) return this.enter(t.building);
    if (t.tree) return this.startChop(t.nextTo);
    if (t.site) {
      const w = this.world, r = w.startConstruction(t.site, this), name = t.site.def.name;
      if (r === true) { this.siteWait = 0; return; }
      if (r === 'wait') { // units standing on the site: wait a little, then give up with a warning
        this.target = t; this.siteWait = (this.siteWait || 0) + 0.016;
        if (this.siteWait > 4) { this.siteWait = 0; w.alert(this.owner, `${name}: the site is blocked`, t.site.cx, t.site.cy); this.stop(); }
        return;
      }
      this.siteWait = 0;
      w.alert(this.owner, r === "Can't build there" ? `${name}: the site is no longer free` : `${name}: ${r.toLowerCase()}`, t.site.cx, t.site.cy);
      this.stop();
    }
  }
  onBlocked(t) {
    if (t && t.tree && !this.world.isTree(t.nextTo)) { this.nextTree(); return true; }
    return false;
  }

  hide(b, time) {
    const w = this.world;
    if (w.occ[this.tile] === this.id) w.occ[this.tile] = 0;
    this.inside = b; b.occupants++;
    this.insideT = time; this.anim = 0; this.path = []; this.step = null;
  }

  // reached the ring around a building
  enter(b) {
    const w = this.world;
    if (!b.built || (b.owner && b.owner !== this.owner)) { this.job = null; return; }
    if (b.type === 'mine') {
      if (b.gold <= 0 || !this.job || this.job.kind !== 'gold') { this.job = null; return; }
      return this.hide(b, MINE_TIME);
    }
    if (b.def.hall || b.def.lumber) {
      if (!this.carry || (b.def.lumber && !b.def.hall && this.carry.kind !== 'wood')) { // nothing to drop here: straight to the resource
        if (this.job && this.job.kind === 'gold') return this.goTo(this.job.mine);
        if (this.job && this.job.kind === 'wood') return this.nextTree();
        return;
      }
      // a keep adds gold to every load (Warcraft II: +10)
      const amount = this.carry.amount + (this.carry.kind === 'gold' && b.def.goldBonus ? b.def.goldBonus : 0);
      this.owner[this.carry.kind] += amount;
      if (this.owner.stats) this.owner.stats[this.carry.kind] += amount;
      this.carry = null;
      return this.hide(b, HALL_TIME);
    }
    this.job = null;
  }

  // leave a building: put the peon on the free tile closest to where he is heading
  placeOutside(b, px, py) {
    const w = this.world;
    const spot = w.freeTileAround(b, px, py);
    if (spot < 0) return false;
    b.occupants--; this.inside = null;
    this.tx = spot % w.W; this.ty = (spot / w.W) | 0;
    this.x = this.tx * TILE + TILE / 2; this.y = this.ty * TILE + TILE / 2;
    w.occ[spot] = this.id;
    const d = dirIndex(Math.round((px - this.x) / TILE), Math.round((py - this.y) / TILE));
    if (d >= 0) this.dir = d;
    return true;
  }

  exit() {
    const w = this.world, b = this.inside;
    if (b.type === 'mine') {
      const hall = w.nearestHall(b.cx, b.cy, this.owner);
      const to = hall || { cx: b.cx, cy: b.bottom + TILE };
      if (!this.placeOutside(b, to.cx, to.cy)) { this.insideT = 0.3; return; }
      const amount = Math.min(GOLD_PER_TRIP, b.gold); b.gold -= amount;
      this.carry = { kind: 'gold', amount };
      if (hall && this.job) this.goTo(hall); else this.job = null;
      return;
    }
    let to = { cx: b.cx, cy: b.bottom + TILE };
    if (this.job && this.job.kind === 'gold' && this.job.mine.gold > 0) to = this.job.mine;
    else if (this.job && this.job.kind === 'wood') to = { cx: (this.job.anchor % w.W + .5) * TILE, cy: (((this.job.anchor / w.W) | 0) + .5) * TILE };
    if (!this.placeOutside(b, to.cx, to.cy)) { this.insideT = 0.3; return; }
    if (this.job && this.job.kind === 'gold' && this.job.mine.gold > 0) this.goTo(this.job.mine);
    else if (this.job && this.job.kind === 'wood') this.nextTree();
    else this.job = null;
  }

  // construction finished
  leaveSite(b) {
    if (!this.placeOutside(b, b.cx, b.bottom + TILE)) {
      const w = this.world, spot = w.nearestFreeTile(b.tx, b.ty + b.h, null, w.ringTile(b));
      if (spot < 0) return false;
      b.occupants--; this.inside = null;
      this.tx = spot % w.W; this.ty = (spot / w.W) | 0;
      this.x = this.tx * TILE + TILE / 2; this.y = this.ty * TILE + TILE / 2; w.occ[spot] = this.id;
    }
    this.job = null; this.dir = 4;
    return true;
  }

  startChop(tree) {
    const w = this.world;
    if (!w.isTree(tree)) return this.nextTree();
    this.chop = { tree, t: CHOP_TIME };
    this.dir = dirIndex(tree % w.W - this.tx, ((tree / w.W) | 0) - this.ty);
  }

  update(dt) {
    const w = this.world;
    if (this.inside && !this.dying) {
      if (!this.inside.built) return; // building a structure: the site lets us out
      this.insideT -= dt; if (this.insideT <= 0) this.exit();
      return;
    }
    if (this.retryWork && !this.moving && !this.dying && (this.retryWork.t -= dt) <= 0) { const r = this.retryWork.r; this.retryWork = null; this.resumeWork(r); }
    // a peasant pulled into a fight goes back to work once it is over
    if (this.afterFight && !this.attackTarget && !this.moving && !this.dying) { const r = this.afterFight; this.afterFight = null; this.leash = null; this.resumeWork(r); }
    if (this.autoRepair && !this.dying) this.scanRepair(dt);
    if (this.repairing && !this.dying) return this.updateRepair(dt);
    if (this.chop && !this.dying) {
      this.anim += dt;
      if (!w.isTree(this.chop.tree)) { this.chop = null; this.nextTree(); return; }
      this.chop.t -= dt;
      if (this.chop.t <= 0) {
        const tree = this.chop.tree; this.chop = null;
        if (w.chopTree(tree)) { this.carry = { kind: 'wood', amount: WOOD_PER_TRIP + w.woodBonus(this.owner) }; this.goHome(); }
        else this.nextTree();
      }
      return;
    }
    super.update(dt);
  }

  animSet() {
    const A = this.def.anims;
    if (this.carry && this.carry.kind === 'gold') return { stand: A.standGold, walk: A.walkGold };
    if (this.carry && this.carry.kind === 'wood') return { stand: A.standWood, walk: A.walkWood };
    return super.animSet();
  }
  frame() {
    if ((this.chop || this.repairing) && !this.dying) { // chopping / repairing use the attack swing, like the original game
      const A = this.def.anims, d = DIRS[this.dir];
      const k = Math.floor((this.chop ? CHOP_TIME - this.chop.t : this.anim) / 0.14) % A.attack.length;
      return { sheet: this.def.sheet, f: this.def.frames[A.attack[k]][d.col], flip: d.flip, alpha: 1 };
    }
    return super.frame();
  }

  status() {
    if (this.attackTarget) return super.status();
    if (this.chop) return 'Chopping wood';
    if (this.repairing) return `Repairing: ${this.repairing.name}`;
    if (this.inside) return !this.inside.built ? `Building: ${this.inside.name}` : this.inside.type === 'mine' ? 'In the mine' : 'Dropping off';
    const k = this.job && this.job.kind;
    if (this.moving) {
      if (this.carry) return this.carry.kind === 'gold' ? 'Returning gold' : 'Returning lumber';
      if (k === 'gold') return 'Going to the mine';
      if (k === 'wood') return 'Going to chop wood';
      if (k === 'build') return `Going to build: ${BUILDING_TYPES[this.job.plan.type].name}`;
      if (k === 'repair') return `Going to repair: ${this.job.b.name}`;
      return 'Moving';
    }
    return this.carry ? `Carrying ${this.carry.amount} ${this.carry.kind === 'gold' ? 'gold' : 'lumber'}` : 'Idle';
  }
}

const UNIT_CLASSES = { Unit, Peon };
function createUnit(world, type, tx, ty, owner) {
  const def = UNIT_TYPES[type], C = UNIT_CLASSES[def.cls];
  return C === Peon ? new Peon(world, tx, ty, owner) : new C(world, type, tx, ty, owner);
}
