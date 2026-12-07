// Usage: node shared/validate.mjs <page.html> [...]
// Loads a page's inline config with stubbed SD components and checks it is complete and consistent.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const KINDS = ["ok", "bad", "retry", "fix", "info"], TYPES = ["client", "service", "queue", "cache", "db", "workers", "special"];
const CHAPTERS = ["problem", "req", "est", "db", "flow", "conc", "deep", "recap"];
let failed = false;

for (const file of process.argv.slice(2)) {
  const html = readFileSync(file, "utf8"), errs = [], warns = [];
  const err = m => errs.push(m), warn = m => warns.push(m);
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
  for (const c of CHAPTERS) if (!new RegExp(`class="chapter[^"]*" id="${c}" data-title="`).test(html)) err(`missing chapter <section class="chapter" id="${c}" data-title="...">`);
  if (!html.includes('href="shared/sd.css"') || !html.includes('src="shared/journey.js"')) err("must link shared/sd.css and shared/journey.js");
  if (!/-notes\.html/.test(html)) warn("no link to the -notes.html page");

  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => m[1]);
  if (!scripts.length) { err("no inline <script>"); }
  const got = { journey: [], race: [], estimate: [], schema: [], ladder: [], page: 0 };
  const el = id => { if (!ids.has(id)) err(`getElementById("${id}") but no element has that id`); return { id }; };
  const SD = { page: () => got.page++, journey: (e, c) => got.journey.push(c), race: (e, c) => got.race.push(c), estimate: (e, c) => got.estimate.push(c), schema: (e, c) => got.schema.push(c), ladder: (e, c) => got.ladder.push(c) };
  try { vm.runInNewContext(scripts.join("\n"), { SD, document: { getElementById: el, querySelector: () => null }, console, Math }); }
  catch (e) { err("script threw: " + e.message); }

  if (!got.page) err("SD.page() not called");
  if (got.journey.length !== 1) err(`expected 1 SD.journey, got ${got.journey.length}`);
  const J = got.journey[0];
  if (J) {
    const hop = new Set(J.hops.map(h => h.id));
    if (!J.key) err("journey.key missing");
    if (J.hops.length < 7) err(`only ${J.hops.length} hops (want ≥ 7)`);
    J.hops.forEach(h => {
      if (!h.id || !h.icon || !h.name) err(`hop missing id/icon/name: ${JSON.stringify(h).slice(0, 80)}`);
      if (!TYPES.includes(h.type)) err(`hop ${h.id}: bad type "${h.type}"`);
      for (const k of ["what", "why", "fails", "analogy"]) if (!h.about?.[k]) err(`hop ${h.id}: about.${k} missing`);
    });
    const checkSteps = (steps, where) => steps.forEach((s, j) => {
      if (!hop.has(s.hop)) err(`${where}[${j}]: unknown hop "${s.hop}"`);
      if (s.kind && !KINDS.includes(s.kind)) err(`${where}[${j}]: bad kind "${s.kind}"`);
      if (!s.text) err(`${where}[${j}]: no text`);
      for (const k of Object.keys(s.set || {})) {
        if (k.startsWith("down:")) { if (!hop.has(k.slice(5))) err(`${where}[${j}]: down: unknown hop ${k}`); }
        else if (!(k in J.initial)) err(`${where}[${j}]: set key "${k}" not in initial`);
      }
    });
    Object.keys(J.initial).forEach(k => { if (!k.includes(" › ")) err(`initial key "${k}" must be "Store › field"`); });
    if (J.happy.length < 10) err(`happy path has ${J.happy.length} steps (want ≥ 10)`);
    if (J.happy.some(s => s.kind && s.kind !== "ok")) warn("happy path has non-ok kinds");
    checkSteps(J.happy, "happy");
    if (J.failures.length < 8) err(`only ${J.failures.length} failures (want ≥ 8)`);
    const fids = new Set();
    J.failures.forEach(f => {
      if (fids.has(f.id)) err(`duplicate failure id ${f.id}`); fids.add(f.id);
      if (!hop.has(f.hop)) err(`failure ${f.id}: unknown hop ${f.hop}`);
      if (!(f.at >= 0 && f.at <= J.happy.length)) err(`failure ${f.id}: at=${f.at} out of range 0..${J.happy.length}`);
      if (f.resume != null && !(f.resume >= 0 && f.resume <= J.happy.length)) err(`failure ${f.id}: resume out of range`);
      if (!f.steps?.length) err(`failure ${f.id}: no steps`);
      else {
        if (f.steps[0].kind !== "bad") err(`failure ${f.id}: first step must be kind "bad"`);
        if (!f.steps.some(s => s.kind === "fix")) err(`failure ${f.id}: no "fix" step, so recovery is never shown`);
        checkSteps(f.steps, `failure ${f.id}`);
      }
    });
    const broken = new Set(J.failures.map(f => f.hop));
    const nofail = J.hops.filter(h => !broken.has(h.id)).map(h => h.id);
    if (nofail.length > 2) warn(`hops with no failure scenario: ${nofail.join(", ")}`);
  }
  if (!got.race.length) err("no SD.race (concurrency)");
  got.race.forEach((r, k) => {
    if (!r.setup || !r.lanes?.a || !r.lanes?.b || !r.row || !r.initial) err(`race ${k}: needs setup, lanes.a/b, row, initial`);
    const tags = r.strategies.map(s => s.tag);
    if (!tags.includes("bad") || !tags.includes("great")) err(`race ${k}: needs at least one "bad" and one "great" strategy`);
    r.strategies.forEach(s => {
      if (!["bad", "good", "great"].includes(s.tag)) err(`race ${k} ${s.name}: bad tag`);
      if (!s.verdict) err(`race ${k} ${s.name}: no verdict`);
      s.steps.forEach((x, j) => {
        if (!["a", "b"].includes(x.lane)) err(`race ${k} ${s.name}[${j}]: lane must be a|b`);
        for (const key of Object.keys(x.set || {})) if (!(key in r.initial)) err(`race ${k} ${s.name}[${j}]: set "${key}" not in initial`);
      });
    });
  });
  if (got.estimate.length !== 1) err("expected 1 SD.estimate");
  got.estimate.forEach(e => {
    const v = Object.fromEntries(e.inputs.map(i => [i.id, i.value]));
    e.inputs.forEach(i => { if (!(i.value >= i.min && i.value <= i.max)) err(`estimate input ${i.id}: value outside min..max`); });
    try { const out = e.compute(v); if (!out.length || out.some(m => m.v == null || !m.l)) err("estimate.compute must return [{v,l,...}]"); if (!out.some(m => m.hot !== undefined)) warn("no metric uses hot: flag, so the bottleneck is never highlighted"); }
    catch (x) { err("estimate.compute threw: " + x.message); }
  });
  if (got.schema.length !== 1) err("expected 1 SD.schema");
  got.schema.forEach(s => {
    if (s.options.length < 3) err("schema: want ≥ 3 DB options");
    s.options.forEach(o => { if (!["yes", "no", "side"].includes(o.verdict) || !o.why || !o.tag) err(`schema option ${o.name}: needs verdict yes|no|side, tag, why`); });
    if (s.tables.length < 2) err("schema: want ≥ 2 tables");
    s.tables.forEach(t => { if (!t.name || !t.purpose || !t.cols?.length) err(`table ${t.name}: needs name, purpose, cols`); });
  });
  if (got.ladder.length !== 1) err("expected 1 SD.ladder");
  got.ladder.forEach(l => { if (l.length < 3) err("ladder: want ≥ 3 topics"); l.forEach(t => { if (!t.bad || !t.good || !t.great) err(`ladder ${t.name}: needs bad/good/great`); }); });

  const s = J ? `${J.hops.length} hops · ${J.happy.length} happy · ${J.failures.length} failures · ${got.race.length} races` : "";
  if (errs.length) { failed = true; console.log(`✗ ${file}  ${s}\n  - ` + errs.join("\n  - ")); }
  else console.log(`✓ ${file}  ${s}`);
  if (warns.length) console.log("  warn: " + warns.join("\n  warn: "));
}
process.exit(failed ? 1 : 0);
