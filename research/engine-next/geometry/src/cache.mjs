// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — streaming page cache with a byte budget.
//
// Per frame:  beginFrame()  ->  reportUse(pages in use)  ->  request(page, priority) ...  ->  endFrame()
// endFrame() loads requested pages, most urgent first, while the budget allows. When a page does not fit,
// the least recently used page that is not in use this frame and that no resident page depends on is
// evicted first. Evictions are planned before anything is changed, so a page that cannot be made to fit
// is denied without side effects: selection keeps drawing the parent level of detail, which is always
// resident because a page is only ever loaded after, and evicted before, the pages it depends on.
// The root page is pinned. Nothing here reads a clock: "time" is the frame counter.
// The loader is untrusted: what it returns is copied and checked before it is admitted, a throw is a failed
// load, and a loader that calls back into the frame methods of this cache gets E_BAD_REQUEST R_REENTRANT.
//
// What the budget covers. The ledger counts page bytes: the resident pages plus the page being loaded
// while its copy is checked ("held" bytes). With evictBeforeLoad (the default) the pages that have to go
// are evicted before the loader is asked, so held bytes never exceed budgetBytes; the price is that a load
// that then fails has already cost those pages. With evictBeforeLoad: false the copy is fetched and
// checked first and a failed load costs nothing, but held bytes exceed the budget by up to that one page
// until the evictions are applied. peakHeldBytes reports which of the two actually happened.
// Not in the ledger: the loader's own buffer, the decoder's temporary objects and object overhead.
import { ErrorCode, fail, readOptions, intOption, boolOption, cleanTypedArray, typedArrayLength, listLength, readList } from './errors.mjs';
import { isPageTable, decodePage } from './pages.mjs';

export const RequestStatus = Object.freeze({ QUEUED: 'QUEUED', RESIDENT: 'RESIDENT', REJECTED: 'REJECTED' });
const caches = new WeakSet();
export const isStreamingCache = (value) => typeof value === 'object' && value !== null && caches.has(value);
const MAX_REQUESTS_PER_FRAME = 1 << 20;

export function createStreamingCache(table, options) {
  if (!isPageTable(table)) fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', 'expected a page table made by buildPageTable()');
  const o = readOptions(options, ['budgetBytes', 'loader', 'maxLoadsPerFrame', 'verifyLoads', 'evictBeforeLoad'], 'createStreamingCache options');
  const budget = intOption(o, 'budgetBytes', Number.MAX_SAFE_INTEGER, 0, Number.MAX_SAFE_INTEGER);
  const maxLoads = intOption(o, 'maxLoadsPerFrame', MAX_REQUESTS_PER_FRAME, 1, MAX_REQUESTS_PER_FRAME);
  const verifyLoads = boolOption(o, 'verifyLoads', true);
  const evictBeforeLoad = boolOption(o, 'evictBeforeLoad', true);
  const loader = o.loader === undefined ? null : o.loader;
  if (loader !== null && typeof loader !== 'function') fail(ErrorCode.BAD_ARGUMENT, 'A_TYPE', 'loader must be a function (pageId) => Uint8Array');
  if (budget < table.pageBytes[table.rootPage]) fail(ErrorCode.BAD_ARGUMENT, 'A_BUDGET', 'budgetBytes is smaller than the pinned root page');
  return new StreamingCache(table, budget, loader, maxLoads, verifyLoads, evictBeforeLoad);
}

class StreamingCache {
  #t; #P; #root; #budget; #loader; #maxLoads; #verify; #evictFirst;
  #resident; #data; #lastUsed; #prev; #next; #head = -1; #tail = -1; #residentChildren;
  #reqStamp; #reqPriority; #reqList = []; #frame = 0; #inFrame = false; #loading = false;
  #plan; #planMark; #planDec; #planDecMark; #planStamp = 0;
  #bytes = 0; #triangles = 0; #pages = 0; #peakBytes = 0; #peakHeld = 0; #lastFailure = null;
  #c = { frames: 0, hits: 0, misses: 0, loads: 0, bytesLoaded: 0, evictions: 0, bytesEvicted: 0, deniedOverBudget: 0, deferred: 0, rejectedRequests: 0, loadFailures: 0, evictedForFailedLoad: 0 };
  #rejections = Object.create(null);

  constructor(table, budget, loader, maxLoads, verify, evictFirst) {
    const P = table.pageCount;
    this.#t = table; this.#P = P; this.#root = table.rootPage; this.#budget = budget;
    this.#loader = loader; this.#maxLoads = maxLoads; this.#verify = verify; this.#evictFirst = evictFirst;
    this.#resident = new Uint8Array(P);
    this.#data = loader === null ? null : new Array(P).fill(null);
    this.#lastUsed = new Float64Array(P).fill(-1);
    this.#prev = new Int32Array(P).fill(-1);
    this.#next = new Int32Array(P).fill(-1);
    this.#residentChildren = new Uint32Array(P);
    this.#reqStamp = new Float64Array(P).fill(-1);
    this.#reqPriority = new Float64Array(P);
    this.#plan = new Uint32Array(P);
    this.#planMark = new Uint32Array(P);
    this.#planDec = new Uint32Array(P);
    this.#planDecMark = new Uint32Array(P);
    Object.freeze(this);
    caches.add(this);
    const bytes = this.#obtain(this.#root);
    if (typeof bytes === 'string') fail(ErrorCode.BAD_PAGE, bytes, 'the root page could not be loaded');
    this.#admit(this.#root, bytes);
  }

  get table() { return this.#t; }
  get budgetBytes() { return this.#budget; }
  get frame() { return this.#frame; }
  // One flag per page; the first groupCount entries are what select() takes as `residency`. Always a copy:
  // pass a Uint8Array of at least pageCount entries to reuse it, or nothing to get a new one.
  residency(out) {
    if (out === undefined) return this.#resident.slice();
    const view = cleanTypedArray(out, Uint8Array, () => fail(ErrorCode.BAD_ARGUMENT, 'A_RESIDENCY', 'expected a plain Uint8Array with one entry per page'));
    if (view.length < this.#P) fail(ErrorCode.BAD_ARGUMENT, 'A_RESIDENCY', 'expected a Uint8Array with one entry per page');
    view.set(this.#resident);
    return out;
  }

  isResident(page) {
    return Number.isInteger(page) && page >= 0 && page < this.#P && this.#resident[page] === 1;
  }

  // A copy of the bytes of a resident page (null when the cache only does accounting, or the page is not resident).
  pageData(page) {
    return this.#data !== null && this.isResident(page) ? this.#data[page].slice() : null;
  }

  beginFrame() {
    if (this.#loading) fail(ErrorCode.BAD_REQUEST, 'R_REENTRANT', 'the cache cannot be driven from inside its own loader');
    if (this.#inFrame) fail(ErrorCode.BAD_REQUEST, 'R_FRAME_ORDER', 'beginFrame() called twice without endFrame()');
    this.#inFrame = true;
    this.#frame++;
    this.#c.frames++;
    this.#reqList.length = 0;
    this.#touch(this.#root);
  }

  // Marks pages as used this frame. Resident pages count as hits; non-resident ones are ignored here
  // (a page that is needed but missing is reported through request()). Returns the number of hits.
  reportUse(pages) {
    this.#needFrame();
    let hits = 0;
    const list = this.#idList(pages);
    const count = this.#idCount;
    for (let i = 0; i < count; i++) {
      const p = list[i];
      if (!this.#validId(p)) { this.#reject('R_PAGE_RANGE'); continue; }
      if (this.#resident[p] === 1) { this.#touch(p); hits++; }
    }
    this.#c.hits += hits;
    return hits;
  }

  // Asks for a page that selection wanted but found missing. Returns { status, reason }.
  request(page, priority = 0) {
    this.#needFrame();
    if (!this.#validId(page)) return this.#reject('R_PAGE_RANGE');
    if (typeof priority !== 'number' || !Number.isFinite(priority) || priority < 0) return this.#reject('R_PRIORITY');
    if (this.#resident[page] === 1) return STATUS_RESIDENT;
    const t = this.#t;
    for (let k = t.parentOffset[page]; k < t.parentOffset[page + 1]; k++) if (this.#resident[t.parents[k]] === 0) return this.#reject('R_PARENT_NOT_RESIDENT');
    if (t.pageBytes[page] > this.#budget - t.pageBytes[this.#root]) return this.#reject('R_NEVER_FITS');
    if (this.#reqStamp[page] === this.#frame) {
      if (priority > this.#reqPriority[page]) this.#reqPriority[page] = priority;
      return STATUS_QUEUED;
    }
    if (this.#reqList.length >= MAX_REQUESTS_PER_FRAME) return this.#reject('R_QUEUE_FULL');
    this.#reqStamp[page] = this.#frame;
    this.#reqPriority[page] = priority;
    this.#reqList.push(page);
    this.#c.misses++;
    return STATUS_QUEUED;
  }

  // Loads what was requested this frame. Returns a frozen summary of the frame.
  endFrame() {
    this.#needFrame();
    const t = this.#t, pr = this.#reqPriority, frame = this.#frame;
    const list = this.#reqList.slice().sort((a, b) => (pr[b] - pr[a]) || (a - b));
    let loaded = 0, denied = 0, deferred = 0, failed = 0, evicted = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (this.#resident[p] === 1) continue;
      if (loaded >= this.#maxLoads) { deferred++; continue; }
      // a parent may have been evicted earlier in this very loop
      let parentsOk = true;
      for (let k = t.parentOffset[p]; k < t.parentOffset[p + 1]; k++) if (this.#resident[t.parents[k]] === 0) parentsOk = false;
      if (!parentsOk) { denied++; continue; }
      const planned = this.#planEviction(frame, p, t.pageBytes[p]);
      if (planned < 0) { denied++; continue; }
      if (this.#evictFirst) {
        // make room first: resident bytes plus the incoming copy never exceed the budget
        for (let k = 0; k < planned; k++) this.#evict(this.#plan[k]);
        evicted += planned;
      }
      const bytes = this.#obtain(p);
      if (typeof bytes === 'string') {
        failed++;
        this.#rejections[bytes] = (this.#rejections[bytes] || 0) + 1;
        this.#lastFailure = Object.freeze({ page: p, reason: bytes, frame });
        if (this.#evictFirst) this.#c.evictedForFailedLoad += planned;
        continue;
      }
      if (!this.#evictFirst) {
        // the copy was fetched and checked before anything was given up for it
        for (let k = 0; k < planned; k++) this.#evict(this.#plan[k]);
        evicted += planned;
      }
      this.#admit(p, bytes);
      loaded++;
    }
    this.#c.deniedOverBudget += denied;
    this.#c.deferred += deferred;
    this.#c.loadFailures += failed;
    this.#inFrame = false;
    this.#reqList.length = 0;
    return Object.freeze({ frame, requested: list.length, loaded, denied, deferred, failed, evicted, residentBytes: this.#bytes, residentPages: this.#pages, residentTriangles: this.#triangles });
  }

  stats() {
    return Object.freeze({ ...this.#c, rejections: Object.freeze({ ...this.#rejections }), budgetBytes: this.#budget, residentBytes: this.#bytes, residentPages: this.#pages, residentTriangles: this.#triangles, peakResidentBytes: this.#peakBytes, peakHeldBytes: this.#peakHeld, evictBeforeLoad: this.#evictFirst, lastLoadFailure: this.#lastFailure, pinnedBytes: this.#t.pageBytes[this.#root] });
  }

  // Re-derives the bookkeeping from scratch and throws E_INTERNAL when it disagrees. For tests.
  checkInvariants() {
    const t = this.#t;
    let bytes = 0, tris = 0, pages = 0;
    const kids = new Uint32Array(this.#P);
    for (let p = 0; p < this.#P; p++) {
      if (this.#resident[p] !== 1) continue;
      bytes += t.pageBytes[p]; tris += t.pageTriangles[p]; pages++;
      for (let k = t.parentOffset[p]; k < t.parentOffset[p + 1]; k++) {
        if (this.#resident[t.parents[k]] !== 1) fail(ErrorCode.INTERNAL, 'CACHE_CLOSURE', `page ${p} is resident without its parent page ${t.parents[k]}`);
        kids[t.parents[k]]++;
      }
    }
    if (bytes !== this.#bytes || tris !== this.#triangles || pages !== this.#pages) fail(ErrorCode.INTERNAL, 'CACHE_ACCOUNTING', 'resident totals are out of sync');
    if (bytes > this.#budget) fail(ErrorCode.INTERNAL, 'CACHE_BUDGET', 'resident bytes exceed the budget');
    if (this.#resident[this.#root] !== 1) fail(ErrorCode.INTERNAL, 'CACHE_ROOT', 'the root page is not resident');
    for (let p = 0; p < this.#P; p++) if (kids[p] !== this.#residentChildren[p]) fail(ErrorCode.INTERNAL, 'CACHE_CHILDREN', 'resident child counts are out of sync');
    let n = 0, last = Infinity;
    for (let p = this.#head; p !== -1; p = this.#next[p]) {
      if (this.#resident[p] !== 1 || this.#lastUsed[p] > last) fail(ErrorCode.INTERNAL, 'CACHE_LRU', 'the LRU list is out of order');
      last = this.#lastUsed[p];
      if (++n > this.#P) fail(ErrorCode.INTERNAL, 'CACHE_LRU', 'the LRU list has a cycle');
    }
    if (n !== pages) fail(ErrorCode.INTERNAL, 'CACHE_LRU', 'the LRU list does not hold every resident page');
    return true;
  }

  // ---- internals --------------------------------------------------------------------------------------
  #needFrame() {
    if (this.#loading) fail(ErrorCode.BAD_REQUEST, 'R_REENTRANT', 'the cache cannot be driven from inside its own loader');
    if (!this.#inFrame) fail(ErrorCode.BAD_REQUEST, 'R_FRAME_ORDER', 'call beginFrame() first');
  }

  #validId(p) {
    return typeof p === 'number' && Number.isInteger(p) && p >= 0 && p < this.#P;
  }

  // A typed array is read in place (its elements cannot be getters; its length is read with the intrinsic
  // getter). A plain array is copied element by element as own data properties, so an element that is a
  // getter is refused without being called and a hostile container can only fail here, never half-way
  // through a frame. Sets #idCount to the number of ids.
  #idCount = 0;
  #idList(pages) {
    let n = typedArrayLength(pages);
    if (n >= 0) {
      if (n > MAX_REQUESTS_PER_FRAME) fail(ErrorCode.BAD_REQUEST, 'R_LIST', 'too many page ids in one call');
      this.#idCount = n;
      return pages;
    }
    n = listLength(pages);
    if (n < 0 || n > MAX_REQUESTS_PER_FRAME) fail(ErrorCode.BAD_REQUEST, 'R_LIST', 'expected an array of page ids');
    const copy = readList(pages, n);
    if (copy === null) fail(ErrorCode.BAD_REQUEST, 'R_LIST', 'page ids must be plain elements (no accessors)');
    this.#idCount = n;
    return copy;
  }

  #reject(reason) {
    this.#c.rejectedRequests++;
    this.#rejections[reason] = (this.#rejections[reason] || 0) + 1;
    return Object.freeze({ status: RequestStatus.REJECTED, reason });
  }

  #unlink(p) {
    const a = this.#prev[p], b = this.#next[p];
    if (a !== -1) this.#next[a] = b; else this.#head = b;
    if (b !== -1) this.#prev[b] = a; else this.#tail = a;
    this.#prev[p] = this.#next[p] = -1;
  }

  #touch(p) {
    if (this.#resident[p] !== 1) return;
    if (this.#head !== p) {
      this.#unlink(p);
      this.#next[p] = this.#head;
      if (this.#head !== -1) this.#prev[this.#head] = p;
      this.#head = p;
      if (this.#tail === -1) this.#tail = p;
    }
    this.#lastUsed[p] = this.#frame;
  }

  // Picks the pages to evict so that `size` more bytes fit: repeatedly the least recently used page that is
  // not pinned, not used this frame, has no resident dependant left and is not a page `forPage` depends on.
  // Writes them to #plan and returns how many (0 when nothing has to go), or -1 when it cannot be done.
  // Nothing is changed here.
  #planEviction(frame, forPage, size) {
    let need = this.#bytes + size - this.#budget;
    if (need <= 0) return 0;
    if (this.#planStamp >= 0xfffffff0) { this.#planMark.fill(0); this.#planDecMark.fill(0); this.#planStamp = 0; }
    const stamp = ++this.#planStamp;
    const t = this.#t, mark = this.#planMark, dec = this.#planDec, decMark = this.#planDecMark, plan = this.#plan;
    let n = 0;
    while (need > 0) {
      let victim = -1;
      for (let p = this.#tail; p !== -1; p = this.#prev[p]) {
        if (p === this.#root || this.#lastUsed[p] >= frame || mark[p] === stamp) continue;
        if (this.#residentChildren[p] - (decMark[p] === stamp ? dec[p] : 0) !== 0) continue;
        let needed = false;
        for (let k = t.parentOffset[forPage]; k < t.parentOffset[forPage + 1]; k++) if (t.parents[k] === p) needed = true;
        if (needed) continue;
        victim = p;
        break;
      }
      if (victim < 0) return -1;
      mark[victim] = stamp;
      plan[n++] = victim;
      need -= t.pageBytes[victim];
      for (let k = t.parentOffset[victim]; k < t.parentOffset[victim + 1]; k++) {
        const q = t.parents[k];
        if (decMark[q] !== stamp) { decMark[q] = stamp; dec[q] = 0; }
        dec[q]++;
      }
    }
    return n;
  }

  #evict(p) {
    const t = this.#t;
    this.#unlink(p);
    this.#resident[p] = 0;
    if (this.#data !== null) this.#data[p] = null;
    this.#bytes -= t.pageBytes[p];
    this.#triangles -= t.pageTriangles[p];
    this.#pages--;
    for (let k = t.parentOffset[p]; k < t.parentOffset[p + 1]; k++) this.#residentChildren[t.parents[k]]--;
    this.#c.evictions++;
    this.#c.bytesEvicted += t.pageBytes[p];
  }

  // Asks the loader for the bytes of page p and checks them. Returns a private copy of the bytes (null when
  // the cache only does accounting) or a reason string.
  #obtain(p) {
    const t = this.#t;
    const held = this.#bytes + t.pageBytes[p];
    if (held > this.#peakHeld) this.#peakHeld = held;
    if (this.#loader === null) return null;
    let given;
    this.#loading = true;
    try {
      given = this.#loader(p);
    } catch {
      return 'L_THROW';
    } finally {
      this.#loading = false;
    }
    let view;
    try {
      view = cleanTypedArray(given, Uint8Array, () => { throw new TypeError('not bytes'); });
    } catch {
      return 'L_TYPE';
    }
    if (view.length !== t.pageBytes[p]) return 'L_SIZE'; // checked before copying: a huge answer is not copied
    const bytes = view.slice();
    if (this.#verify) {
      const r = decodePage(bytes);
      if (!r.ok) return `L_${r.error.reason}`;
      if (r.value.pageId !== p || r.value.clusters.length !== t.pageClusters[p] || r.value.triangles !== t.pageTriangles[p]) return 'L_WRONG_PAGE';
    }
    return bytes;
  }

  // Makes page p resident (most recently used).
  #admit(p, bytes) {
    const t = this.#t, size = t.pageBytes[p];
    if (this.#data !== null) this.#data[p] = bytes;
    this.#resident[p] = 1;
    this.#bytes += size;
    this.#triangles += t.pageTriangles[p];
    this.#pages++;
    if (this.#bytes > this.#peakBytes) this.#peakBytes = this.#bytes;
    for (let k = t.parentOffset[p]; k < t.parentOffset[p + 1]; k++) this.#residentChildren[t.parents[k]]++;
    this.#next[p] = this.#head;
    this.#prev[p] = -1;
    if (this.#head !== -1) this.#prev[this.#head] = p;
    this.#head = p;
    if (this.#tail === -1) this.#tail = p;
    this.#lastUsed[p] = this.#frame;
    this.#c.loads++;
    this.#c.bytesLoaded += size;
  }
}

const STATUS_RESIDENT = Object.freeze({ status: RequestStatus.RESIDENT, reason: '' });
const STATUS_QUEUED = Object.freeze({ status: RequestStatus.QUEUED, reason: '' });
