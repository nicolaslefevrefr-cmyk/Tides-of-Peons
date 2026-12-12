// Buildings: sprite rects (from mines.png / buildings.png), footprints, placement, training

// harvesting constants (GOLD_PER_TRIP, MINE_TIME, HALL_TIME, CHOP_TIME...) come from rules.js

// construction-site sprites ("traces" on the ground) from mines.png, last column
const SITE_SMALL = ['mines', [595, 147, 48, 39]];  // small buildings (farm)
const SITE_LARGE = ['mines', [587, 206, 61, 52]];  // large buildings (barracks, town hall)
// destruction (mines.png, columns 5-6): flying fragments, then ground traces that shrink and fade
const EXPLOSION_FRAGMENTS = ['mines', [440, 140, 66, 60]];
const RUBBLE_STAGES = [            // biggest first
  ['mines', [443, 12, 63, 59]],
  ['mines', [446, 78, 56, 52]],
  ['mines', [519, 150, 32, 32]],
  ['mines', [521, 184, 28, 26]],
];
// seconds: explosion, then how long each trace stage stays, then the final fade
const DEBRIS_TIMING = { boom: 1.1, stages: [14, 10, 8, 7], fade: 3 };
// the original explosion animation (missiles.png, 16 frames), followed by the flying fragments
const EXPLOSION_FRAMES = [[9, 184, 50, 31], [73, 185, 49, 30], [138, 184, 44, 38], [202, 183, 48, 39], [265, 180, 50, 42], [329, 178, 57, 49],
  [394, 175, 56, 52], [458, 170, 58, 58], [521, 168, 63, 59], [588, 168, 61, 59], [660, 170, 60, 57], [724, 178, 61, 49], [788, 182, 56, 43],
  [854, 180, 54, 43], [918, 175, 52, 47], [980, 174, 51, 44]];
// a town hall must keep this many free tiles between itself and any gold mine
const HALL_MINE_GAP = 3;
function rectGap(a, tx, ty, w, h) {
  return Math.max(tx - (a.tx + a.w), a.tx - (tx + w), ty - (a.ty + a.h), a.ty - (ty + h));
}
const BUILDING_ARMOR = RULES.combat.buildingArmor;
// cost / hit points / vision / food / build time from the original game (time scaled by TIME_FACTOR)
const fromRules = k => {
  const r = RULES.buildings[k];
  const d = { cost: { gold: r.gold, wood: r.wood }, buildTime: scaleTime(r.time), hp: r.hp, sight: r.sight, food: r.food || 0, requires: r.requires || null };
  // shooting buildings (towers): attack stats like a unit; the reload time is not a duration of the economy, so it is not scaled
  if (r.damage) d.attack = { damage: r.damage, piercing: r.piercing || 0, range: r.range, minRange: r.minRange || 0, cooldown: r.cooldown || 1.5, splash: r.splash || 0, armor: r.armor, sight: r.sight };
  return d;
};

// rect = [x, y, w, h] in the source sheet; size = footprint in tiles
const BUILDING_TYPES = {
  mine: {
    name: 'Gold Mine', sheet: 'mines', size: 3,
    rect: [13, 12, 96, 89],      // empty mine (top-left)
    rectBusy: [13, 108, 96, 89], // occupied mine (just below)
  },
  townhall: {
    name: 'Town Hall', sheet: 'buildings', size: 4, rect: [270, 17, 119, 104], hall: true, trains: ['peon'],
    half: [270, 154, 111, 95], upgrades: ['keep'], ...fromRules('townhall'),
  },
  keep: { // upgraded town hall: more gold per trip, unlocks the stables
    name: 'Keep', sheet: 'buildings', size: 4, rect: [5, 5, 122, 118], hall: true, trains: ['peon'],
    half: [8, 145, 119, 106], upgradeOnly: true, ...fromRules('keep'), goldBonus: 10,
  },
  // The 3rd column of the second-to-last row is the oil refinery; the barracks is the 4th one.
  // Swap to [206, 458, 95, 95] to use the 3rd column instead.
  barracks: {
    name: 'Barracks', sheet: 'buildings', size: 3, rect: [307, 458, 96, 95], trains: ['footman', 'archer', 'ballista'],
    half: [307, 558, 96, 92], ...fromRules('barracks'),
  },
  lumbermill: { // wood drop-off, +25 lumber per trip, required for archers
    name: 'Lumber Mill', sheet: 'buildings', size: 3, rect: [105, 271, 95, 85], lumber: true,
    half: [107, 370, 93, 82], ...fromRules('lumbermill'),
  },
  stables: { // knights are trained here
    name: 'Stables', sheet: 'buildings', size: 3, rect: [205, 264, 95, 96], trains: ['knight'],
    half: [206, 360, 93, 95], ...fromRules('stables'),
  },
  blacksmith: { // sword / shield upgrades; required for knights and cannon towers
    name: 'Blacksmith', sheet: 'buildings', size: 3, rect: [4, 264, 96, 96],
    half: [4, 365, 96, 90], ...fromRules('blacksmith'),
  },
  // towers (buildings.png, the two small columns): Scout Tower first, then upgraded to a Guard or Cannon Tower
  scouttower: {
    name: 'Scout Tower', sheet: 'buildings', size: 2, rect: [468, 5, 58, 63],
    half: [469, 86, 57, 46], upgrades: ['guardtower', 'cannontower'], ...fromRules('scouttower'),
  },
  guardtower: {
    name: 'Guard Tower', sheet: 'buildings', size: 2, rect: [401, 135, 58, 65], missile: 'arrow',
    half: [401, 199, 60, 63], upgradeOnly: true, ...fromRules('guardtower'),
  },
  cannontower: {
    name: 'Cannon Tower', sheet: 'buildings', size: 2, rect: [468, 135, 58, 65], missile: 'cannonball',
    half: [468, 199, 60, 63], upgradeOnly: true, ...fromRules('cannontower'),
  },
  farm: {
    name: 'Farm', sheet: 'buildings', size: 2, rect: [398, 4, 64, 64],
    half: [398, 73, 63, 59], ...fromRules('farm'),
  },
};

let nextBuildingId = 1;
class Building {
  constructor(type, tx, ty, owner = null) {
    this.id = nextBuildingId++;
    this.owner = owner; // Player, or null for neutral gold mines
    this.type = type; this.def = BUILDING_TYPES[type];
    this.maxHp = this.def.hp || 0; this.hp = this.maxHp; this.removed = false;
    this.tx = tx; this.ty = ty; this.w = this.h = this.def.size;
    this.occupants = 0;
    this.gold = 0;
    this.queue = []; this.trainT = 0; // queue: unit types waiting to be trained (first = in progress)
    this.built = true; this.progress = 1; this.builder = null;
    this.upgrading = null; // { to: building type, t: seconds spent } while a tower is being upgraded
    this.researching = null; // { key, t } while a research runs here
    this.reload = 0; this.shootTarget = null; // towers
  }
  // attack stats of a tower (same shape as a unit's stats, used by rollDamage and the missiles)
  get stats() { return this.def.attack || null; }
  get x() { return this.cx; }
  get y() { return this.cy - 18; } // missiles leave from the top of the tower
  // under construction: site traces < 50 %, half-built sprite < 100 %, then the final sprite
  spriteInfo() {
    if (!this.built) {
      if (this.progress < 0.5) return this.def.size <= 2 ? SITE_SMALL : SITE_LARGE;
      return [this.def.sheet, this.def.half];
    }
    if (this.upgrading) { const to = BUILDING_TYPES[this.upgrading.to]; return [to.sheet, to.half]; } // scaffolding
    return [this.def.sheet, this.spriteRect()];
  }
  get name() { return this.def.name; }
  get armor() { return BUILDING_ARMOR; }
  get alive() { return !this.removed && (this.maxHp === 0 || this.hp > 0); }
  get targetable() { return !this.removed && this.maxHp > 0 && this.hp > 0; } // mines cannot be attacked
  takeDamage(dmg, from) {
    if (!this.targetable) return;
    this.hp = Math.max(0, this.hp - dmg);
    this.world.fx.push({ x: this.cx, y: this.cy - 10, t: 0, text: '-' + dmg });
    if (this.hp <= 0) this.world.destroyBuilding(this, from);
    else this.world.underAttack(this, from);
  }
  get cx() { return (this.tx + this.w / 2) * TILE; }
  get cy() { return (this.ty + this.h / 2) * TILE; }
  get bottom() { return (this.ty + this.h) * TILE; }
  contains(x, y) { return x >= this.tx && y >= this.ty && x < this.tx + this.w && y < this.ty + this.h; }
  adjacent(x, y) { return !this.contains(x, y) && x >= this.tx - 1 && y >= this.ty - 1 && x <= this.tx + this.w && y <= this.ty + this.h; }
  // octile distance from tile (x,y) to the ring of tiles around the footprint
  distRing(x, y) {
    const dx = Math.max(this.tx - 1 - x, 0, x - (this.tx + this.w)), dy = Math.max(this.ty - 1 - y, 0, y - (this.ty + this.h));
    return Math.max(dx, dy) + 0.4142 * Math.min(dx, dy);
  }
  spriteRect() { return (this.type === 'mine' && this.occupants > 0) ? this.def.rectBusy : this.def.rect; }
  status() {
    if (!this.built) return `Under construction`;
    if (this.upgrading) return `Upgrading to ${BUILDING_TYPES[this.upgrading.to].name}`;
    if (this.researching) return `Researching ${RULES.research[this.researching.key].name}`;
    if (this.hp < this.maxHp * 0.3) return 'Heavily damaged';
    if (this.type === 'mine') return this.gold <= 0 ? 'Depleted' : this.occupants ? `In use (${this.occupants} peasant${this.occupants > 1 ? 's' : ''})` : 'Idle';
    if (this.def.trains && this.queue.length) return `Training: ${UNIT_TYPES[this.queue[0]].name}${this.queue.length > 1 ? ` (+${this.queue.length - 1} queued)` : ''}`;
    if (this.def.trains) return 'Ready';
    if (this.type === 'farm') return 'Provides 4 food';
    if (this.def.attack) return this.shootTarget && this.shootTarget.targetable ? 'Attacking' : 'Watching';
    if (this.def.upgrades) return 'Lookout';
    return 'Ready';
  }
}

// Place the starting buildings and the gold mines:
//  - each town hall in its corner zone (prepared by the world generator), with a mine nearby;
//  - mines in forest clearings (reachable only by cutting trees);
//  - the other mines spread over the map with a minimum distance between them.
// Buildings stand on grass only (never on dirt) with a free ring around them.
function placeBuildings(world, rnd, nMines, players, gen) {
  const { W, H } = world;
  const okFoot = (x, y, s, anyComp) => {
    if (x < 1 || y < 1 || x + s >= W || y + s >= H) return false;
    for (let yy = y - 1; yy <= y + s; yy++) for (let xx = x - 1; xx <= x + s; xx++) {
      const i = yy * W + xx, inside = xx >= x && yy >= y && xx < x + s && yy < y + s;
      if (!world.walk[i]) return false;
      if (inside && !Tiles[world.map[i]].buildable) return false;
      if (!anyComp && world.comp[i] !== world.mainComp) return false;
    }
    return true;
  };
  // town halls and mines keep their distance (like the original game)
  const gapOk = (type, x, y, s) => {
    if (type !== 'mine' && type !== 'townhall') return true;
    const other = type === 'mine' ? 'townhall' : 'mine';
    return world.buildings.every(b => b.type !== other || rectGap(b, x, y, s, s) >= HALL_MINE_GAP);
  };
  const candidates = (type, filter, anyComp) => {
    const s = BUILDING_TYPES[type].size, cand = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
      if (okFoot(x, y, s, anyComp) && gapOk(type, x, y, s) && (!filter || filter(x + s / 2, y + s / 2))) cand.push([x, y]);
    return cand;
  };
  const place = (type, filter, owner = null, pickFn, anyComp) => {
    const cand = candidates(type, filter, anyComp);
    if (!cand.length) return null;
    const [x, y] = pickFn ? pickFn(cand) : cand[Math.floor(rnd() * cand.length)];
    return world.addBuilding(new Building(type, x, y, owner));
  };
  const dist = (b, x, y) => Math.hypot(x - b.cx / TILE, y - b.cy / TILE);
  const near = (b, lo, hi) => (x, y) => { const d = dist(b, x, y); return d >= lo && d <= hi; };
  const closestTo = (px, py, size) => cand => {
    cand.sort((a, b) => Math.hypot(a[0] + size / 2 - px, a[1] + size / 2 - py) - Math.hypot(b[0] + size / 2 - px, b[1] + size / 2 - py));
    return cand[Math.floor(rnd() * Math.min(3, cand.length))];
  };

  const halls = [], mines = [];
  players.forEach((pl, k) => {
    if (!pl) return;
    const base = gen.bases[k] || gen.bases[0];
    const h = place('townhall', (x, y) => Math.hypot(x - base.x, y - base.y) < W * 0.2, pl, closestTo(base.x, base.y, 4));
    if (h) halls.push(h);
  });
  if (!halls.length) return null;

  // walking distance (in tiles) from each town hall, through grass and dirt only
  const walkDist = h => {
    const d = new Float32Array(W * H).fill(Infinity), q = [];
    for (let y = h.ty - 1; y <= h.ty + h.h; y++) for (let x = h.tx - 1; x <= h.tx + h.w; x++) {
      const i = y * W + x; if (x >= 0 && y >= 0 && x < W && y < H && world.walk[i] && h.adjacent(x, y)) { d[i] = 0; q.push(i); }
    }
    for (let qi = 0; qi < q.length; qi++) {
      const i = q[qi], x = i % W, y = (i / W) | 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
        const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H) continue;
        const j = ny * W + nx; if (!world.walk[j] || d[j] <= d[i] + 1) continue;
        if (dx && dy && (!world.walk[y * W + nx] || !world.walk[ny * W + x])) continue;
        d[j] = d[i] + 1; q.push(j);
      }
    }
    return d;
  };
  // walking distance to a mine footprint (its closest free neighbour)
  const mineDist = (d, x, y) => {
    let best = Infinity;
    for (let yy = y - 1; yy <= y + 3; yy++) for (let xx = x - 1; xx <= x + 3; xx++)
      if (xx >= 0 && yy >= 0 && xx < W && yy < H) best = Math.min(best, d[yy * W + xx]);
    return best;
  };
  // room for a future town hall next to a mine (for the expansion)
  const hallRoom = (mx, my) => {
    for (let y = my - 9; y <= my + 9; y++) for (let x = mx - 9; x <= mx + 9; x++) {
      if (!okFoot(x, y, 4)) continue;
      const g = Math.max(Math.max(mx - (x + 4), x - (mx + 3)), Math.max(my - (y + 4), y - (my + 3)));
      if (g >= HALL_MINE_GAP && g <= 6) return true;
    }
    return false;
  };
  const dists = halls.map(walkDist);
  const center = [W / 2, H / 2];
  // every side gets the same deal: a sheltered home mine and a second mine close by, on its own side
  halls.forEach((h, k) => {
    const hx = h.cx / TILE, hy = h.cy / TILE;
    // the enemy side: the other halls (or the map centre)
    const foes = halls.filter(o => o !== h);
    const fx = foes.length ? foes.reduce((s, o) => s + o.cx / TILE, 0) / foes.length : center[0];
    const fy = foes.length ? foes.reduce((s, o) => s + o.cy / TILE, 0) / foes.length : center[1];
    const ex = fx - hx, ey = fy - hy, el = Math.hypot(ex, ey) || 1;
    const front = (x, y) => ((x - hx) * ex + (y - hy) * ey) / el / (Math.hypot(x - hx, y - hy) || 1); // 1 = towards the enemy
    const mine = (lo, hi, maxFront) => place('mine', (x, y) => near(h, lo, hi)(x, y) && front(x, y) <= maxFront);
    // 1. home mine: right next to the hall, behind it or on a side (never in front)
    const m1 = mine(6.5, 8, 0.2) || mine(6.5, 9, 0.5) || place('mine', near(h, 6, 12));
    if (m1) mines.push(m1);
    // 2. second mine: 12-22 tiles of walking, clearly closer to us than to any enemy, with room for a hall
    const own = dists[k], others = dists.filter((_, j) => j !== k);
    const ok2 = (x, y, maxFront) => {
      const cx = Math.floor(x - 1.5), cy = Math.floor(y - 1.5);
      const dOwn = mineDist(own, cx, cy);
      if (!(dOwn >= 12 && dOwn <= 22)) return false;
      if (others.some(o => mineDist(o, cx, cy) < dOwn * 1.6 + 6)) return false;
      if (m1 && Math.hypot(x - m1.cx / TILE, y - m1.cy / TILE) < 9) return false;
      return front(x, y) <= maxFront && hallRoom(cx, cy);
    };
    const m2 = place('mine', (x, y) => ok2(x, y, 0.55)) || place('mine', (x, y) => ok2(x, y, 0.85));
    if (m2) { m2.second = true; mines.push(m2); }
    h.homeMines = [m1, m2].filter(Boolean);
  });
  halls.fair = halls.every(h => h.homeMines.length === 2); // both sides have their two mines
  // every side starts the same way: a town hall only (the peasant is added by the game)

  // mines in the forest clearings (closed in by trees)
  for (const c of gen.clearings || []) {
    if (mines.length >= nMines) break;
    const m = place('mine', (x, y) => Math.abs(x - (c.x + 0.5)) <= 1 && Math.abs(y - (c.y + 0.5)) <= 1, null, closestTo(c.x + 0.5, c.y + 0.5, 3), true);
    if (m) { m.inForest = true; mines.push(m); }
  }
  // the other mines: spread out (minimum distance between mines, away from the bases)
  let minSep = Math.max(12, W * 0.3);
  while (mines.length < nMines && minSep >= 8) {
    const m = place('mine', (x, y) => halls.every(h => dist(h, x, y) >= 14) && mines.every(mm => dist(mm, x, y) >= minSep));
    if (m) mines.push(m); else minSep *= 0.85;
  }
  // reserves: multiples of 2 500 like the original maps
  const R = RULES.mineReserve;
  for (const m of mines) { m.gold = R.step * (8 + Math.floor(rnd() * 9)); m.maxGold = m.gold; } // 20 000 - 40 000
  world.computeComponents();
  return halls;
}
