// M0.2A-S — automated S01–S05 in Chrome headless + SwiftShader (WebGL2).
//
// Usage (from the repository root):
//   node research/engine-next/m0.2a-s/tests/m02as-suite.mjs --out <dir outside the repo> \
//        --three <dir holding three@0.187.0 build/three.module.js + three.core.js> [--only S01,S03]
//
// Every browser session uses a new, empty profile directory under <out>/profiles (recorded).
// The preview server listens on 127.0.0.1 only. The baseline page's three.js import (unpkg) is
// answered from the local --three copy; any other non-loopback request is aborted and logged.
// Writes <out>/results.json, per-scenario JSON, console logs and screenshots. Exit code 0 when every
// executed scenario PASSes, 1 otherwise. Verdicts are the implementer's self-test, not independent
// verification.

import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './static-server.mjs';
import { replay, loadWorld, createJsSim } from './reference.mjs';

const { chromium } = createRequire(import.meta.url)('playwright');
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

const args = process.argv.slice(2);
const arg = (name, dflt = null) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : dflt; };
const OUT = arg('--out');
if (!OUT) { console.error('--out <dir> is required'); process.exit(2); }
if (resolve(OUT).startsWith(REPO + '/')) { console.error('--out must be outside the repository'); process.exit(2); }
const THREE = arg('--three');
const ONLY = (arg('--only') || 'S01,S02,S03,S04,S05').split(',');
mkdirSync(OUT, { recursive: true });
for (const d of ['profiles', 'logs', 'shots']) mkdirSync(join(OUT, d), { recursive: true });

export const FLAGS = Object.freeze(['--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']);
const VIEWPORT = { width: 640, height: 360 };
const CANDIDATE = '/research/engine-next/m0.2a-s/supuli/';
const BASELINE = '/games/supuli/';
const T0 = Date.parse('2026-12-18T00:00:00Z');
const BASE_SAVE_KEY = 'aldol-engine.supuli-m1.save.v4';
const CAND_SAVE_KEY = 'aldol-engine.supuli-m02as.save.v4';

const results = {};
const write = (rel, data) => writeFileSync(join(OUT, rel), typeof data === 'string' ? data : JSON.stringify(data, null, 2));
const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let server;
const external = [];

async function launch(name) {
  const dir = mkdtempSync(join(OUT, 'profiles', `${name}-`));
  const emptyBefore = readdirSync(dir).length === 0;
  const ctx = await chromium.launchPersistentContext(dir, { channel: 'chromium', headless: true, args: [...FLAGS], viewport: VIEWPORT, serviceWorkers: 'block' });
  await ctx.route((url) => !url.href.startsWith(server.origin) && !url.protocol.startsWith('chrome') && !url.protocol.startsWith('about') && !url.protocol.startsWith('data'), (route) => {
    const url = route.request().url();
    const m = url.match(/^https:\/\/unpkg\.com\/three@0\.187\.0\/build\/(three\.(module|core)\.js)$/);
    if (m && THREE && existsSync(join(THREE, m[1]))) {
      external.push({ url, served: 'local-three-0.187.0' });
      return route.fulfill({ body: readFileSync(join(THREE, m[1])), contentType: 'text/javascript' });
    }
    external.push({ url, served: 'aborted' });
    return route.abort();
  });
  return { ctx, dir, emptyBefore };
}

function watch(page, name) {
  const entries = [];
  page.on('console', (m) => entries.push({ kind: 'console', type: m.type(), text: m.text() }));
  page.on('pageerror', (e) => entries.push({ kind: 'pageerror', text: String(e && e.stack || e) }));
  page.on('requestfailed', (r) => entries.push({ kind: 'requestfailed', url: r.url(), failure: r.failure()?.errorText }));
  page.on('crash', () => entries.push({ kind: 'crash' }));
  return {
    entries,
    errors: () => entries.filter((e) => e.kind === 'pageerror' || e.kind === 'crash' || (e.kind === 'console' && e.type === 'error')),
    flush: () => write(`logs/console-${name}.json`, entries),
  };
}

const HOOK = { [CANDIDATE]: '__M02AS__', [BASELINE]: '__SUPULI_M1__' };
async function waitBoot(page, path, timeout = 30000) {
  const hook = HOOK[path];
  const t = Date.now();
  await page.waitForFunction((h) => (h === '__M02AS__' ? (window[h]?.ready === true || !!window[h]?.bootError) : !!window[h]), hook, { timeout, polling: 50 });
  return Date.now() - t;
}

// Fake clock: same schedule for every page. The first frame after boot is aligned to the same
// performance time in every page, so the fixed-step accumulator has the same phase (see report).
async function installClock(page) {
  await page.clock.install({ time: T0 });
  await page.clock.pauseAt(T0 + 1000);
}
// The fake clock persists across reloads, so the target is derived from the page's own clocks:
// origin = Date.now() - performance.now(); the next frame fires at performance time K (same K in
// every fresh page), at least 200 ms after boot, so its dt is clamped to 0.1 s in every page.
async function alignClock(page) {
  const { now, p0 } = await page.evaluate(() => ({ now: Date.now(), p0: performance.now() }));
  const K = Math.ceil((p0 + 200) / 1024) * 1024;
  await page.clock.pauseAt(now - p0 + K);
  return { p0, K };
}

const sample = (page, path) => page.evaluate((h) => {
  const q = window[h];
  const b = document.getElementById('bark');
  return { tick: q.state.tick, hash: q.hash, x: q.state.player.x, y: q.state.player.y, bark: b && b.style.display !== 'none' ? b.textContent : null };
}, HOOK[path]);

// ---------------------------------------------------------------------------------------- S01
async function S01() {
  const r = { id: 'S01', checks: {} };
  const { ctx, dir, emptyBefore } = await launch('S01');
  r.profileDir = dir;
  r.profileEmptyBeforeLaunch = emptyBefore;
  r.flags = FLAGS;
  r.launch = { channel: 'chromium', headless: true, executable: chromium.executablePath() };
  const page = await ctx.newPage();
  const w = watch(page, 'S01-candidate');
  const cdp = await ctx.newCDPSession(page);
  r.browserVersion = await cdp.send('Browser.getVersion');
  await page.goto('chrome://version');
  r.chromeVersionPage = await page.evaluate(() => document.body.innerText);
  await page.screenshot({ path: join(OUT, 'shots/S01-chrome-version.png') });
  await page.goto('chrome://gpu');
  await sleep(1500);
  r.chromeGpuPage = await page.evaluate(() => {
    const iv = document.querySelector('info-view');
    if (!iv || !iv.shadowRoot) return document.body.innerText;
    const walk = (n) => {
      let s = '';
      for (const c of n.childNodes) {
        if (c.nodeType === 3) s += c.textContent;
        else if (c.nodeType === 1) {
          if (c.shadowRoot) s += walk(c.shadowRoot);
          s += walk(c);
          if (['TR', 'DIV', 'LI', 'H3', 'P'].includes(c.tagName)) s += '\n';
          else if (c.tagName === 'TD') s += '\t';
        }
      }
      return s;
    };
    return walk(iv.shadowRoot);
  }).catch((e) => `unavailable: ${e.message}`);
  const gpuLine = (key) => r.chromeGpuPage.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find((l) => l.startsWith(key)) || '';
  r.chromeGpu = { displayType: gpuLine('Display type'), glImplementation: gpuLine('GL implementation parts'), glRenderer: gpuLine('GL_RENDERER'), glVersion: gpuLine('GL_VERSION'), webglStatus: gpuLine('* WebGL:'), webgl2Status: gpuLine('* WebGL2:'), gpu0: gpuLine('GPU0') };
  const cmd = (r.chromeVersionPage.split('\n').find((l) => l.startsWith('Command Line')) || '');
  r.effectiveCommandLine = cmd.replace(/^Command Line\s*/, '');
  r.effectiveGpuSwitches = r.effectiveCommandLine.split(/\s+/).filter((t) => /angle|swiftshader|gpu|use-gl|headless|user-data-dir/.test(t));
  await page.screenshot({ path: join(OUT, 'shots/S01-chrome-gpu.png'), fullPage: true });
  await page.goto(server.origin + CANDIDATE);
  r.bootMs = await waitBoot(page, CANDIDATE);
  await sleep(1500);
  const info = await page.evaluate(() => ({
    bootError: __M02AS__.bootError, renderInfo: __M02AS__.renderInfo, select: __M02AS__.select,
    capabilities: __M02AS__.capabilities(), lastPresent: __M02AS__.lastPresent, simBackend: __M02AS__.backend,
    driverDebug: __M02AS__.driverDebug(), hostStatus: __M02AS__.hostStatus(),
    contextIsWebGL2: document.getElementById('m02as-canvas').getContext('webgl2') instanceof WebGL2RenderingContext,
    webgl1Attempt: (() => { const c = document.createElement('canvas'); return c.getContext('webgl') ? 'webgl1-available-but-unused' : 'webgl1-unavailable'; })(),
  }));
  Object.assign(r, info);
  await page.screenshot({ path: join(OUT, 'shots/S01-candidate-boot.png') });
  const ri = info.renderInfo || {};
  r.checks.profileIsolated = emptyBefore && dir.startsWith(resolve(OUT));
  r.checks.noBootError = info.bootError === null;
  r.checks.webgl2Context = ri.isWebGL2 === true && info.contextIsWebGL2 === true && String(ri.version).startsWith('WebGL 2.0');
  r.checks.swiftShaderRenderer = /SwiftShader/i.test(String(ri.unmaskedRenderer));
  r.checks.chromeGpuConfirmsSwiftShader = /ANGLE_SWIFTSHADER/.test(r.chromeGpu.displayType) && /SwiftShader/.test(r.chromeGpu.glRenderer);
  r.checks.notFallback = info.select && info.select.backend === 'webgl2' && info.driverDebug.counters.opens === 1;
  r.checks.framesPresented = info.lastPresent && info.lastPresent.ok === true && info.driverDebug.counters.draws > 10;
  r.checks.noConsoleErrors = w.errors().length === 0;
  r.consoleErrors = w.errors();
  w.flush();
  await ctx.close();
  r.verdict = Object.values(r.checks).every(Boolean) ? 'PASS' : 'FAIL';
  return r;
}

// ---------------------------------------------------------------------------------------- S02
async function S02() {
  const r = { id: 'S02', checks: {}, phases: [] };
  const { ctx, dir } = await launch('S02');
  r.profileDir = dir;
  const page = await ctx.newPage();
  const w = watch(page, 'S02-candidate');
  await installClock(page);
  await page.goto(server.origin + CANDIDATE);
  r.bootMs = await waitBoot(page, CANDIDATE);
  await alignClock(page);
  const world = loadWorld();
  const initialHash = createJsSim(world).hash();
  const boot = await page.evaluate(() => ({ tick: __M02AS__.bootTick, hash: __M02AS__.bootHash, bootError: __M02AS__.bootError }));
  r.boot = boot;
  r.checks.bootIsFixedSeedInitialState = boot.tick === 0 && boot.hash === initialHash;
  const cam = () => page.evaluate(() => __M02AS__.cameraCheck());
  const frames = async (n) => { for (let i = 0; i < n; i++) await page.clock.runFor(16); };
  const camOk = (c) => {
    const e = c.camera.eye, t = c.camera.target;
    return t[0] === c.player.x && t[2] === c.player.y && e[0] === c.player.x && e[1] === 9 && e[2] === c.player.y + 9
      && Math.abs(c.ndcPlayerFeet[0]) < 1e-4 && Math.abs(c.ndcPlayerFeet[1]) < 1e-4 && c.ndcPlayerHead[1] > 0;
  };
  const phase = async (name, extra = {}) => {
    const s = await sample(page, CANDIDATE);
    const c = await cam();
    const lp = await page.evaluate(() => __M02AS__.lastPresent);
    const p = { name, ...s, camera: c, cameraMatchesPlayer: camOk(c), presentedTick: lp && lp.tick, presentOk: lp && lp.ok, ...extra };
    r.phases.push(p);
    await page.screenshot({ path: join(OUT, `shots/S02-${String(r.phases.length).padStart(2, '0')}-${name}.png`) });
    return p;
  };
  await frames(30);
  const start = await phase('start-idle');
  await page.keyboard.down('ArrowRight');
  await frames(60);
  await page.keyboard.up('ArrowRight');
  const moved = await phase('move-right');
  await frames(60);
  const stopped = await phase('stop');
  await page.keyboard.down('w');
  await frames(30);
  await page.keyboard.up('w');
  const up = await phase('move-up-w');
  await frames(30);
  const stopped2 = await phase('stop-2');
  r.checks.startAtSpawn = start.x === world.spawn.x && start.y === world.spawn.y;
  r.checks.rightKeyMovesPlusX = moved.x > start.x + 2.5 && moved.y === start.y;
  r.checks.stopKeepsPosition = stopped.x === moved.x && stopped.y === moved.y && stopped.tick > moved.tick;
  r.checks.wKeyMovesMinusY = up.y < stopped.y - 1 && up.x === stopped.x;
  r.checks.stop2KeepsPosition = stopped2.x === up.x && stopped2.y === up.y;
  r.checks.cameraFollowsEveryPhase = r.phases.every((p) => p.cameraMatchesPlayer);
  r.checks.presentedEveryPhase = r.phases.every((p) => p.presentOk === true && p.presentedTick === p.tick);
  // Restart A: reload in the same profile; the save (beforeunload) restores the position.
  await page.reload();
  r.restartWithSave = { bootMs: await waitBoot(page, CANDIDATE) };
  await alignClock(page);
  await frames(10);
  r.restartWithSave.after = await phase('restart-with-save');
  r.checks.restartRestoresSave = r.restartWithSave.after.x === stopped2.x && r.restartWithSave.after.y === stopped2.y;
  // Restart B: clear the preview origin's storage, reload: back to the fixed-seed initial state.
  await page.goto(server.origin + '/robots.txt');
  await page.evaluate(() => localStorage.clear());
  await page.goto(server.origin + CANDIDATE);
  r.restartFresh = { bootMs: await waitBoot(page, CANDIDATE) };
  r.restartFresh.boot = await page.evaluate(() => ({ tick: __M02AS__.bootTick, hash: __M02AS__.bootHash }));
  await alignClock(page);
  await frames(10);
  r.restartFresh.after = await phase('restart-fresh');
  r.checks.restartFreshIsInitialState = r.restartFresh.boot.hash === initialHash && r.restartFresh.after.x === world.spawn.x;
  r.checks.noInfiniteLoading = [r.bootMs, r.restartWithSave.bootMs, r.restartFresh.bootMs].every((ms) => ms < 30000);
  r.checks.noConsoleErrors = w.errors().length === 0;
  r.consoleErrors = w.errors();
  w.flush();
  await ctx.close();
  r.verdict = Object.values(r.checks).every(Boolean) ? 'PASS' : 'FAIL';
  return r;
}

// ---------------------------------------------------------------------------------------- S03
// Frame-indexed input script (keyboard), identical for every run.
const SCRIPT = (() => {
  const ev = [];
  ev.push([30, 'down', 'ArrowRight'], [150, 'up', 'ArrowRight'], [160, 'press', 'e']);
  ev.push([170, 'down', 's'], [230, 'up', 's']);
  ev.push([240, 'down', 'ArrowRight'], [360, 'up', 'ArrowRight']);
  for (let f = 370; f <= 520; f += 15) ev.push([f, 'press', 'Space']);
  ev.push([530, 'down', 'a'], [650, 'up', 'a'], [660, 'down', 'w'], [720, 'up', 'w'], [760, 'press', 'e']);
  return ev;
})();
const SCRIPT_FRAMES = 900;
const CHECKPOINT_EVERY = 60;

async function runScripted(path, label) {
  const { ctx, dir } = await launch(`S03-${label}`);
  const page = await ctx.newPage();
  const w = watch(page, `S03-${label}`);
  await installClock(page);
  await page.goto(server.origin + path);
  const bootMs = await waitBoot(page, path);
  await alignClock(page);
  const trace = [];
  for (let f = 0; f < SCRIPT_FRAMES; f++) {
    for (const [at, kind, key] of SCRIPT) {
      if (at !== f) continue;
      if (kind === 'down') await page.keyboard.down(key);
      else if (kind === 'up') await page.keyboard.up(key);
      else await page.keyboard.press(key);
    }
    await page.clock.runFor(16);
    trace.push(await sample(page, path));
  }
  const extra = { simBackend: await page.evaluate((h) => window[h].backend, HOOK[path]) };
  if (path === CANDIDATE) {
    Object.assign(extra, await page.evaluate(() => ({ tickInputs: __M02AS__.tickInputs, barkLog: __M02AS__.barkLog, presentErrors: __M02AS__.presentErrors })));
    extra.rngTail = await page.evaluate(() => __M02AS__.rngTail(16)); // consumes: end of run only
  }
  await page.screenshot({ path: join(OUT, `shots/S03-${label}-end.png`) });
  const errors = w.errors();
  w.flush();
  await ctx.close();
  return { label, path, profileDir: dir, bootMs, trace, errors, ...extra };
}

function firstMismatch(a, b) {
  const n = Math.max(a.trace.length, b.trace.length);
  for (let i = 0; i < n; i++) {
    const x = a.trace[i], y = b.trace[i];
    if (!x || !y || x.tick !== y.tick || x.hash !== y.hash) {
      const ev = SCRIPT.filter(([at]) => at <= i).slice(-2);
      return { frame: i, seed: 'supuli-m1', [a.label]: x ?? null, [b.label]: y ?? null, lastInputEvents: ev };
    }
  }
  return null;
}
const barkTransitions = (trace) => {
  const out = [];
  let prev = null;
  for (const s of trace) { if (s.bark !== prev && s.bark !== null) out.push({ tick: s.tick, text: s.bark }); prev = s.bark; }
  return out;
};

async function S03() {
  const r = { id: 'S03', checks: {}, seed: 'supuli-m1', frames: SCRIPT_FRAMES, inputScript: SCRIPT };
  const runs = [];
  for (const [path, label] of [[BASELINE, 'baseline-1'], [CANDIDATE, 'candidate-1'], [BASELINE, 'baseline-2'], [CANDIDATE, 'candidate-2']]) {
    if (path === BASELINE && !THREE) { r.baselineSkipped = 'no --three'; continue; }
    log('S03 run', label);
    runs.push(await runScripted(path, label));
  }
  const by = Object.fromEntries(runs.map((x) => [x.label, x]));
  r.runs = runs.map((x) => ({ label: x.label, path: x.path, profileDir: x.profileDir, bootMs: x.bootMs, simBackend: x.simBackend, finalTick: x.trace.at(-1).tick, finalHash: x.trace.at(-1).hash, errors: x.errors }));
  write('S03-traces.json', runs.map((x) => ({ label: x.label, trace: x.trace })));
  const pairs = [['candidate-1', 'candidate-2'], ['baseline-1', 'baseline-2'], ['baseline-1', 'candidate-1'], ['baseline-2', 'candidate-2']];
  r.pairs = [];
  for (const [a, b] of pairs) {
    if (!by[a] || !by[b]) { r.pairs.push({ a, b, status: 'NOT_RUN' }); continue; }
    const mm = firstMismatch(by[a], by[b]);
    const barksA = barkTransitions(by[a].trace), barksB = barkTransitions(by[b].trace);
    r.pairs.push({ a, b, framesCompared: by[a].trace.length, status: mm ? 'MISMATCH' : 'MATCH', firstMismatch: mm, observedBarkSequenceEqual: JSON.stringify(barksA) === JSON.stringify(barksB), observedBarks: barksA.length });
  }
  // Node reference (pure JS sim + the same bark rng consumption) from the candidate's recorded inputs.
  const c1 = by['candidate-1'];
  const ref = replay(c1.tickInputs);
  let refMismatch = null;
  let compared = 0;
  for (const s of c1.trace) {
    if (!ref.hashes.has(s.tick)) continue;
    compared++;
    if (ref.hashes.get(s.tick) !== s.hash) { refMismatch = { tick: s.tick, page: s.hash, reference: ref.hashes.get(s.tick), input: c1.tickInputs.find((t) => t.tick === s.tick)?.input ?? null, seed: 'supuli-m1' }; break; }
  }
  r.reference = {
    kind: 'node JS sim + supuli-loop.stepTick, rng Rng("supuli-m1::bark")',
    ticksReplayed: c1.tickInputs.length, samplesCompared: compared, firstMismatch: refMismatch,
    barkSequenceEqual: JSON.stringify(ref.barks) === JSON.stringify(c1.barkLog), barks: ref.barks.length,
    rngTailEqual: JSON.stringify(ref.tail) === JSON.stringify(c1.rngTail), rngTailCandidate: c1.rngTail, rngTailReference: ref.tail,
  };
  // Negative control: the same comparison must report the first divergence when one input changes.
  {
    const flipAt = 300;
    const perturbed = c1.tickInputs.map((t) => (t.tick === flipAt ? { tick: t.tick, input: { ...t.input, dx: t.input.dx === 1 ? 0 : 1 } } : t));
    const bad = replay(perturbed);
    let mm = null;
    for (const s of c1.trace) { if (bad.hashes.has(s.tick) && bad.hashes.get(s.tick) !== s.hash) { mm = { tick: s.tick, page: s.hash, perturbedReference: bad.hashes.get(s.tick), seed: 'supuli-m1', flippedInputTick: flipAt, originalInput: c1.tickInputs.find((t) => t.tick === flipAt).input }; break; } }
    r.negativeControl = { description: 'dx flipped at one tick in the reference replay', firstMismatch: mm, detected: mm !== null && mm.tick === flipAt };
  }
  const c2 = by['candidate-2'];
  r.candidateRepeat = { tickInputsEqual: JSON.stringify(c1.tickInputs) === JSON.stringify(c2.tickInputs), barkLogEqual: JSON.stringify(c1.barkLog) === JSON.stringify(c2.barkLog), rngTailEqual: JSON.stringify(c1.rngTail) === JSON.stringify(c2.rngTail) };
  r.checkpoints = [];
  for (const s of c1.trace) {
    if (s.tick % CHECKPOINT_EVERY !== 0 || r.checkpoints.some((c) => c.tick === s.tick)) continue;
    const row = { tick: s.tick, reference: ref.hashes.get(s.tick) ?? null };
    for (const x of runs) row[x.label] = x.trace.find((t) => t.tick === s.tick)?.hash ?? null;
    r.checkpoints.push(row);
  }
  r.checks.candidateRepeatable = r.pairs.find((p) => p.a === 'candidate-1' && p.b === 'candidate-2').status === 'MATCH' && Object.values(r.candidateRepeat).every(Boolean);
  r.checks.baselineRepeatable = r.pairs.find((p) => p.a === 'baseline-1' && p.b === 'baseline-2').status === 'MATCH';
  r.checks.baselineVsCandidate = r.pairs.filter((p) => p.a.startsWith('baseline')).every((p) => p.status === 'MATCH' && p.observedBarkSequenceEqual);
  r.checks.referenceHashes = refMismatch === null && compared > 0;
  r.checks.referenceRng = r.reference.barkSequenceEqual && r.reference.rngTailEqual && ref.barks.length > 0;
  r.checks.negativeControlDetected = r.negativeControl.detected;
  r.checks.inputsExercised = c1.tickInputs.some((t) => t.input.attack) && c1.tickInputs.some((t) => t.input.interact) && c1.tickInputs.some((t) => t.input.dx > 0) && c1.tickInputs.some((t) => t.input.dy < 0);
  r.checks.noConsoleErrors = runs.every((x) => x.errors.length === 0);
  r.verdict = Object.values(r.checks).every(Boolean) ? 'PASS' : 'FAIL';
  return r;
}

// ---------------------------------------------------------------------------------------- S04
// Independent instrumentation (init script): RAF requests/fires and live event listeners.
const INSTRUMENT = () => {
  // game = requests made from the candidate page module itself (stack attribution); others are tooling.
  const rafState = { requested: 0, fired: 0, cancelled: 0, outstanding: 0, maxOutstanding: 0, pending: new Set(), game: new Set(), gameRequested: 0, gameFired: 0, gameMaxOutstanding: 0 };
  const origRaf = window.requestAnimationFrame.bind(window);
  const origCaf = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = (cb) => {
    const isGame = /\/m0\.2a-s\/supuli\//.test(String(new Error().stack));
    const id = origRaf((t) => { rafState.pending.delete(id); rafState.fired++; if (rafState.game.delete(id)) rafState.gameFired++; rafState.outstanding = rafState.pending.size; cb(t); });
    rafState.pending.add(id);
    if (isGame) { rafState.game.add(id); rafState.gameRequested++; rafState.gameMaxOutstanding = Math.max(rafState.gameMaxOutstanding, rafState.game.size); }
    rafState.requested++;
    rafState.outstanding = rafState.pending.size;
    rafState.maxOutstanding = Math.max(rafState.maxOutstanding, rafState.outstanding);
    return id;
  };
  window.cancelAnimationFrame = (id) => { rafState.game.delete(id); if (rafState.pending.delete(id)) rafState.cancelled++; rafState.outstanding = rafState.pending.size; origCaf(id); };
  const live = new Map(); // key -> count
  const label = (t) => (t === window ? 'window' : t === document ? 'document' : t && t.id ? `#${t.id}` : t && t.nodeName ? t.nodeName.toLowerCase() : 'other');
  const origAdd = EventTarget.prototype.addEventListener;
  const origRemove = EventTarget.prototype.removeEventListener;
  const reg = new WeakMap();
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    const key = `${opts && typeof opts === 'object' && opts.signal ? 'sig:' : ''}${label(this)}:${type}`;
    let perTarget = reg.get(this);
    if (!perTarget) reg.set(this, (perTarget = new Map()));
    const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
    const id = `${type}|${capture}`;
    let fns = perTarget.get(id);
    if (!fns) perTarget.set(id, (fns = new Set()));
    if (fn && !fns.has(fn)) {
      fns.add(fn);
      live.set(key, (live.get(key) || 0) + 1);
      const drop = () => { if (fns.delete(fn)) live.set(key, live.get(key) - 1); };
      if (opts && typeof opts === 'object') {
        if (opts.signal) origAdd.call(opts.signal, 'abort', drop, { once: true });
        if (opts.once) origAdd.call(this, type, drop, { once: true, capture });
      }
    }
    return origAdd.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    const capture = typeof opts === 'boolean' ? opts : !!(opts && opts.capture);
    const fns = reg.get(this)?.get(`${type}|${capture}`);
    if (fns && fns.delete(fn)) { for (const key of [`${label(this)}:${type}`, `sig:${label(this)}:${type}`]) { if ((live.get(key) || 0) > 0) { live.set(key, live.get(key) - 1); break; } } }
    return origRemove.call(this, type, fn, opts);
  };
  window.__INSTR__ = {
    raf: () => ({ requested: rafState.requested, fired: rafState.fired, cancelled: rafState.cancelled, outstanding: rafState.outstanding, maxOutstanding: rafState.maxOutstanding, gameRequested: rafState.gameRequested, gameFired: rafState.gameFired, gameOutstanding: rafState.game.size, gameMaxOutstanding: rafState.gameMaxOutstanding }),
    listeners: () => Object.fromEntries([...live.entries()].filter(([, n]) => n > 0).sort()),
    resetMax: () => { rafState.maxOutstanding = rafState.outstanding; rafState.gameMaxOutstanding = rafState.game.size; },
  };
};
// Game listeners are registered with one AbortSignal (prefix sig:). HUD-kit listeners (shared
// src/render/hud.js, not changed here) have no signal and are reported separately.
const GAME_LISTENER_KEYS = ['window:keydown', 'window:keyup', 'window:pointerup', 'window:resize', 'window:beforeunload', '#m02as-canvas:pointerdown', '#m02as-canvas:pointermove', '#m02as-canvas:webglcontextlost', '#m02as-canvas:webglcontextrestored'].map((k) => `sig:${k}`);

async function S04() {
  const r = { id: 'S04', checks: {}, policy: 'pause sim + drop input during loss; explicit host recovery on webglcontextrestored; safe stop on recovery failure or timeout' };
  const snap = (page) => page.evaluate(() => ({
    tick: __M02AS__.state.tick, hash: __M02AS__.hash, x: __M02AS__.state.player.x, y: __M02AS__.state.player.y,
    gfx: JSON.parse(JSON.stringify(__M02AS__.gfx)), raf: __INSTR__.raf(), listeners: __INSTR__.listeners(),
    host: (() => { const s = __M02AS__.hostStatus(); return { backend: s.backend, state: s.state, generation: s.generation, lostGeneration: s.lostGeneration, submitting: s.submitting, suppressedFrames: s.suppressedFrames, errors: s.errors, lossReason: s.backendView && s.backendView.lossReason, lossConfirmed: s.backendView && s.backendView.lossConfirmed, liveCount: s.backendView && s.backendView.resources && s.backendView.resources.liveCount, orphanCount: s.backendView && s.backendView.resources && s.backendView.resources.orphanCount, counters: s.backendView && s.backendView.counters }; })(),
    driver: __M02AS__.driverDebug().counters, overlay: document.getElementById('gfx-overlay').classList.contains('show') ? document.getElementById('gfx-msg').innerText : null,
    lastPresent: __M02AS__.lastPresent, timeline: __M02AS__.timeline,
  }));
  const gameListeners = (l) => Object.fromEntries(GAME_LISTENER_KEYS.map((k) => [k, l[k] || 0]));

  // --- A: loss -> paused -> restore -> recovered (3 cycles) ---
  {
    const { ctx, dir } = await launch('S04-recover');
    r.profileRecover = dir;
    await ctx.addInitScript(INSTRUMENT);
    const page = await ctx.newPage();
    const w = watch(page, 'S04-recover');
    await page.goto(server.origin + CANDIDATE);
    await waitBoot(page, CANDIDATE);
    await sleep(800);
    await page.evaluate(() => { window.__ext = document.getElementById('m02as-canvas').getContext('webgl2').getExtension('WEBGL_lose_context'); __INSTR__.resetMax(); });
    const s0 = await snap(page);
    r.beforeLoss = s0;
    await page.keyboard.down('ArrowRight');
    await sleep(500);
    await page.keyboard.up('ArrowRight');
    const sMove = await snap(page);
    r.afterFirstInput = sMove; // listener/RAF reference point (the audio-unlock once-listeners are consumed by now)
    r.checks.inputBeforeLossMoves = sMove.x > s0.x;
    r.checks.gameListenersRegistered = Object.values(gameListeners(sMove.listeners)).every((n) => n >= 1);
    r.cycles = [];
    for (let cycle = 1; cycle <= 3; cycle++) {
      const c = { cycle };
      await page.evaluate(() => window.__ext.loseContext());
      await page.waitForFunction(() => __M02AS__.gfx.lost === true, null, { timeout: 5000, polling: 50 });
      c.atLoss = await snap(page);
      await page.screenshot({ path: join(OUT, `shots/S04-cycle${cycle}-lost.png`) });
      await page.keyboard.down('ArrowRight'); // held across the loss
      await sleep(700);
      c.duringLoss = await snap(page);
      c.simPausedDuringLoss = c.duringLoss.tick === c.atLoss.tick && c.duringLoss.hash === c.atLoss.hash && c.duringLoss.x === c.atLoss.x;
      c.inputDroppedDuringLoss = c.duringLoss.gfx.droppedInputEvents > (c.atLoss.gfx.droppedInputEvents || 0);
      c.backendLostConfirmed = c.atLoss.host.state === 'lost' && c.atLoss.host.lossConfirmed === true && c.atLoss.host.submitting === false;
      c.overlayShownDuringLoss = typeof c.duringLoss.overlay === 'string' && c.duringLoss.overlay.length > 0;
      await page.evaluate(() => window.__ext.restoreContext());
      await page.waitForFunction((n) => __M02AS__.gfx.recoveries === n && __M02AS__.gfx.firstFrameAfterRecovery !== null && !__M02AS__.gfx.awaitingFirstFrame, cycle, { timeout: 5000, polling: 50 });
      await sleep(300);
      c.afterRecovery = await snap(page);
      await page.screenshot({ path: join(OUT, `shots/S04-cycle${cycle}-recovered.png`) });
      const tl = c.afterRecovery.timeline;
      const loss = tl.filter((e) => e.type === 'loss').at(-1);
      const rec = tl.filter((e) => e.type === 'recovered').at(-1);
      c.lossHash = loss && loss.hash;
      c.recoveredHash = rec && rec.hash;
      c.firstFrameAfterRecovery = c.afterRecovery.gfx.firstFrameAfterRecovery;
      c.simUntouchedAcrossLoss = c.lossHash === c.recoveredHash && rec.tick === loss.tick;
      c.firstFrameOk = c.afterRecovery.lastPresent.ok === true && c.firstFrameAfterRecovery.tick >= loss.tick && c.firstFrameAfterRecovery.generation === c.atLoss.host.lostGeneration + 1;
      c.staleHeldKeyIgnored = c.afterRecovery.x === c.atLoss.x; // policy: held input was cleared at loss
      c.simResumed = c.afterRecovery.tick > c.atLoss.tick;
      await page.keyboard.up('ArrowRight');
      await page.keyboard.down('ArrowRight'); // fresh press after recovery
      await sleep(500);
      await page.keyboard.up('ArrowRight');
      c.afterFreshInput = await snap(page);
      c.firstInputAfterRecoveryMoves = c.afterFreshInput.x > c.afterRecovery.x;
      c.listenersUnchanged = JSON.stringify(c.afterFreshInput.listeners) === JSON.stringify(sMove.listeners);
      c.singleRaf = c.afterFreshInput.raf.gameMaxOutstanding === 1 && c.afterFreshInput.raf.gameOutstanding === 1 && c.afterFreshInput.raf.gameFired > c.atLoss.raf.gameFired;
      c.deviceObjectsRestored = c.afterFreshInput.driver.deviceObjects === sMove.driver.deviceObjects && c.afterFreshInput.host.orphanCount === 0;
      c.overlayHidden = c.afterFreshInput.overlay === null;
      c.pass = ['simPausedDuringLoss', 'inputDroppedDuringLoss', 'backendLostConfirmed', 'overlayShownDuringLoss', 'simUntouchedAcrossLoss', 'firstFrameOk', 'staleHeldKeyIgnored', 'simResumed', 'firstInputAfterRecoveryMoves', 'listenersUnchanged', 'singleRaf', 'deviceObjectsRestored', 'overlayHidden'].every((k) => c[k] === true);
      r.cycles.push(c);
    }
    r.checks.lossRecoverCycles = r.cycles.length === 3 && r.cycles.every((c) => c.pass);
    r.recoverConsoleErrors = w.errors();
    r.checks.noConsoleErrorsRecover = w.errors().length === 0;
    w.flush();
    await ctx.close();
  }

  // --- B/C: recovery failure -> explicit message + safe stop ---
  for (const [name, query, expectReason, restore] of [
    ['timeout', '?recoveryTimeoutFrames=60', /^RECOVERY_TIMEOUT$/, false],
    ['refused', '?faultRecoveryOpen=1', /^RECOVERY_FAILED:/, true],
  ]) {
    const f = { name, query };
    const { ctx, dir } = await launch(`S04-fail-${name}`);
    f.profileDir = dir;
    await ctx.addInitScript(INSTRUMENT);
    const page = await ctx.newPage();
    const w = watch(page, `S04-fail-${name}`);
    await page.goto(server.origin + CANDIDATE + query);
    await waitBoot(page, CANDIDATE);
    await sleep(600);
    await page.evaluate(() => { window.__ext = document.getElementById('m02as-canvas').getContext('webgl2').getExtension('WEBGL_lose_context'); });
    f.before = await snap(page);
    await page.evaluate(() => window.__ext.loseContext());
    await page.waitForFunction(() => __M02AS__.gfx.lost === true, null, { timeout: 5000, polling: 50 });
    if (restore) await page.evaluate(() => window.__ext.restoreContext());
    await page.waitForFunction(() => __M02AS__.gfx.stopped === true, null, { timeout: 15000, polling: 50 });
    f.atStop = await snap(page);
    await sleep(800);
    f.afterStop = await snap(page);
    await page.screenshot({ path: join(OUT, `shots/S04-fail-${name}.png`) });
    f.fatal = f.afterStop.gfx.fatal;
    f.savedAfterStop = await page.evaluate((k) => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, CAND_SAVE_KEY);
    await page.keyboard.down('ArrowRight');
    await sleep(300);
    await page.keyboard.up('ArrowRight');
    f.afterInput = await snap(page);
    const gl = gameListeners(f.afterStop.listeners);
    f.checks = {
      reason: expectReason.test(f.fatal && f.fatal.reason),
      explicitMessage: typeof f.afterStop.overlay === 'string' && f.afterStop.overlay.includes('안전하게 멈췄습니다') && await page.evaluate(() => !!document.getElementById('gfx-reload')),
      rafStopped: f.afterStop.raf.gameOutstanding === 0 && f.afterStop.raf.gameFired === f.atStop.raf.gameFired && f.afterStop.raf.gameMaxOutstanding === 1,
      gameListenersRemoved: Object.values(gl).every((n) => n === 0) && Object.values(gameListeners(f.before.listeners)).every((n) => n >= 1),
      backendShutDown: f.afterStop.host.backend === null && f.fatal && f.fatal.shutdown && (f.fatal.shutdown.alreadyDisposed === false || f.fatal.shutdown.abandoned === true),
      saved: f.savedAfterStop !== null && f.savedAfterStop.tick === f.afterStop.tick,
      simStaysStopped: f.afterInput.tick === f.afterStop.tick && f.afterInput.x === f.afterStop.x,
      noConsoleErrors: w.errors().length === 0,
    };
    f.consoleErrors = w.errors();
    f.pass = Object.values(f.checks).every(Boolean);
    w.flush();
    await ctx.close();
    r[`failure_${name}`] = f;
    r.checks[`recoveryFailure_${name}`] = f.pass;
  }
  r.verdict = Object.values(r.checks).every(Boolean) ? 'PASS' : 'FAIL';
  return r;
}

// ---------------------------------------------------------------------------------------- S05
async function S05() {
  const r = { id: 'S05', checks: {} };
  if (!THREE) { r.verdict = 'NOT_RUN'; r.note = 'no --three: the baseline page cannot load three.js offline'; return r; }
  const { ctx, dir } = await launch('S05');
  r.profileDir = dir;
  const page = await ctx.newPage();
  const wb = watch(page, 'S05-baseline');
  await page.goto(server.origin + BASELINE);
  r.baselineBootMs = await waitBoot(page, BASELINE);
  await sleep(800);
  const b0 = await page.evaluate(() => ({ x: __SUPULI_M1__.state.player.x, y: __SUPULI_M1__.state.player.y, tick: __SUPULI_M1__.state.tick, backend: __SUPULI_M1__.backend, saveKey: __SUPULI_M1__.saveKey }));
  await page.keyboard.down('ArrowRight');
  await sleep(600);
  await page.keyboard.up('ArrowRight');
  await sleep(200);
  const b1 = await page.evaluate(() => ({ x: __SUPULI_M1__.state.player.x, y: __SUPULI_M1__.state.player.y, tick: __SUPULI_M1__.state.tick }));
  await page.screenshot({ path: join(OUT, 'shots/S05-baseline-moved.png') });
  await page.reload(); // beforeunload saves
  await waitBoot(page, BASELINE);
  await sleep(300);
  const baseSave = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), BASE_SAVE_KEY);
  const b2 = await page.evaluate(() => ({ x: __SUPULI_M1__.state.player.x, y: __SUPULI_M1__.state.player.y }));
  r.baseline = { b0, b1, b2, saveKeys: baseSave && Object.keys(baseSave).sort(), save: baseSave };
  r.checks.baselineBoots = b0.saveKey === BASE_SAVE_KEY && typeof b0.tick === 'number';
  r.checks.baselineMoves = b1.x > b0.x && b1.tick > b0.tick;
  r.checks.baselineSaveV4Restores = baseSave !== null && Math.abs(b2.x - baseSave.player.x) < 1e-9 && b2.x > b0.x;
  r.checks.baselineNoConsoleErrors = wb.errors().length === 0;
  r.baselineConsoleErrors = wb.errors();
  wb.flush();
  await page.goto(server.origin + '/robots.txt'); // the baseline saves once more on unload
  const baseSlotBeforeCandidate = await page.evaluate((k) => localStorage.getItem(k), BASE_SAVE_KEY);
  // Candidate: same save format, separate key; a baseline-format save loads unchanged.
  const wc = watch(page, 'S05-candidate');
  await page.goto(server.origin + CANDIDATE);
  await waitBoot(page, CANDIDATE);
  await sleep(600);
  await page.keyboard.down('ArrowRight');
  await sleep(400);
  await page.keyboard.up('ArrowRight');
  await page.goto(server.origin + '/robots.txt'); // beforeunload saves the candidate
  const candSave = await page.evaluate((k) => JSON.parse(localStorage.getItem(k)), CAND_SAVE_KEY);
  const shape = (o) => JSON.stringify(Object.fromEntries(Object.entries(o).sort().map(([k, v]) => [k, Array.isArray(v) ? (v[0] ? Object.keys(v[0]).sort() : []) : v && typeof v === 'object' ? Object.keys(v).sort() : typeof v])));
  r.candidateSave = { saveKeys: candSave && Object.keys(candSave).sort(), shape: candSave && shape(candSave), baselineShape: baseSave && shape(baseSave) };
  r.checks.candidateSaveSameFormatV4 = candSave !== null && shape(candSave) === shape(baseSave);
  r.checks.baselineSaveSlotUntouchedByCandidate = (await page.evaluate((k) => localStorage.getItem(k), BASE_SAVE_KEY)) === baseSlotBeforeCandidate && baseSlotBeforeCandidate !== null;
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [CAND_SAVE_KEY, JSON.stringify(baseSave)]);
  await page.goto(server.origin + CANDIDATE);
  await waitBoot(page, CANDIDATE);
  const cl = await page.evaluate(() => ({ x: __M02AS__.state.player.x, y: __M02AS__.state.player.y, hp: __M02AS__.state.player.hp }));
  r.crossLoad = cl;
  r.checks.candidateLoadsBaselineFormatSave = Math.abs(cl.x - baseSave.player.x) < 1e-9 && Math.abs(cl.y - baseSave.player.y) < 1e-9;
  r.checks.candidateNoConsoleErrors = wc.errors().length === 0;
  r.candidateConsoleErrors = wc.errors();
  wc.flush();
  await ctx.close();
  r.verdict = Object.values(r.checks).every(Boolean) ? 'PASS' : 'FAIL';
  return r;
}

// ---------------------------------------------------------------------------------------- main
server = await startServer(REPO);
log('preview server', server.origin, 'root', REPO);
const started = new Date().toISOString();
const runners = { S01, S02, S03, S04, S05 };
for (const id of ONLY) {
  log('run', id);
  try {
    results[id] = await runners[id]();
  } catch (e) {
    results[id] = { id, verdict: 'FAIL', error: String(e && e.stack || e) };
  }
  write(`${id}.json`, results[id]);
  log(id, results[id].verdict, JSON.stringify(results[id].checks || {}));
}
await server.close();
const summary = {
  started, finished: new Date().toISOString(), flags: FLAGS, viewport: VIEWPORT, preview: server.origin, repoRoot: REPO,
  externalRequests: external, serverRequests404: server.log.filter(([s]) => s !== 200),
  verdicts: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.verdict])),
};
write('results.json', summary);
log('verdicts', JSON.stringify(summary.verdicts));
process.exit(Object.values(summary.verdicts).every((v) => v === 'PASS') ? 0 : 1);
