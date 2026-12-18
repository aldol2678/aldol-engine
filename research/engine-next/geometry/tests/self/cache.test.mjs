// Self test: streaming cache — byte budget, LRU order, closure, denial without side effects, abnormal
// requests, untrusted loaders. The random runs are compared with the small reference model in oracles.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { crc32 } from '../../src/crc32.mjs';
import { fixture } from '../fixtures/meshes.mjs';
import { ModelCache, sameArray } from '../fixtures/oracles.mjs';

const tableOf = (name) => L.buildPageTable(fixture(name).hierarchy);
const parentsOf = (t, p) => Array.from(t.parents.subarray(t.parentOffset[p], t.parentOffset[p + 1]));
const childrenOf = (t, p) => Array.from(t.children.subarray(t.childOffset[p], t.childOffset[p + 1]));
const residentList = (cache) => Array.from(cache.residency()).flatMap((x, p) => (x ? [p] : []));
const sum = (t, pages) => pages.reduce((s, p) => s + t.pageBytes[p], 0);
function ancestors(t, pages) {
  const set = new Set([t.rootPage]);
  const visit = (p) => { for (const q of parentsOf(t, p)) if (!set.has(q)) { set.add(q); visit(q); } };
  for (const p of pages) visit(p);
  return [...set].sort((a, b) => a - b);
}
const finestPages = (t) => Array.from({ length: t.pageCount - 1 }, (_, p) => p).filter((p) => childrenOf(t, p).length === 0);
// Loads `pages` (with whatever they depend on), one level per frame, reporting `use` as used every frame.
function settle(cache, t, pages, use = []) {
  const want = new Set([...ancestors(t, pages), ...pages]);
  for (let guard = 0; guard < 64; guard++) {
    const missing = [...want].filter((p) => !cache.isResident(p));
    if (missing.length === 0) return;
    cache.beginFrame();
    cache.reportUse(use);
    for (const p of missing) if (parentsOf(t, p).every((q) => cache.isResident(q))) cache.request(p, 1);
    const r = cache.endFrame();
    assert.ok(r.loaded > 0, 'settle made no progress');
  }
  assert.fail('settle did not finish');
}
const frame = (cache, use, requests) => {
  cache.beginFrame();
  cache.reportUse(use);
  const statuses = requests.map(([p, pr]) => cache.request(p, pr));
  return { statuses, summary: cache.endFrame() };
};
const throwsGeo = (fn, code, reason) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === code && e.reason === reason, `${code}:${reason}`);

// Three finest pages, smallest first, and a budget that holds what they depend on plus two of them.
function threePages(t) {
  const fine = finestPages(t).sort((a, b) => t.pageBytes[a] - t.pageBytes[b] || a - b);
  assert.ok(fine.length >= 3, 'the fixture needs three finest pages');
  const [A, B] = fine, C = fine[fine.length - 1];
  const base = ancestors(t, [A, B, C]);
  return { A, B, C, base, baseBytes: sum(t, base) };
}

test('a new cache holds exactly the pinned root page', () => {
  const t = tableOf('terrain');
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes });
  assert.ok(L.isStreamingCache(cache) && Object.isFrozen(cache));
  assert.deepEqual(residentList(cache), [t.rootPage]);
  const s = cache.stats();
  assert.deepEqual([s.residentPages, s.residentBytes, s.pinnedBytes, s.loads, s.evictions, s.frames], [1, t.pageBytes[t.rootPage], t.pageBytes[t.rootPage], 1, 0, 0]);
  assert.equal(s.residentTriangles, t.pageTriangles[t.rootPage]);
  assert.equal(cache.budgetBytes, t.totalBytes);
  assert.equal(cache.table, t);
  assert.ok(cache.checkInvariants());
  throwsGeo(() => L.createStreamingCache(t, { budgetBytes: t.pageBytes[t.rootPage] - 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_BUDGET');
  assert.ok(L.createStreamingCache(t, { budgetBytes: t.pageBytes[t.rootPage] }).checkInvariants());
});

test('with an ample budget every page can be loaded, one level per frame, and nothing is evicted', () => {
  for (const name of ['terrain', 'building']) {
    const t = tableOf(name);
    const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => L.encodePage(t, p) });
    settle(cache, t, Array.from({ length: t.pageCount }, (_, p) => p));
    const s = cache.stats();
    assert.deepEqual([s.residentPages, s.residentBytes, s.residentTriangles, s.evictions, s.deniedOverBudget, s.loadFailures], [t.pageCount, t.totalBytes, t.totalTriangles, 0, 0, 0]);
    assert.equal(s.peakResidentBytes, t.totalBytes);
    assert.ok(cache.checkInvariants());
  }
});

test('a page is only loaded after the pages it depends on (closure)', () => {
  const t = tableOf('terrain');
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes });
  const deep = finestPages(t).find((p) => !parentsOf(t, p).includes(t.rootPage));
  assert.notEqual(deep, undefined, 'the fixture needs a page that does not hang off the root page');
  cache.beginFrame();
  assert.deepEqual(cache.request(deep, 9), { status: 'REJECTED', reason: 'R_PARENT_NOT_RESIDENT' });
  assert.deepEqual(cache.endFrame().requested, 0);
  assert.equal(cache.isResident(deep), false);
  settle(cache, t, [deep]);
  assert.ok(cache.isResident(deep) && parentsOf(t, deep).every((q) => cache.isResident(q)));
  assert.equal(cache.stats().rejections.R_PARENT_NOT_RESIDENT, 1);
});

test('the least recently used page that is not in use is evicted first', () => {
  const t = tableOf('terrainLarge');
  const { A, B, C, base, baseBytes } = threePages(t);
  const make = () => {
    const cache = L.createStreamingCache(t, { budgetBytes: baseBytes + t.pageBytes[A] + t.pageBytes[B] + t.pageBytes[C] - 1 });
    settle(cache, t, base);
    assert.deepEqual(frame(cache, [], [[A, 1]]).summary.loaded, 1);
    assert.deepEqual(frame(cache, [], [[B, 1]]).summary.loaded, 1);
    return cache;
  };
  // nothing in use: A was loaded before B, so A goes
  let cache = make();
  let r = frame(cache, [], [[C, 1]]).summary;
  assert.deepEqual([r.loaded, r.evicted, r.denied], [1, 1, 0]);
  assert.deepEqual([cache.isResident(A), cache.isResident(B), cache.isResident(C)], [false, true, true]);
  // A is used again in an earlier frame than the request: now B is the older one
  cache = make();
  frame(cache, [A], []);
  r = frame(cache, [], [[C, 1]]).summary;
  assert.deepEqual([cache.isResident(A), cache.isResident(B), cache.isResident(C), r.evicted], [true, false, true, 1]);
  // B is in use in the very frame of the request: it is protected, A goes even though... A is older anyway;
  // and with A in use, B goes although it was loaded later
  cache = make();
  r = frame(cache, [A], [[C, 1]]).summary;
  assert.deepEqual([cache.isResident(A), cache.isResident(B), cache.isResident(C), r.evicted], [true, false, true, 1]);
  // the pages A, B, C depend on were never candidates
  for (const p of base) assert.ok(cache.isResident(p));
  assert.ok(cache.checkInvariants());
  assert.ok(cache.stats().residentBytes <= cache.budgetBytes);
});

test('a page that cannot be made to fit is denied and nothing changes', () => {
  const t = tableOf('terrainLarge');
  const { A, B, C, base, baseBytes } = threePages(t);
  assert.ok(t.pageBytes[C] > t.pageBytes[A], 'the fixture needs pages of different sizes');
  // (1) both candidates are in use
  let cache = L.createStreamingCache(t, { budgetBytes: baseBytes + t.pageBytes[A] + t.pageBytes[B] + t.pageBytes[C] - 1 });
  settle(cache, t, [...base, A, B]);
  let before = cache.residency(), evictions = cache.stats().evictions;
  let r = frame(cache, [A, B], [[C, 5]]);
  assert.equal(r.statuses[0].status, 'QUEUED');
  assert.deepEqual([r.summary.loaded, r.summary.denied, r.summary.evicted], [0, 1, 0]);
  assert.ok(sameArray(before, cache.residency()));
  assert.equal(cache.stats().evictions, evictions);
  assert.equal(cache.stats().deniedOverBudget, 1);
  // (2) evicting the only candidate would not be enough: it must not be evicted for nothing.
  //     (Everything else is in use this frame; otherwise the pages A depends on could follow A out.)
  //     The budget holds C together with A but not with B: freeing A alone leaves it one byte short.
  assert.ok(t.pageBytes[B] < t.pageBytes[C]);
  cache = L.createStreamingCache(t, { budgetBytes: baseBytes + t.pageBytes[C] + t.pageBytes[A] - 1 });
  settle(cache, t, [...base, A, B]);
  before = cache.residency();
  r = frame(cache, [...base, B], [[C, 5]]);
  assert.deepEqual([r.summary.loaded, r.summary.denied, r.summary.evicted], [0, 1, 0]);
  assert.ok(sameArray(before, cache.residency()), 'a denied request evicted something');
  assert.ok(cache.isResident(A));
  // (3) with B free as well, both go and C fits
  r = frame(cache, base, [[C, 5]]);
  assert.deepEqual([r.summary.loaded, r.summary.denied, r.summary.evicted], [1, 0, 2]);
  assert.deepEqual([cache.isResident(A), cache.isResident(B), cache.isResident(C)], [false, false, true]);
  assert.ok(cache.checkInvariants());
});

test('requests are served by priority, then by page id, and maxLoadsPerFrame defers the rest', () => {
  const t = tableOf('terrainLarge');
  const { A, B, base, baseBytes } = threePages(t);
  // room for one of the two
  const budget = baseBytes + Math.max(t.pageBytes[A], t.pageBytes[B]);
  let cache = L.createStreamingCache(t, { budgetBytes: budget });
  settle(cache, t, base);
  let r = frame(cache, base, [[A, 1], [B, 7]]).summary;
  assert.deepEqual([r.requested, r.loaded, r.denied], [2, 1, 1]);
  assert.deepEqual([cache.isResident(A), cache.isResident(B)], [false, true]);
  cache = L.createStreamingCache(t, { budgetBytes: budget });
  settle(cache, t, base);
  frame(cache, base, [[Math.max(A, B), 3], [Math.min(A, B), 3]]);
  assert.deepEqual([cache.isResident(Math.min(A, B)), cache.isResident(Math.max(A, B))], [true, false]);
  // a repeated request keeps the highest priority and counts as one miss
  cache = L.createStreamingCache(t, { budgetBytes: budget });
  settle(cache, t, base);
  const misses = cache.stats().misses;
  r = frame(cache, base, [[A, 1], [B, 2], [A, 9], [A, 0]]);
  assert.deepEqual(r.statuses.map((x) => x.status), ['QUEUED', 'QUEUED', 'QUEUED', 'QUEUED']);
  assert.equal(r.summary.requested, 2);
  assert.equal(cache.stats().misses, misses + 2);
  assert.deepEqual([cache.isResident(A), cache.isResident(B)], [true, false]);
  // one load per frame: the others are deferred, not denied, and come in over the next frames
  cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes });
  settle(cache, t, base);
  const limited = L.createStreamingCache(t, { budgetBytes: t.totalBytes, maxLoadsPerFrame: 1 });
  for (let guard = 0; guard < 200 && !base.every((p) => limited.isResident(p)); guard++) {
    limited.beginFrame();
    for (const p of base) if (!limited.isResident(p) && parentsOf(t, p).every((q) => limited.isResident(q))) limited.request(p, 1);
    assert.ok(limited.endFrame().loaded <= 1);
  }
  assert.ok(base.every((p) => limited.isResident(p)));
  const C = threePages(t).C;
  r = frame(limited, [], [[A, 1], [B, 3], [C, 2]]).summary;
  assert.deepEqual([r.requested, r.loaded, r.deferred, r.denied], [3, 1, 2, 0]);
  assert.deepEqual([limited.isResident(A), limited.isResident(B), limited.isResident(C)], [false, true, false], 'the highest priority goes first');
  assert.equal(limited.stats().deferred >= 2, true);
  r = frame(limited, [], [[A, 1], [C, 2]]).summary;
  assert.deepEqual([r.loaded, r.deferred, limited.isResident(C)], [1, 1, true]);
});

test('abnormal requests are rejected and counted, and never change what is resident', () => {
  const t = tableOf('terrain');
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes });
  const P = t.pageCount, first = Array.from({ length: P - 1 }, (_, p) => p).find((p) => parentsOf(t, p).every((q) => q === t.rootPage));
  cache.beginFrame();
  const before = cache.residency();
  for (const id of [-1, P, P + 1, 1.5, NaN, Infinity, -Infinity, 2 ** 32, '0', null, undefined, {}, [], true, 1n]) {
    assert.deepEqual(cache.request(id, 1), { status: 'REJECTED', reason: 'R_PAGE_RANGE' }, String(id));
  }
  for (const pr of [NaN, -1, Infinity, -Infinity, '1', null, {}, 1n]) {
    assert.deepEqual(cache.request(first, pr), { status: 'REJECTED', reason: 'R_PRIORITY' }, String(pr));
  }
  assert.deepEqual(cache.request(t.rootPage, 1), { status: 'RESIDENT', reason: '' });
  assert.equal(cache.reportUse([-1, P, 2.5, 'x', null, t.rootPage]), 1);
  for (const junk of [undefined, null, 5, 'pages', {}, new Set([1]), new DataView(new ArrayBuffer(8)), { length: 1, 0: 0 }]) {
    throwsGeo(() => cache.reportUse(junk), L.ErrorCode.BAD_REQUEST, 'R_LIST');
  }
  // lists are read as own data elements: a getter is refused without being called, a `get` trap is never
  // asked, and a container that throws while it is inspected is refused as a whole
  let called = 0;
  const withGetter = [t.rootPage, 0];
  Object.defineProperty(withGetter, 1, { get() { called++; return t.rootPage; }, enumerable: true });
  throwsGeo(() => cache.reportUse(withGetter), L.ErrorCode.BAD_REQUEST, 'R_LIST');
  const getTrap = new Proxy([t.rootPage, t.rootPage], { get(target, key) { called++; return target[key]; } });
  assert.equal(cache.reportUse(getTrap), 2);
  assert.equal(called, 0, 'no getter and no get trap may run');
  const hostile = new Proxy([0, 1], { getOwnPropertyDescriptor() { throw new Error('boom'); } });
  throwsGeo(() => cache.reportUse(hostile), L.ErrorCode.BAD_REQUEST, 'R_LIST');
  class Liar extends Uint32Array { get length() { called++; return 1e9; } }
  assert.equal(cache.reportUse(new Liar([t.rootPage])), 1);
  assert.equal(called, 0, 'the length of a typed array is read with the intrinsic getter');
  assert.equal(cache.reportUse(new Uint32Array([t.rootPage, t.rootPage])), 2);
  const r = cache.endFrame();
  assert.deepEqual([r.requested, r.loaded], [0, 0]);
  assert.ok(sameArray(before, cache.residency()));
  const s = cache.stats();
  assert.equal(s.rejections.R_PAGE_RANGE, 15 + 5);
  assert.equal(s.rejections.R_PRIORITY, 8);
  assert.equal(s.rejectedRequests, 28);
  assert.equal(s.misses, 0);
  assert.ok(Object.isFrozen(s) && Object.isFrozen(s.rejections));
  // a page larger than what is left beside the pinned root page can never fit
  const tiny = L.createStreamingCache(t, { budgetBytes: t.pageBytes[t.rootPage] + t.pageBytes[first] - 1 });
  tiny.beginFrame();
  assert.deepEqual(tiny.request(first, 1), { status: 'REJECTED', reason: 'R_NEVER_FITS' });
  tiny.endFrame();
  assert.deepEqual(residentList(tiny), [t.rootPage]);
});

test('the frame protocol is enforced', () => {
  const t = tableOf('terrain');
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes });
  const order = (fn) => throwsGeo(fn, L.ErrorCode.BAD_REQUEST, 'R_FRAME_ORDER');
  order(() => cache.request(0, 1));
  order(() => cache.reportUse([0]));
  order(() => cache.endFrame());
  cache.beginFrame();
  order(() => cache.beginFrame());
  assert.equal(cache.frame, 1);
  cache.endFrame();
  order(() => cache.endFrame());
  cache.beginFrame();
  assert.equal(cache.frame, 2);
  cache.endFrame();
  assert.equal(cache.stats().frames, 2);
});

test('residency() and pageData() hand out copies', () => {
  const t = tableOf('terrain');
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => L.encodePage(t, p) });
  const a = cache.residency();
  a.fill(1);
  assert.deepEqual(residentList(cache), [t.rootPage]);
  const buf = new Uint8Array(t.pageCount + 3).fill(7);
  assert.equal(cache.residency(buf), buf);
  assert.deepEqual(Array.from(buf.subarray(0, t.pageCount)).flatMap((x, p) => (x ? [p] : [])), [t.rootPage]);
  for (const bad of [new Uint8Array(t.pageCount - 1), new Uint32Array(t.pageCount), [], null, 'x']) throwsGeo(() => cache.residency(bad), L.ErrorCode.BAD_ARGUMENT, 'A_RESIDENCY');
  const d = cache.pageData(t.rootPage);
  assert.ok(sameArray(d, L.encodePage(t, t.rootPage)));
  d.fill(0);
  assert.ok(sameArray(cache.pageData(t.rootPage), L.encodePage(t, t.rootPage)));
  assert.equal(cache.pageData(0), null);
  assert.equal(cache.pageData(-1), null);
  assert.equal(cache.pageData('0'), null);
  assert.equal(L.createStreamingCache(t, { budgetBytes: t.totalBytes }).pageData(t.rootPage), null);
  for (const junk of [-1, t.pageCount, 0.5, '0', null, undefined]) assert.equal(cache.isResident(junk), false);
});

test('an untrusted loader cannot put bad bytes into the cache', () => {
  const t = tableOf('terrain');
  const { A: p0, B: p1, base } = threePages(t);
  const baseBytes = sum(t, ancestors(t, [p0, p1]));
  const good = (p) => L.encodePage(t, p);
  const refix = (bytes) => { new DataView(bytes.buffer).setUint32(20, crc32(bytes, 24, bytes.length, crc32(bytes, 0, 20)), true); return bytes; };
  const cases = [
    ['L_THROW', () => { throw new Error('disk on fire'); }],
    ['L_TYPE', () => null],
    ['L_TYPE', () => 'bytes'],
    ['L_TYPE', (p) => Array.from(good(p))],
    ['L_TYPE', (p) => new Uint16Array(good(p).buffer)],
    ['L_TYPE', (p) => { const s = new Uint8Array(new SharedArrayBuffer(t.pageBytes[p])); s.set(good(p)); return s; }],
    ['L_SIZE', (p) => good(p).subarray(4)],
    ['L_SIZE', (p) => { const b = new Uint8Array(t.pageBytes[p] + 4); b.set(good(p)); return b; }],
    ['L_P_CHECKSUM', (p) => { const b = good(p); b[b.length - 5] ^= 0x10; return b; }],
    ['L_P_MAGIC', (p) => { const b = good(p); b[0] ^= 1; return refix(b); }],
    ['L_WRONG_PAGE', (p) => { const b = good(p); new DataView(b.buffer).setUint32(8, p + 1, true); return refix(b); }],
  ];
  for (const [expected, bad] of cases) {
    const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => (p === p0 ? bad(p) : good(p)) });
    settle(cache, t, base);
    const r = frame(cache, [], [[p0, 2], [p1, 1]]).summary;
    assert.deepEqual([r.loaded, r.failed, r.denied], [1, 1, 0], expected);
    assert.deepEqual([cache.isResident(p0), cache.isResident(p1)], [false, true], expected);
    assert.equal(cache.stats().rejections[expected], 1, expected);
    assert.equal(cache.stats().loadFailures, 1);
    assert.ok(cache.checkInvariants());
    // the same page can be asked for again later
    assert.equal(frame(cache, [], [[p0, 1]]).summary.failed, 1);
  }
  // a failing root page fails the creation of the cache
  throwsGeo(() => L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: () => new Uint8Array(3) }), L.ErrorCode.BAD_PAGE, 'L_SIZE');
  throwsGeo(() => L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: () => { throw new Error('x'); } }), L.ErrorCode.BAD_PAGE, 'L_THROW');
  // the loader keeps a reference to what it returned and scribbles on it afterwards
  let leaked = null;
  const cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => { const b = good(p); if (p === p0) leaked = b; return b; } });
  settle(cache, t, base);
  frame(cache, [], [[p0, 1]]);
  leaked.fill(0xff);
  assert.ok(sameArray(cache.pageData(p0), good(p0)));
  // What a failed load costs depends on the policy. Tight budget: the load of p1 needs p0 evicted.
  const tightBudget = baseBytes + Math.max(t.pageBytes[p0], t.pageBytes[p1]);
  // (a) evictBeforeLoad: false - the copy is checked before anything is given up: a failed load costs
  //     nothing, but resident bytes plus the incoming copy went over the budget for a moment
  const tight = L.createStreamingCache(t, { budgetBytes: tightBudget, evictBeforeLoad: false, loader: (p) => (p === p1 ? null : good(p)) });
  settle(tight, t, ancestors(t, [p0, p1]));
  frame(tight, [], [[p0, 1]]);
  assert.ok(tight.isResident(p0));
  const before = tight.residency();
  const r = frame(tight, ancestors(t, [p0, p1]), [[p1, 1]]).summary;
  assert.deepEqual([r.failed, r.evicted, tight.isResident(p0)], [1, 0, true]);
  assert.ok(sameArray(before, tight.residency()));
  let s = tight.stats();
  assert.deepEqual([s.evictBeforeLoad, s.evictedForFailedLoad, s.peakHeldBytes], [false, 0, baseBytes + t.pageBytes[p0] + t.pageBytes[p1]]);
  assert.ok(s.peakHeldBytes > tightBudget && s.peakResidentBytes <= tightBudget, 'only the incoming copy is over the budget');
  assert.deepEqual(s.lastLoadFailure, { page: p1, reason: 'L_TYPE', frame: tight.frame });
  // (b) the default - room is made first: held bytes never exceed the budget, and the failed load has
  //     cost the page that was evicted for it (everything else is as before, and the cache is consistent)
  const strict = L.createStreamingCache(t, { budgetBytes: tightBudget, loader: (p) => (p === p1 ? null : good(p)) });
  settle(strict, t, ancestors(t, [p0, p1]));
  frame(strict, [], [[p0, 1]]);
  const beforeStrict = strict.residency();
  const rs = frame(strict, ancestors(t, [p0, p1]), [[p1, 1]]).summary;
  assert.deepEqual([rs.failed, rs.loaded, rs.evicted, strict.isResident(p0), strict.isResident(p1)], [1, 0, 1, false, false]);
  beforeStrict[p0] = 0;
  assert.ok(sameArray(beforeStrict, strict.residency()), 'nothing but the planned victim is gone');
  s = strict.stats();
  assert.deepEqual([s.evictBeforeLoad, s.evictedForFailedLoad, s.loadFailures], [true, 1, 1]);
  assert.ok(s.peakHeldBytes <= tightBudget, 'held bytes stay within the budget');
  assert.ok(strict.checkInvariants());
  // asking again needs no further eviction: the room is already there
  assert.deepEqual(((x) => [x.failed, x.evicted])(frame(strict, ancestors(t, [p0, p1]), [[p1, 1]]).summary), [1, 0]);
  assert.equal(strict.stats().evictedForFailedLoad, 1);
  // ... and with a working loader both policies end in the same state
  for (const evictBeforeLoad of [true, false]) {
    const tightOk = L.createStreamingCache(t, { budgetBytes: tightBudget, evictBeforeLoad, loader: good });
    settle(tightOk, t, ancestors(t, [p0, p1]));
    frame(tightOk, [], [[p0, 1]]);
    const r2 = frame(tightOk, ancestors(t, [p0, p1]), [[p1, 1]]).summary;
    assert.deepEqual([r2.loaded, r2.evicted, tightOk.isResident(p0), tightOk.isResident(p1)], [1, 1, false, true]);
    assert.equal(tightOk.stats().peakHeldBytes <= tightBudget, evictBeforeLoad);
    assert.equal(tightOk.stats().lastLoadFailure, null);
  }
  // an answer of the wrong size is refused before it is copied (a 64 MiB answer costs no 64 MiB copy)
  const big = new Uint8Array(64 << 20);
  const huge = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => (p === p0 ? big : good(p)) });
  settle(huge, t, base);
  assert.equal(frame(huge, [], [[p0, 1]]).summary.failed, 1);
  assert.equal(huge.stats().rejections.L_SIZE, 1);
  // verifyLoads: false only checks the size
  const loose = L.createStreamingCache(t, { budgetBytes: t.totalBytes, verifyLoads: false, loader: (p) => new Uint8Array(t.pageBytes[p]) });
  settle(loose, t, base);
  assert.equal(frame(loose, [], [[p0, 1]]).summary.loaded, 1);
  throwsGeo(() => L.createStreamingCache(t, { budgetBytes: t.totalBytes, verifyLoads: false, loader: () => new Uint8Array(1) }), L.ErrorCode.BAD_PAGE, 'L_SIZE');
});

test('a loader that calls back into the cache is refused', () => {
  const t = tableOf('terrain');
  const { A: p0, B: p1, base } = threePages(t);
  let cache = null, armed = false;
  const seen = [];
  const attempt = (fn) => { try { fn(); seen.push('no error'); } catch (e) { seen.push(e instanceof L.GeoError ? e.reason : 'other'); } };
  const loader = (p) => {
    if (armed && p === p0) {
      attempt(() => cache.endFrame());
      attempt(() => cache.beginFrame());
      attempt(() => cache.request(p1, 5));
      attempt(() => cache.reportUse([p1]));
      // reading is allowed and sees the state before this load
      seen.push(cache.isResident(p0), cache.stats().residentPages);
    }
    return L.encodePage(t, p);
  };
  cache = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader });
  settle(cache, t, base);
  armed = true;
  const r = frame(cache, [], [[p0, 1]]).summary;
  assert.deepEqual(seen, ['R_REENTRANT', 'R_REENTRANT', 'R_REENTRANT', 'R_REENTRANT', false, base.length]);
  assert.deepEqual([r.loaded, r.failed], [1, 0]);
  assert.ok(cache.isResident(p0) && !cache.isResident(p1));
  assert.ok(cache.checkInvariants());
  // and a loader that lets the error escape just fails that load
  let cache2 = null, armed2 = false;
  cache2 = L.createStreamingCache(t, { budgetBytes: t.totalBytes, loader: (p) => { if (armed2) cache2.endFrame(); return L.encodePage(t, p); } });
  settle(cache2, t, base);
  armed2 = true;
  const r2 = frame(cache2, [], [[p0, 1]]).summary;
  assert.deepEqual([r2.loaded, r2.failed, cache2.stats().rejections.L_THROW], [0, 1, 1]);
  assert.ok(cache2.checkInvariants());
  cache2.beginFrame();
  cache2.endFrame();
});

test('createStreamingCache rejects bad arguments', () => {
  const t = tableOf('terrain');
  const bad = (fn, code, reason) => throwsGeo(fn, code, reason);
  bad(() => L.createStreamingCache({ ...t }, { budgetBytes: 1e9 }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  bad(() => L.createStreamingCache(fixture('terrain').hierarchy, { budgetBytes: 1e9 }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  bad(() => L.createStreamingCache(t, { budgetBytes: 1e9, loader: 5 }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  bad(() => L.createStreamingCache(t, { budgetBytes: -1 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.createStreamingCache(t, { budgetBytes: 1.5e6 + 0.5 }), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER');
  bad(() => L.createStreamingCache(t, { budgetBytes: NaN }), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER');
  bad(() => L.createStreamingCache(t, { budgetBytes: '1000000' }), L.ErrorCode.BAD_ARGUMENT, 'A_NOT_INTEGER');
  bad(() => L.createStreamingCache(t, { budgetBytes: 1e9, maxLoadsPerFrame: 0 }), L.ErrorCode.BAD_ARGUMENT, 'A_RANGE');
  bad(() => L.createStreamingCache(t, { budgetBytes: 1e9, verifyLoads: 1 }), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  bad(() => L.createStreamingCache(t, { budgetBytes: 1e9, budget: 5 }), L.ErrorCode.BAD_ARGUMENT, 'A_UNKNOWN_KEY');
  bad(() => L.createStreamingCache(t, 5), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  assert.equal(L.isStreamingCache({}), false);
  assert.equal(L.isStreamingCache(null), false);
});

// ---- random runs against the reference model ---------------------------------------------------------
function randomRun(t, budget, seed, frames, withLoader, evictBeforeLoad = true) {
  const cache = L.createStreamingCache(t, withLoader ? { budgetBytes: budget, evictBeforeLoad, loader: (p) => L.encodePage(t, p) } : { budgetBytes: budget, evictBeforeLoad });
  let largestPage = 0;
  for (let p = 0; p < t.pageCount; p++) largestPage = Math.max(largestPage, t.pageBytes[p]);
  const model = new ModelCache(t, budget);
  const rng = L.makeRng(seed);
  const P = t.pageCount;
  const seenReasons = new Set();
  let cascades = 0, deniedFrames = 0, evictFrames = 0, maxEvictedInFrame = 0;
  for (let f = 0; f < frames; f++) {
    const before = cache.residency();
    const useProb = [0.05, 0.3, 0.6, 0.95][rng.int(4)];
    const use = [];
    for (const p of model.residentSet()) if (rng.float() < useProb) use.push(p);
    if (rng.float() < 0.2) use.push(rng.int(P));
    if (rng.float() < 0.1) use.push([-1, P, 0.5, NaN][rng.int(4)]);
    cache.beginFrame(); model.beginFrame();
    cache.reportUse(use); model.reportUse(use);
    const loadable = [];
    for (let p = 0; p < P; p++) if (!model.isResident(p) && model.parents(p).every((q) => model.isResident(q))) loadable.push(p);
    const k = rng.int(7);
    for (let i = 0; i < k; i++) {
      let page = loadable.length > 0 && rng.float() < 0.75 ? loadable[rng.int(loadable.length)] : rng.int(P);
      let priority = rng.float() < 0.7 ? rng.int(4) : rng.float() * 10;
      const roll = rng.float();
      if (roll < 0.04) page = [-1, P, 1.5, NaN, '1'][rng.int(5)];
      else if (roll < 0.08) priority = [-1, NaN, Infinity, '2'][rng.int(4)];
      const a = cache.request(page, priority), b = model.request(page, priority);
      assert.equal(a.status, b, `frame ${f}: request(${String(page)}, ${String(priority)})`);
      if (a.status === 'REJECTED') seenReasons.add(a.reason);
    }
    const r = cache.endFrame();
    model.endFrame();
    assert.deepEqual(residentList(cache), model.residentSet(), `frame ${f}: resident pages differ from the model`);
    assert.ok(r.residentBytes <= budget, `frame ${f}: over budget`);
    assert.equal(r.residentBytes, model.bytes());
    cache.checkInvariants();
    const s = cache.stats();
    assert.deepEqual([s.hits, s.misses, s.loads, s.evictions, s.deniedOverBudget, s.rejectedRequests],
      [model.counters.hits, model.counters.misses, model.counters.loads, model.counters.evictions, model.counters.deniedOverBudget, model.counters.rejectedRequests], `frame ${f}: counters`);
    assert.equal(s.bytesLoaded - s.bytesEvicted, s.residentBytes);
    assert.ok(s.peakResidentBytes <= budget);
    // held = resident + the page being loaded: within the budget when room is made first, and never more
    // than one page over it otherwise
    if (evictBeforeLoad) assert.ok(s.peakHeldBytes <= budget, `frame ${f}: held bytes over the budget`);
    else assert.ok(s.peakHeldBytes <= budget + largestPage, `frame ${f}: held bytes more than one page over the budget`);
    assert.ok(s.peakHeldBytes >= s.peakResidentBytes);
    // what the frame did, seen from outside
    const after = cache.residency();
    const gone = [];
    for (let p = 0; p < P; p++) {
      if (before[p] === 1 && after[p] === 0) gone.push(p);
      if (after[p] === 1) for (const q of parentsOf(t, p)) assert.equal(after[q], 1, `frame ${f}: page ${p} resident without page ${q}`);
    }
    assert.equal(gone.length, r.evicted);
    for (const p of gone) assert.ok(!use.includes(p), `frame ${f}: a page in use was evicted`);
    if (gone.some((p) => parentsOf(t, p).some((q) => gone.includes(q)))) cascades++;
    if (r.denied > 0) deniedFrames++;
    if (r.evicted > 0) evictFrames++;
    maxEvictedInFrame = Math.max(maxEvictedInFrame, r.evicted);
    if (withLoader && f % 16 === 0) for (const p of model.residentSet()) assert.ok(sameArray(cache.pageData(p), L.encodePage(t, p)));
  }
  return { stats: cache.stats(), cascades, deniedFrames, evictFrames, maxEvictedInFrame, seenReasons };
}

test('random frames: the cache matches the reference model at every step', (tt) => {
  const totals = { frames: 0, loads: 0, evictions: 0, denied: 0, cascades: 0, hits: 0, overBudgetWhenFetchingFirst: 0 };
  const reasons = new Set();
  const runs = [
    ['terrain', 0.35, 11, 400, true], ['terrain', 0.6, 12, 300, true], ['building', 0.2, 13, 400, true],
    ['building', 0.5, 14, 300, false], ['terrainLarge', 0.1, 15, 500, false], ['terrainLarge', 0.3, 16, 500, false],
    ['terrainLarge', 0.04, 17, 300, false], ['terrain', 1, 18, 150, false], ['terrain', 0, 19, 80, false], ['building', 0.02, 20, 200, false],
  ];
  for (const [name, fraction, seed, frames, withLoader] of runs) {
    const t = tableOf(name);
    const budget = Math.max(t.pageBytes[t.rootPage], Math.floor(t.totalBytes * fraction));
    const r = randomRun(t, budget, seed, frames, withLoader);
    totals.frames += frames; totals.loads += r.stats.loads; totals.evictions += r.stats.evictions;
    totals.denied += r.stats.deniedOverBudget; totals.cascades += r.cascades; totals.hits += r.stats.hits;
    for (const x of r.seenReasons) reasons.add(x);
    tt.diagnostic(`${name} budget=${(fraction * 100).toFixed(0)}% frames=${frames} loads=${r.stats.loads} evictions=${r.stats.evictions} denied=${r.stats.deniedOverBudget} hits=${r.stats.hits} cascadeFrames=${r.cascades} maxEvictedInOneFrame=${r.maxEvictedInFrame} peak=${r.stats.peakResidentBytes}/${budget}`);
    if (fraction === 1) assert.equal(r.stats.evictions, 0, 'nothing is evicted when everything fits');
    // the other policy: same pages, same counters (the loader never fails here); only the held peak differs
    const other = randomRun(t, budget, seed, frames, withLoader, false).stats;
    const { peakHeldBytes: heldStrict, evictBeforeLoad: e1, ...restStrict } = r.stats;
    const { peakHeldBytes: heldLoose, evictBeforeLoad: e2, ...restLoose } = other;
    assert.deepEqual(restLoose, restStrict, `${name}: the two load policies disagree`);
    assert.deepEqual([e1, e2], [true, false]);
    assert.ok(heldStrict <= budget && heldLoose >= heldStrict);
    if (heldLoose > budget) totals.overBudgetWhenFetchingFirst++;
    tt.diagnostic(`  held peak: evictBeforeLoad=true ${heldStrict}/${budget}, evictBeforeLoad=false ${heldLoose}/${budget}${heldLoose > budget ? ' (over the budget by ' + (heldLoose - budget) + ' bytes)' : ''}`);
  }
  // the run must really have exercised the paths it is meant to check
  assert.ok(totals.loads > 500 && totals.evictions > 300 && totals.denied > 20 && totals.hits > 1000, JSON.stringify(totals));
  assert.ok(totals.cascades > 0, 'no frame evicted a page together with a page it depended on');
  assert.ok(totals.overBudgetWhenFetchingFirst > 0, 'fetch-first never went over the budget: the two policies were not told apart');
  for (const x of ['R_PAGE_RANGE', 'R_PRIORITY', 'R_PARENT_NOT_RESIDENT', 'R_NEVER_FITS']) assert.ok(reasons.has(x), `${x} never happened`);
});

test('the same sequence of frames gives the same cache state', () => {
  const t = tableOf('building');
  const budget = Math.floor(t.totalBytes * 0.3);
  const a = randomRun(t, budget, 5, 200, false).stats, b = randomRun(t, budget, 5, 200, false).stats;
  assert.deepEqual(a, b);
  const c = randomRun(t, budget, 6, 200, false).stats;
  assert.notDeepEqual(a, c);
});
