// Game rules: values of the original Warcraft II: Tides of Darkness (Human side, base game).
//
// TIME_FACTOR scales every *duration* at once — training, construction, time spent in the
// mine / at the town hall, wood cutting — so the original ratios are kept while games run
// faster (handy on phones). Movement and combat speeds are NOT affected.
const TIME_FACTOR = 1 / 3; // 3x faster than the original

const WC2_CYCLES_PER_SECOND = 30;            // Wargus game cycles
const SPEED_TO_PX = 6.4;                     // speed 10 = 64 px/s = 2 tiles per second

const RULES = {
  units: {
    //          PV  armure vision vitesse chargé portée base perf  or  bois nour. temps(s) produit par
    peon:    { hp: 30, armor: 0, sight: 4, speed: 10, speedLoaded: 7, range: 1, damage: 3, piercing: 2, gold: 400, wood: 0, food: 1, time: 45, from: 'townhall' },
    footman: { hp: 60, armor: 2, sight: 4, speed: 10, range: 1, damage: 6, piercing: 3, gold: 600, wood: 0, food: 1, time: 60, from: 'barracks' },
    // knight: trained at the barracks for now; has mana (0-255, starts at 85, +1 per second) for Healing
    knight:  { hp: 90, armor: 4, sight: 4, speed: 13, range: 1, damage: 8, piercing: 4, gold: 800, wood: 100, food: 1, time: 90, from: 'stables', requires: 'blacksmith',
               mana: { max: 255, start: 85, regen: 1 } },
    archer:  { hp: 40, armor: 0, sight: 5, speed: 10, range: 4, damage: 3, piercing: 6, gold: 500, wood: 50, food: 1, time: 70, from: 'barracks', requires: 'lumbermill' },
    // ballista (Warcraft II values): slow siege engine, long range bolts that also hit the tiles next to the target (1/4 damage)
    ballista: { hp: 110, armor: 0, sight: 9, speed: 5, range: 8, damage: 80, piercing: 0, gold: 900, wood: 300, food: 1, time: 250, from: 'barracks', requires: ['blacksmith', 'lumbermill'] },
  },
  buildings: {
    townhall:   { hp: 1200, armor: 20, sight: 4, gold: 1200, wood: 800, oil: 0, time: 255, food: 1 },
    // keep: upgraded from the town hall (needs a barracks); +10 gold per trip, unlocks the stables
    keep:       { hp: 1400, armor: 20, sight: 6, gold: 2000, wood: 1000, oil: 200, time: 200, requires: 'barracks', goldBonus: 10 },
    castle:     { hp: 1600, armor: 20, sight: 9, gold: 2500, wood: 1200, oil: 500, time: 200 },
    farm:       { hp: 400, armor: 20, sight: 3, gold: 500, wood: 250, oil: 0, time: 100, food: 4 },
    barracks:   { hp: 800, armor: 20, sight: 3, gold: 700, wood: 450, oil: 0, time: 200 },
    lumbermill: { hp: 600, armor: 20, sight: 3, gold: 600, wood: 450, oil: 0, time: 150 },
    // blacksmith: sword and shield upgrades; needed for knights (no stables yet) and cannon towers
    // stables: trains knights; needs a keep
    stables: { hp: 500, armor: 20, sight: 3, gold: 1000, wood: 300, oil: 0, time: 150, requires: 'keep' },
    blacksmith: { hp: 775, armor: 20, sight: 3, gold: 800, wood: 450, oil: 0, time: 200 },
    // stables: trains knights; needs a keep
    stables: { hp: 500, armor: 20, sight: 3, gold: 1000, wood: 300, oil: 0, time: 150, requires: 'keep' },
    blacksmith: { hp: 775, armor: 20, sight: 3, gold: 800, wood: 450, oil: 100, time: 200 },
    stables:    { hp: 500, armor: 20, sight: 3, gold: 1000, wood: 300, oil: 0, time: 150 },
    church:     { hp: 700, armor: 20, sight: 3, gold: 900, wood: 500, oil: 0, time: 175 },
    goldmine:   { hp: 25500, armor: 20, sight: 3 },
    // towers: built as a Scout Tower, then upgraded (upgrade cost / time listed on the upgraded tower)
    scouttower:  { hp: 100, armor: 20, sight: 9, gold: 550, wood: 200, oil: 0, time: 60 },
    guardtower:  { hp: 130, armor: 20, sight: 9, gold: 500, wood: 150, oil: 0, time: 140, range: 6, damage: 4, piercing: 12, cooldown: 1.5, requires: 'lumbermill' },
    cannontower: { hp: 160, armor: 20, sight: 9, gold: 1000, wood: 300, oil: 0, time: 190, range: 7, minRange: 1, damage: 50, piercing: 0, cooldown: 3, splash: 1, requires: 'blacksmith' },
  },
  harvest: {
    goldPerTrip: 100,            // +10 with a Keep, +20 with a Castle
    woodPerTrip: 100,            // +25 with a Lumber Mill
    lumberMillBonus: 25,
    mineWaitCycles: 150,         // time inside the mine
    depositWaitCycles: 150,      // time inside the town hall
    chopCycles: 24,              // one axe blow...
    woodPerChop: 2,              // ...gives 2 wood
  },
  mineReserve: { min: 2500, max: 637500, step: 2500 },
  // research (cost, time in original seconds, where). Healing: 6 mana per hit point, range 6
  research: {
    healing: { name: 'Healing', gold: 1000, wood: 0, time: 200, at: 'barracks', manaPerHp: 6, minMana: 100, range: 6, healTime: 0.25 },
    // Holy Vision (knights): 70 mana, reveals any spot of the map for a few seconds
    holyvision: { name: 'Holy Vision', gold: 750, wood: 0, time: 150, at: 'barracks', mana: 70, radius: 6, duration: 10 },
    // blacksmith (human prices: more gold, no lumber for the swords)
    swords1:  { name: 'Upgrade Swords', gold: 800, wood: 0, time: 200, at: 'blacksmith', units: ['footman', 'knight'], damage: 2 },
    swords2:  { name: 'Upgrade Swords 2', gold: 2400, wood: 0, time: 250, at: 'blacksmith', after: 'swords1', units: ['footman', 'knight'], damage: 2 },
    shields1: { name: 'Upgrade Shields', gold: 300, wood: 300, time: 200, at: 'blacksmith', units: ['footman', 'knight'], armor: 2 },
    shields2: { name: 'Upgrade Shields 2', gold: 900, wood: 500, time: 250, at: 'blacksmith', after: 'shields1', units: ['footman', 'knight'], armor: 2 },
    // lumber mill
    arrows1:  { name: 'Upgrade Arrows', gold: 300, wood: 300, time: 200, at: 'lumbermill', units: ['archer'], piercing: 1 },
    arrows2:  { name: 'Upgrade Arrows 2', gold: 900, wood: 500, time: 250, at: 'lumbermill', after: 'arrows1', units: ['archer'], piercing: 1 },
    // ballista bolts (blacksmith): +15 piercing damage each
    ballista1: { name: 'Upgrade Ballista', gold: 1500, wood: 0, time: 250, at: 'blacksmith', units: ['ballista'], piercing: 15 },
    ballista2: { name: 'Upgrade Ballista 2', gold: 4000, wood: 0, time: 250, at: 'blacksmith', after: 'ballista1', units: ['ballista'], piercing: 15 },
  },
  // repairing a whole building costs this share of its price (and takes its build time)
  repair: { costShare: 0.3 },
  combat: { buildingArmor: 20, minDamageShare: 0.5 }, // damage = (base - armor) + piercing, then 50-100 %
};

// durations used by the game (seconds, already scaled)
const scaleTime = s => s * TIME_FACTOR;
const cyclesToSeconds = c => c / WC2_CYCLES_PER_SECOND;
const MINE_TIME = scaleTime(cyclesToSeconds(RULES.harvest.mineWaitCycles));      // 5 s  -> 2.5 s
const HALL_TIME = scaleTime(cyclesToSeconds(RULES.harvest.depositWaitCycles));   // 5 s  -> 2.5 s
const CHOP_TIME = scaleTime(cyclesToSeconds(RULES.harvest.chopCycles) * RULES.harvest.woodPerTrip / RULES.harvest.woodPerChop); // 40 s -> 20 s
const GOLD_PER_TRIP = RULES.harvest.goldPerTrip, WOOD_PER_TRIP = RULES.harvest.woodPerTrip;
