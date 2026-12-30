#!/usr/bin/env node
/*
* Finds the "champion" IV spread of a Pokemon by simulated results instead of stat product.
*
*   node src/scripts/iv-champion.js --update             download current engine and data from pvpoke.com
*   node src/scripts/iv-champion.js --check              compare the simulator with PvPoke's published ratings
*   node src/scripts/iv-champion.js altaria [out.json]   find the champion for one Pokemon (Great League)
*
* Selection: every legal spread is simulated in PvPoke's 5 ranking roles against the Great League
* meta group, then the best ones again versus opponents with varied IVs. The winner is finally
* compared with the #1 stat product spread versus opponent IVs it was not selected on.
*/
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const CACHE = path.join(__dirname, '.iv-cache');
const CP = 1500;
const ENGINE = ['GameMaster.js', 'battle/DamageCalculator.js', 'battle/timeline/TimelineEvent.js', 'battle/timeline/TimelineAction.js',
	'battle/actions/ActionLogic.js', 'battle/Battle.js', 'pokemon/Pokemon.js'];
const DATA = ['gamemaster.min.json', 'groups/great.json', 'rankings/all/overall/rankings-1500.json',
	'rankings/all/leads/rankings-1500.json', 'rankings/all/closers/rankings-1500.json'];

const FINALISTS = 250;
const SELECT_VARIANTS = 10; // Opponent IV spreads used to choose the champion
const TEST_VARIANTS = 30; // Different opponent IV spreads used to verify it
const OPPONENT_POOL = 500; // Opponent spreads are drawn from their top N by stat product
const TIE = 0.25; // Win % points considered a tie, resolved by PvPoke score

async function update(){
	for(const file of ENGINE.map(f => 'js/' + f).concat(DATA.map(f => 'data/' + f))){
		const response = await fetch('https://pvpoke.com/' + file);
		if(! response.ok) throw new Error(file + ' HTTP ' + response.status);
		const target = path.join(CACHE, file);
		fs.mkdirSync(path.dirname(target), { recursive: true });
		fs.writeFileSync(target, await response.text());
	}
	console.log('Updated', CACHE);
}

const readData = file => JSON.parse(fs.readFileSync(path.join(CACHE, 'data', file), 'utf8'));

// Run PvPoke's own scripts, with just enough of the browser globals they expect
function loadEngine(){
	const data = readData('gamemaster.min.json');
	data.formats = [];
	let loaded;
	Object.assign(global, {
		host: '', webRoot: '', siteVersion: '', settings: { gamemaster: 'gamemaster' },
		$: { ajax: request => { loaded = request.success; }, each: (list, fn) => list.forEach((x, i) => fn(i, x)) }
	});
	for(const file of ENGINE){
		const full = path.join(CACHE, 'js', file);
		vm.runInThisContext(fs.readFileSync(full, 'utf8'), { filename: full });
	}
	const log = console.log;
	console.log = () => {};
	vm.runInThisContext('GameMaster').getInstance();
	loaded(data);
	console.log = log;
	return data;
}

let battle;

function create(id, index, moveset){
	const p = new Pokemon(id, index, battle);
	p.initialize(CP);
	p.selectMove('fast', moveset[0]);
	p.selectMove('charged', moveset[1], 0);
	p.selectMove('charged', moveset[2] || 'none', 1);
	return p;
}

function setSpread(p, spread){
	p.ivs.atk = spread.ivs.atk;
	p.ivs.def = spread.ivs.def;
	p.ivs.hp = spread.ivs.hp;
	p.isCustom = true;
	p.setLevel(spread.level, true);
}

function startEnergy(p, turns){
	if(turns == 0) return 0;
	return Math.min(p.fastMove.energyGain * Math.max(Math.floor(turns * 500 / p.fastMove.cooldown), 1), 100);
}

// Same steps and rating formulas as PvPoke's Ranker.js
function fight(a, b, scenario){
	battle.setNewPokemon(a, 0, false);
	battle.setNewPokemon(b, 1, false);
	a.reset();
	b.reset();
	a.setShields(scenario.shields[0]);
	b.setShields(scenario.shields[1]);
	a.startEnergy = startEnergy(a, scenario.energy[0]);
	b.startEnergy = startEnergy(b, scenario.energy[1]);
	battle.simulate();

	const rating = Math.floor((a.hp / a.stats.hp + (b.stats.hp - b.hp) / b.stats.hp) * 500);
	const opRating = Math.floor((b.hp / b.stats.hp + (a.stats.hp - a.hp) / a.stats.hp) * 500);
	const win = rating > opRating && rating != 500;
	const adjusted = rating + (win ? 100 * (b.startingShields - b.shields) + 100 * a.shields : 0);
	return { rating, adjusted, win: win ? 1 : (rating == opRating ? 0.5 : 0) };
}

// Ranker.js score curves
function curve(rating){
	if(rating > 700) return 700 + Math.sqrt(rating - 700);
	if(rating < 300) return Math.pow(300, (300 + rating) / 600);
	return rating;
}

// opponents: [{pokemon, weight, spreads}]. Returns weighted win % and PvPoke style overall score
function evaluate(me, spread, opponents, scenarios, variants){
	setSpread(me, spread);
	const total = scenarios.map(() => ({ wins: 0, winWeight: 0, score: 0, weight: 0 }));
	for(const opponent of opponents){
		for(const v of variants){
			setSpread(opponent.pokemon, opponent.spreads[v]);
			scenarios.forEach((scenario, i) => {
				const result = fight(me, opponent.pokemon, scenario);
				const adjusted = curve(result.adjusted);
				let weight = opponent.weight;
				total[i].wins += result.win * weight;
				total[i].winWeight += weight;
				if(scenario.slug == 'switches' && adjusted < 500) weight *= 1 + Math.pow(500 - adjusted, 2) / 20000;
				total[i].score += adjusted * weight;
				total[i].weight += weight;
			});
		}
	}
	const s = total.map(t => t.score / t.weight);
	const role = slug => s[scenarios.findIndex(x => x.slug == slug)];
	const sorted = [role('leads'), role('closers'), Math.max(role('switches'), role('chargers')), role('attackers')].sort((a, b) => b - a);
	const exponents = [12, 6, 4, 2];
	return {
		win: 100 * total.reduce((sum, t) => sum + t.wins / t.winWeight, 0) / total.length,
		score: Math.exp(sorted.reduce((sum, x, i) => sum + exponents[i] * Math.log(x), 0) / 24),
		roles: Object.fromEntries(scenarios.map((x, i) => [x.slug, +(100 * total[i].wins / total[i].winWeight).toFixed(1)]))
	};
}

// Fixed seed so results are reproducible
function random(seed){
	return () => {
		seed = (seed + 0x6D2B79F5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

const range = (from, count) => Array.from({ length: count }, (_, i) => from + i);

function setup(){
	const data = loadEngine();
	battle = new Battle();
	battle.setCP(CP);
	battle.setCup('all');
	return { data, scenarios: data.rankingScenarios, rankings: readData('rankings/all/overall/rankings-1500.json') };
}

function champion(id){
	const { data, scenarios, rankings } = setup();
	const ranking = rankings.find(r => r.speciesId == id);
	if(! ranking) throw new Error('Not in the Great League rankings: ' + id);
	const group = readData('groups/great.json');
	const own = group.find(g => g.speciesId == id);
	const moveset = own ? [own.fastMove, ...own.chargedMoves] : ranking.moveset;
	const best = Math.max(...rankings.map(r => r.score));
	const next = random(1500);

	const opponents = group.filter(g => g.speciesId != id).map(g => {
		const pokemon = create(g.speciesId, 1, [g.fastMove, ...g.chargedMoves]);
		const standard = { ivs: { ...pokemon.ivs }, level: pokemon.level };
		const pool = pokemon.generateIVCombinations('overall', 1, OPPONENT_POOL);
		const spreads = [standard].concat(range(0, SELECT_VARIANTS + TEST_VARIANTS).map(() => pool[Math.floor(next() * pool.length)]));
		const score = (rankings.find(r => r.speciesId == g.speciesId) || { score: 70 }).score;
		return { pokemon, spreads, weight: Math.pow(score / best - 0.1, 1.65) };
	});

	const me = create(id, 0, moveset);
	const spreads = me.generateIVCombinations('overall', 1, 4096).map((c, i) => ({ ivs: { ...c.ivs }, level: c.level, rank: i + 1 }));
	const run = (list, variants) => list.map(s => ({ s, ...evaluate(me, s, opponents, scenarios, variants) }));
	const order = (a, b) => b.win - a.win || b.score - a.score;

	const first = run(spreads, [0]).sort(order).slice(0, FINALISTS).map(r => r.s);
	if(! first.includes(spreads[0])) first.push(spreads[0]);
	const second = run(first, range(1, SELECT_VARIANTS)).sort(order);
	const pick = second.filter(r => second[0].win - r.win <= TIE).sort((a, b) => b.score - a.score)[0].s;

	const testVariants = range(1 + SELECT_VARIANTS, TEST_VARIANTS);
	const describe = r => {
		setSpread(me, r.s);
		return { ivs: [r.s.ivs.atk, r.s.ivs.def, r.s.ivs.hp].join('/'), level: r.s.level, cp: me.cp, statProductRank: r.s.rank,
			atk: +me.stats.atk.toFixed(1), def: +me.stats.def.toFixed(1), hp: me.stats.hp,
			win: +r.win.toFixed(2), score: +r.score.toFixed(1), roles: r.roles };
	};
	// Win % difference for each set of opponent IVs shows how consistent the advantage is
	const mine = testVariants.map(v => evaluate(me, pick, opponents, scenarios, [v]).win);
	const base = testVariants.map(v => evaluate(me, spreads[0], opponents, scenarios, [v]).win);
	const gains = mine.map((w, i) => w - base[i]);
	const mean = gains.reduce((a, b) => a + b, 0) / gains.length;
	const error = Math.sqrt(gains.reduce((a, b) => a + (b - mean) ** 2, 0) / (gains.length - 1) / gains.length);
	const [champ, top] = run([pick, spreads[0]], testVariants).map(describe);
	const confirmed = mean > 2 * error && mean >= TIE;

	return { speciesId: id, moveset, data: data.timestamp, spreads: spreads.length, champion: confirmed ? champ : top,
		candidate: champ, statProduct1: top, gain: +mean.toFixed(2), error: +error.toFixed(2), confirmed };
}

function check(){
	const { rankings, scenarios } = setup();
	const sets = new Map(rankings.map(r => [r.speciesId, r.moveset]));
	for(const slug of ['leads', 'closers']){
		const scenario = scenarios.find(s => s.slug == slug);
		let total = 0, exact = 0, winner = 0;
		const bad = {};
		for(const r of readData('rankings/all/' + slug + '/rankings-1500.json').slice(0, 150)){
			for(const m of r.matchups.concat(r.counters)){
				if(! sets.has(m.opponent)) continue;
				const result = fight(create(r.speciesId, 0, r.moveset), create(m.opponent, 1, sets.get(m.opponent)), scenario).rating;
				total++;
				if(Math.abs(result - m.rating) <= 1) exact++; else bad[r.speciesId] = (bad[r.speciesId] || 0) + 1;
				if((result > 500) == (m.rating > 500)) winner++;
			}
		}
		console.log(slug + ':', total, 'published matchups, same rating', exact + ', same winner', winner);
		console.log('  most differences:', JSON.stringify(Object.entries(bad).sort((a, b) => b[1] - a[1]).slice(0, 8)));
	}
}

const [command, output] = process.argv.slice(2);
if(command == '--update') update().catch(e => { console.error(e.message); process.exit(1); });
else if(command == '--check') check();
else if(command){
	const result = champion(command);
	if(output) fs.writeFileSync(output, JSON.stringify(result, null, '\t') + '\n');
	else console.log(JSON.stringify(result, null, 2));
} else{
	console.error('Usage: iv-champion.js --update | --check | <speciesId> [out.json]');
	process.exit(1);
}
