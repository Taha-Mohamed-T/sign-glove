// Node tests for the recogniser block of SignGlove_Dashboard.html
// Usage: node recognizer.test.js [path-to-SignGlove_Dashboard.html]   (default: same folder)
// Extracts the code between "RECOGNIZER START/END" and runs it on synthetic data.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const htmlPath = process.argv[2] || path.join(__dirname, 'SignGlove_Dashboard.html');
const html = fs.readFileSync(htmlPath, 'utf8');
const a = html.indexOf('// ===== RECOGNIZER START =====');
const b = html.indexOf('// ===== RECOGNIZER END =====');
if (a < 0 || b < 0) throw new Error('recogniser markers not found');
const sandbox = { module: { exports: {} }, console, Float64Array, Math, Date, Set, Map, Array, Number, String, Object, JSON, Infinity, NaN };
vm.createContext(sandbox);
vm.runInContext(html.slice(a, b), sandbox, { filename: 'recognizer-block.js' });
const R = sandbox.module.exports;

let failures = 0;
const results = {};
function check(name, cond, detail) {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
  if (!cond) failures++;
}

// ---------- helpers ----------
// Runs a list of labelled items through a fresh engine. Each item: { label|null, segs }.
function runStream(items, { seed = 1, engine, noiseG, bias, noiseA } = {}) {
  const syn = new R.Synth(seed);
  if (noiseG != null) syn.noiseG = noiseG;
  if (noiseA != null) syn.noiseA = noiseA;
  if (bias) syn.bias = bias;
  const eng = engine || makeEngine();
  const spans = [];
  let t = 0;
  for (const it of items) {
    const ms = it.segs.reduce((s, g) => s + g.ms, 0);
    spans.push({ label: it.label, start: t, end: t + ms });
    syn.enqueue(it.segs);
    t += ms;
  }
  const det = [];
  while (syn.t < t) {
    const s = syn.step();
    // round exactly like the firmware line, then parse it back (exercises the parser too)
    const p = R.parseLine(R.formatCsv(s));
    const r = eng.push(p.s);
    if (r) det.push(r);
  }
  return { spans, det };
}
function score(spans, det, graceMs = 700) {
  const out = { expected: 0, correct: 0, wrong: 0, missed: 0, falsePos: 0, duplicates: 0, latencies: [] };
  const used = new Set();
  for (const sp of spans) {
    if (!sp.label) continue;
    out.expected++;
    const inSpan = det.filter((d, i) => !used.has(i) && d.t >= sp.start && d.t <= sp.end + graceMs);
    det.forEach((d, i) => { if (inSpan.includes(d)) used.add(i); });
    if (!inSpan.length) out.missed++;
    else {
      if (inSpan[0].id === sp.label) { out.correct++; out.latencies.push(inSpan[0].t - sp.end); } else out.wrong++;
      out.duplicates += inSpan.length - 1;
    }
  }
  det.forEach((d, i) => { if (!used.has(i)) out.falsePos++; });
  return out;
}
function makeEngine(vocab) {
  const e = new R.Engine();
  e.setVocab(vocab || [
    { id: 'yes', builtin: true, samples: [] }, { id: 'no', builtin: true, samples: [] }, { id: 'hello', builtin: true, samples: [] },
    { id: 'wait', builtin: true, samples: [] }, { id: 'please', builtin: true, samples: [] },
  ]);
  return e;
}
const rest = (r, ms = 2000) => R.GESTURES.quiet(r, ms);

// ---------- 1. parser ----------
{
  const P = R.parseLine;
  check('parser: valid CSV', P('1234,0.010,-0.020,0.998,1.5,-0.3,0.2').type === 'sample');
  check('parser: CRLF line', P('1234,0.01,-0.02,0.99,1.5,-0.3,0.2\r').type === 'sample');
  check('parser: status line', P('# calibrating').type === 'status' && P('# calibrating').text === 'calibrating');
  check('parser: 6 fields rejected', P('1,2,3,4,5,6').type === 'bad');
  check('parser: empty field rejected', P('1,,3,4,5,6,7').type === 'bad');
  check('parser: text rejected', P('ets Jun  8 2016 00:22:57').type === 'bad');
  check('parser: NaN rejected', P('1,2,3,nan,5,6,7').type === 'bad');
  check('parser: blank line', P('   ').type === 'empty');
}

// ---------- 2. quiet (هدوء) ----------
{
  let fp = 0, secs = 0;
  for (let seed = 1; seed <= 10; seed++) {
    const r = R.mulberry32(seed);
    const { spans, det } = runStream([{ label: null, segs: rest(r, 60000) }], { seed });
    fp += det.length; secs += 60;
  }
  let fp2 = 0;
  for (let seed = 11; seed <= 15; seed++) {
    const r = R.mulberry32(seed);
    const { det } = runStream([{ label: null, segs: rest(r, 60000) }], { seed, noiseG: 3, noiseA: 0.02, bias: [4, -3, 2.5] });
    fp2 += det.length; secs += 60;
  }
  results.quiet = { seconds: 900, falsePositives: fp + fp2 };
  check('quiet: 10 min still hand, normal noise -> no words', fp === 0, `${fp} detections`);
  check('quiet: 5 min with gyro bias up to 4 deg/s and 2.5x noise (uncalibrated) -> no words', fp2 === 0, `${fp2} detections`);
}

// ---------- 3. gestures (هزّ) and holds (ثبات) ----------
{
  const kinds = [['yes', 'yes'], ['no', 'no'], ['hello', 'hello'], ['noTwist', 'no'], ['wait', 'wait'], ['please', 'please']];
  const per = {};
  const total = { expected: 0, correct: 0, wrong: 0, missed: 0, falsePos: 0, duplicates: 0 };
  for (const [g, label] of kinds) {
    const agg = { expected: 0, correct: 0, wrong: 0, missed: 0, falsePos: 0, duplicates: 0 };
    const lat = [];
    for (let seed = 100; seed < 125; seed++) {
      const r = R.mulberry32(seed * 7 + g.length);
      const segs = g === 'wait' || g === 'please' ? R.GESTURES[g](r, 1100 + r() * 900) : R.GESTURES[g](r);
      const items = [{ label: null, segs: rest(r, 1500) }, { label, segs }, { label: null, segs: rest(r, 2500) }];
      const sc = score(...Object.values(runStream(items, { seed, noiseG: 0.8 + r() * 1.5 })));
      for (const k in agg) if (k !== 'latencies') agg[k] += sc[k];
      lat.push(...sc.latencies.map((x) => x + 0));
    }
    agg.latencyMedianMs = Math.round(R.median(lat)); agg.latencyMaxMs = Math.round(Math.max(...lat));
    per[g] = agg;
    for (const k in total) if (k in agg && typeof agg[k] === 'number' && !k.startsWith('latency')) total[k] += agg[k];
    check(`gesture "${g}" -> "${label}" (25 trials, random speed/amplitude/noise)`, agg.correct === agg.expected && agg.falsePos === 0 && agg.duplicates === 0,
      `correct ${agg.correct}/${agg.expected}, wrong ${agg.wrong}, missed ${agg.missed}, extra ${agg.falsePos + agg.duplicates}, latency median ${agg.latencyMedianMs} ms`);
  }
  results.gestures = { per, total };
  // continuous demo-like sequence: all words back to back
  const r = R.mulberry32(9);
  const seq = [];
  for (let i = 0; i < 6; i++) {
    seq.push({ label: null, segs: rest(r, 1800) }, { label: 'yes', segs: R.GESTURES.yes(r) }, { label: null, segs: rest(r, 1800) }, { label: 'no', segs: R.GESTURES.no(r) },
      { label: null, segs: rest(r, 1800) }, { label: 'hello', segs: R.GESTURES.hello(r) }, { label: null, segs: rest(r, 1800) }, { label: 'wait', segs: R.GESTURES.wait(r, 1500) },
      { label: null, segs: rest(r, 1800) }, { label: 'please', segs: R.GESTURES.please(r, 1500) });
  }
  const sc = score(...Object.values(runStream(seq, { seed: 9 })));
  delete sc.latencies;
  results.sequence = sc;
  check('sequence: 30 words back to back with 1.8 s rests', sc.correct === sc.expected && sc.falsePos === 0, JSON.stringify(sc));
}

// ---------- 4. long holds fire once ----------
{
  let ok = true, info = [];
  for (const g of ['wait', 'please']) {
    const r = R.mulberry32(77);
    const { det } = runStream([{ label: null, segs: rest(r, 1500) }, { label: g, segs: R.GESTURES[g](r, 6000) }, { label: null, segs: rest(r, 2000) }], { seed: 77 });
    info.push(`${g}: ${det.map((d) => d.id).join(',') || 'none'}`);
    if (det.length !== 1 || det[0].id !== g) ok = false;
  }
  check('hold: a 6 s hold fires exactly once', ok, info.join(' | '));
}

// ---------- 5. weak and incidental movements (حركات ضعيفة) ----------
{
  let fp = 0, n = 0;
  for (const g of ['yes', 'no', 'hello', 'noTwist', 'circle', 'zigzag']) {
    for (let seed = 200; seed < 220; seed++) {
      const r = R.mulberry32(seed + g.length * 13);
      const { det } = runStream([{ label: null, segs: rest(r, 1000) }, { label: null, segs: R.GESTURES[g](r, 0.3) }, { label: null, segs: rest(r, 2000) }], { seed });
      fp += det.length; n++;
    }
  }
  // raising the hand and putting it down without holding it, a single nod, turning the palm and back quickly
  for (let seed = 300; seed < 330; seed++) {
    const r = R.mulberry32(seed);
    const incidental = [
      ...rest(r, 800),
      { type: 'rest', ms: 450, target: R.POSE.UP, k: 4 }, { type: 'rest', ms: 700, target: R.POSE.FLAT, k: 4 },
      ...rest(r, 800), ...R.GESTURES.push(r, 1), ...rest(r, 800),
      { type: 'rot', ms: 600, axis: 0, deg: 170 }, { type: 'rot', ms: 600, axis: 0, deg: -170 }, ...rest(r, 1500),
    ];
    const { det } = runStream([{ label: null, segs: incidental }], { seed });
    fp += det.length; n++;
  }
  results.weak = { trials: n, falsePositives: fp };
  check(`weak: ${n} weak (30% amplitude) or incidental movements -> no words`, fp === 0, `${fp} detections`);
}

// ---------- 6. random shaking ----------
{
  let fp = 0, n = 0;
  for (let seed = 400; seed < 440; seed++) {
    const r = R.mulberry32(seed);
    const { det } = runStream([{ label: null, segs: rest(r, 1000) }, { label: null, segs: R.GESTURES.tremor(r, 1600, 120 + r() * 80) }, { label: null, segs: rest(r, 2000) }], { seed });
    fp += det.length; n++;
  }
  results.randomShake = { trials: n, falsePositives: fp };
  check(`random multi-axis shaking (${n} trials) is mostly rejected (< 10%)`, fp / n < 0.1, `${fp} detections in ${n} trials`);
}

// ---------- 7. learned words (DTW) ----------
function recordSamples(pattern, count, seedBase) {
  const out = [];
  for (let i = 0; i < count; i++) {
    const syn = new R.Synth(seedBase + i);
    const r = syn.rnd;
    syn.enqueue([...R.GESTURES[pattern](r), ...rest(r, 2000)]);
    const raw = [];
    while (raw.length < 100) raw.push(syn.step());   // 2.0 s window starting with the gesture (as in teach mode)
    out.push(R.makeTemplate(raw, 32));
  }
  return out;
}
{
  const vocab = [
    { id: 'yes', builtin: true, samples: [] }, { id: 'no', builtin: true, samples: [] }, { id: 'hello', builtin: true, samples: [] },
    { id: 'wait', builtin: true, samples: [] }, { id: 'please', builtin: true, samples: [] },
    { id: 'thanks', builtin: false, samples: recordSamples('circle', 6, 1000) },
    { id: 'water', builtin: false, samples: recordSamples('zigzag', 6, 2000) },
    { id: 'help', builtin: false, samples: recordSamples('twist', 6, 3000) },
  ];
  const cv = R.crossValidate(vocab.filter((w) => w.samples.length));
  results.learnedLOO = cv;
  check('learned: leave-one-out over 18 stored samples', cv.correct === cv.total, `${cv.correct}/${cv.total}`);

  const labels = { circle: 'thanks', zigzag: 'water', twist: 'help', yes: 'yes', no: 'no', hello: 'hello', wait: 'wait', please: 'please' };
  const per = {};
  const tot = { expected: 0, correct: 0, wrong: 0, missed: 0, falsePos: 0, duplicates: 0 };
  for (const g of Object.keys(labels)) {
    const agg = { expected: 0, correct: 0, wrong: 0, missed: 0, falsePos: 0, duplicates: 0 };
    const lat = [];
    for (let seed = 5000; seed < 5015; seed++) {
      const r = R.mulberry32(seed * 3 + g.length);
      const segs = g === 'wait' || g === 'please' ? R.GESTURES[g](r, 1500) : R.GESTURES[g](r);
      const items = [{ label: null, segs: rest(r, 1500) }, { label: labels[g], segs }, { label: null, segs: rest(r, 2500) }];
      const sc = score(...Object.values(runStream(items, { seed, engine: makeEngine(vocab) })), 1000);
      for (const k in agg) if (k !== 'latencies') agg[k] += sc[k];
      lat.push(...sc.latencies);
    }
    agg.latencyMedianMs = Math.round(R.median(lat)); agg.latencyMaxMs = Math.round(Math.max(...lat));
    per[g] = agg;
    for (const k in tot) tot[k] += agg[k];
    check(`hybrid: "${g}" -> "${labels[g]}" (15 new trials, detection allowed up to 1 s after the movement)`, agg.correct >= agg.expected - 1 && agg.falsePos + agg.duplicates <= 1,
      `correct ${agg.correct}/${agg.expected}, wrong ${agg.wrong}, missed ${agg.missed}, extra ${agg.falsePos + agg.duplicates}, latency median ${agg.latencyMedianMs} ms`);
  }
  results.hybrid = { per, total: tot };
  let fp = 0;
  for (let seed = 6000; seed < 6005; seed++) { const r = R.mulberry32(seed); fp += runStream([{ label: null, segs: rest(r, 60000) }], { seed, engine: makeEngine(vocab) }).det.length; }
  results.hybridQuiet = { seconds: 300, falsePositives: fp };
  check('hybrid: 5 min quiet with 3 learned words -> no words', fp === 0, `${fp} detections`);

  // a built-in word re-taught with samples is handled by the learned recogniser
  const v2 = vocab.map((w) => (w.id === 'yes' ? { ...w, samples: recordSamples('yes', 6, 4000) } : w));
  const e2 = makeEngine(v2);
  check('override: rules skip "yes" once it has 5+ samples', !e2.rule.allowed.has('yes') && e2.learned.activeIds().has('yes'));
  const r = R.mulberry32(4242);
  const { det } = runStream([{ label: null, segs: rest(r, 1500) }, { label: 'yes', segs: R.GESTURES.yes(r) }, { label: null, segs: rest(r, 2000) }], { seed: 4242, engine: e2 });
  check('override: re-taught "yes" is detected by the learned recogniser', det.length === 1 && det[0].id === 'yes' && det[0].source === 'learned', JSON.stringify(det.map((d) => [d.id, d.source])));
}

// ---------- 8. complementary filter ----------
{
  const poses = [['flat', [0, 0, 1], 0, 0], ['fingers up 75', R.POSE.UP, null, 75], ['roll 30', [0, Math.sin(Math.PI / 6), Math.cos(Math.PI / 6)], 30, 0], ['pitch -40', [-Math.sin(40 * Math.PI / 180), 0, Math.cos(40 * Math.PI / 180)], 0, -40]];
  for (const [name, u, roll, pitch] of poses) {
    const syn = new R.Synth(5); syn.u = u.slice(); syn.home = u.slice();
    const f = new R.ComplementaryFilter(0.98);
    for (let i = 0; i < 500; i++) f.update(syn.step());
    const okR = roll == null || Math.abs(f.roll - roll) < 1.5, okP = Math.abs(f.pitch - pitch) < 1.5;
    check(`filter: static ${name}`, okR && okP, `roll ${f.roll.toFixed(2)} pitch ${f.pitch.toFixed(2)}`);
  }
  const syn = new R.Synth(6); syn.bias = [3, -3, 3];
  const f = new R.ComplementaryFilter(0.98);
  for (let i = 0; i < 3000; i++) f.update(syn.step());
  results.filterBias = { roll: f.roll, pitch: f.pitch, yaw: f.yaw };
  check('filter: 60 s with 3 deg/s gyro bias keeps roll/pitch bounded (< 3 deg)', Math.abs(f.roll) < 3 && Math.abs(f.pitch) < 3, `roll ${f.roll.toFixed(2)} pitch ${f.pitch.toFixed(2)} (yaw drifted to ${f.yaw.toFixed(0)} deg, as expected)`);
  // dynamic: nod 20 deg and back, compare with integrated truth
  const syn2 = new R.Synth(8); const f2 = new R.ComplementaryFilter(0.98);
  syn2.enqueue([{ type: 'rot', ms: 500, axis: 1, deg: -30 }, { type: 'rest', ms: 3000, target: [Math.sin(30 * Math.PI / 180), 0, Math.cos(30 * Math.PI / 180)], k: 2 }]);
  let maxErr = 0;
  for (let i = 0; i < 175; i++) { const s = syn2.step(); f2.update(s); const truth = Math.atan2(syn2.u[0], Math.hypot(syn2.u[1], syn2.u[2])) * 180 / Math.PI; maxErr = Math.max(maxErr, Math.abs(f2.pitch - truth)); }
  results.filterDynamic = { maxPitchErrorDeg: maxErr };
  check('filter: tracks a 30 deg wrist movement (max error < 4 deg)', maxErr < 4, `max error ${maxErr.toFixed(2)} deg`);
}

// ---------- 9. board reset & timing ----------
{
  const e = makeEngine();
  const syn = new R.Synth(3);
  for (let i = 0; i < 200; i++) e.push(syn.step());
  let threw = false;
  try { e.push({ t: 5, ax: 0, ay: 0, az: 1, gx: 0, gy: 0, gz: 0 }); } catch (err) { threw = true; }
  check('board restart (clock goes back) resets cleanly', !threw && e.rule.win.length <= 1);
  const vocab = [{ id: 'yes', builtin: true, samples: [] }, ...['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((id, k) => ({ id, builtin: false, samples: recordSamples(['circle', 'twist', 'zigzag', 'push'][k % 4], 10, 9000 + k * 50) }))];
  const e2 = makeEngine(vocab);
  const syn2 = new R.Synth(4);
  syn2.enqueue(R.demoScript(syn2.rnd));
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 3000; i++) e2.push(syn2.step());
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  results.perf = { samples: 3000, models: 8, templates: 80, totalMs: ms, perSampleMs: ms / 3000 };
  check('speed: 60 s of data with 8 learned words x 10 samples', ms / 3000 < 2, `${(ms / 3000).toFixed(3)} ms per sample (budget 20 ms)`);
}

fs.writeFileSync(path.join(__dirname, 'results.json'), JSON.stringify(results, null, 2));
console.log(`\n${failures ? failures + ' FAILED' : 'ALL PASSED'}`);
process.exit(failures ? 1 : 0);
