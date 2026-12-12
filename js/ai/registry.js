// The list of computer players (js/ai/registry.js): the only place the game creates an AI.
//
// spec: { kind: 'ai', level }            scripted levels (easy, medium, hard, hardcore)
//       { kind: 'strategy', strategy }   a strategy from the AI lab (genes on top of Hardcore)
//       { kind: 'commander', personality } the decision-making Commander AI
//       { kind: 'passive' } | { kind: 'none' }
function makeAI(world, player, spec = {}) {
  if (spec.kind === 'none') return null;
  if (spec.kind === 'passive') return new PassiveAI(world, player, {});
  if (spec.kind === 'strategy') return new StrategyAI(world, player, { strategy: spec.strategy });
  if (spec.kind === 'commander') return new CommanderAI(world, player, { personality: spec.personality, traits: spec.traits });
  if (spec.level === 'hardcore') return new HardcoreAI(world, player, {});
  return new StrategicAI(world, player, { level: spec.level || 'medium' });
}
// type name stored in saved games
function aiTypeOf(ai) {
  return ai instanceof CommanderAI ? 'commander' : ai instanceof StrategyAI ? 'strategy' : ai instanceof HardcoreAI ? 'hardcore' : ai instanceof StrategicAI ? 'ai' : 'passive';
}
// rebuild an AI from a saved game
function loadAI(world, player, saved, unitById, buildingById) {
  if (!saved || !AI_TYPES[saved.type]) return null;
  const st = saved.state || {};
  const ai = saved.type === 'strategy' ? makeAI(world, player, { kind: 'strategy', strategy: st.strategy })
    : saved.type === 'commander' ? makeAI(world, player, { kind: 'commander', personality: st.personality, traits: st.traits })
    : new AI_TYPES[saved.type](world, player, { level: st.level });
  if (saved.state && ai.load) ai.load(saved.state, unitById, buildingById);
  return ai;
}
// 'scripted' kept so that older saved games still load
const AI_TYPES = { ai: StrategicAI, hardcore: HardcoreAI, strategy: StrategyAI, commander: CommanderAI, scripted: StrategicAI, passive: PassiveAI };
