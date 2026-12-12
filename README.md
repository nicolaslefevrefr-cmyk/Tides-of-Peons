# Tides of Peons — prototype

Mobile-first prototype inspired by Warcraft II: random grass/forest/dirt worlds (Wave Function Collapse on the original tiles), fog of war, gold & lumber economy, construction, footmen, archers, knights with Healing, towers (scout, guard, cannon), an AI opponent, groups and rally points.

GitHub Pages: push this folder to the root of a repository, then Settings → Pages → branch `main`, folder `/ (root)`. It is served over HTTPS and becomes installable (PWA).


Computer opponent (Easy / Medium / Hard / Hardcore): plays under the fog of war, scouts, follows a build order, attacks in regrouped waves, focuses fire and retreats when outnumbered (js/ai/scripted.js).

AI code is apart from the game core, in js/ai/: base.js (fog-limited view, orders, knowledge), scripted.js (Easy to Hardcore,
AI-lab strategies), commander.js (Commander AI: utility scores choose a goal, GOAP plans it, behaviour trees execute it,
influence maps and opponent intelligence under the fog of war, personalities), registry.js (makeAI) and panel.js
(AI monitor: the "AI" button during a game shows goals, scores, plan, behaviour tree, tactics, influence map, hypotheses, decisions).


AI lab (optimizer.html, project version only): evolves computer strategies with a genetic algorithm.
Each strategy (30 "genes": economy, build order, army mix, attacks, defence, raids) plays full games
without screen in Web Workers (js/sim-worker.js, same engine as the game: js/world.js). The dashboard
shows fitness per generation, win rate per opponent, the population, its genes, a hall of fame and the
last games. "Use in the game" makes a strategy available in New game > Custom (same browser), and
"Export JSON" gives a file that the game can import (Custom > Import JSON).
