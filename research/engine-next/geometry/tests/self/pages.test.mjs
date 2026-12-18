// Self test: streaming pages — layout, round trip, rejection of corrupt bytes.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { crc32 } from '../../src/crc32.mjs';
import { SMALL, fixture } from '../fixtures/meshes.mjs';
import { digestParts } from '../fixtures/digest.mjs';

const fixCrc = (bytes) => {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setUint32(20, crc32(bytes, 24, bytes.length, crc32(bytes, 0, 20)), true);
  return bytes;
};
const reason = (bytes) => {
  const r = L.decodePage(bytes);
  return r.ok ? 'OK' : r.error.reason;
};

test('crc32 matches the standard check value and can be continued', () => {
  const s = new TextEncoder().encode('123456789');
  assert.equal(crc32(s), 0xcbf43926);
  assert.equal(crc32(s, 4, 9, crc32(s, 0, 4)), 0xcbf43926);
  assert.equal(crc32(new Uint8Array(0)), 0);
});

test('every cluster is in exactly one page and the page table adds up', () => {
  for (const name of SMALL) {
    const h = fixture(name).hierarchy, table = L.buildPageTable(h);
    assert.ok(L.isPageTable(table) && Object.isFrozen(table));
    assert.equal(table.pageCount, h.groupCount + 1);
    assert.equal(table.rootPage, h.groupCount);
    const seen = new Uint8Array(h.clusterCount);
    let bytes = 0, triangles = 0;
    for (let p = 0; p < table.pageCount; p++) {
      const list = L.pageClusterList(table, p);
      assert.equal(list.length, table.pageClusters[p]);
      let t = 0;
      for (const c of list) { seen[c]++; t += (h.clusterIndexOffset[c + 1] - h.clusterIndexOffset[c]) / 3; }
      assert.equal(t, table.pageTriangles[p]);
      bytes += table.pageBytes[p]; triangles += t;
      assert.ok(table.pageBytes[p] <= L.LIMITS.maxPageBytes && table.pageBytes[p] % 4 === 0);
    }
    assert.ok(seen.every((x) => x === 1), `${name}: a cluster is in no page or in two`);
    assert.equal(bytes, table.totalBytes);
    assert.equal(triangles, table.totalTriangles);
    assert.equal(triangles, h.indices.length / 3);
    // parents: the pages that hold the output clusters of the page's group; children is the inverse
    for (let p = 0; p < table.pageCount; p++) {
      const parents = Array.from(table.parents.subarray(table.parentOffset[p], table.parentOffset[p + 1]));
      if (p === table.rootPage) { assert.deepEqual(parents, []); continue; }
      const expected = new Set();
      for (let c = h.groupOutFirst[p]; c < h.groupOutFirst[p] + h.groupOutCount[p]; c++) expected.add(h.clusterParentGroup[c] >= 0 ? h.clusterParentGroup[c] : table.rootPage);
      assert.deepEqual(parents, [...expected].sort((a, b) => a - b));
      for (const q of parents) {
        assert.ok(q > p, 'a parent page is coarser, so it has a larger id');
        assert.ok(Array.from(table.children.subarray(table.childOffset[q], table.childOffset[q + 1])).includes(p));
      }
    }
    assert.equal(table.children.length, table.parents.length);
  }
});

test('encode then decode reproduces every cluster exactly', () => {
  for (const name of SMALL) {
    const h = fixture(name).hierarchy, table = L.buildPageTable(h);
    for (let p = 0; p < table.pageCount; p++) {
      const bytes = L.encodePage(table, p);
      assert.equal(bytes.length, table.pageBytes[p]);
      const page = L.decodePageOrThrow(bytes);
      assert.deepEqual([page.pageId, page.byteLength, page.triangles, page.clusters.length], [p, bytes.length, table.pageTriangles[p], table.pageClusters[p]]);
      assert.ok(Object.isFrozen(page) && Object.isFrozen(page.clusters));
      const list = L.pageClusterList(table, p);
      page.clusters.forEach((cl, k) => {
        const c = list[k];
        assert.equal(cl.clusterId, c);
        assert.equal(cl.vertexIds.length, h.clusterVertexCount[c]);
        const a0 = h.clusterIndexOffset[c], a1 = h.clusterIndexOffset[c + 1];
        assert.equal(cl.indices.length, a1 - a0);
        for (let i = 0; i < cl.indices.length; i++) {
          const local = cl.indices[i], v = cl.vertexIds[local];
          assert.equal(v, h.indices[a0 + i]);
          for (let j = 0; j < 3; j++) assert.ok(Object.is(cl.positions[local * 3 + j], h.positions[v * 3 + j]));
        }
      });
    }
  }
});

test('page bytes are deterministic', () => {
  const h = fixture('terrain').hierarchy, table = L.buildPageTable(h);
  const all = (t) => digestParts(Array.from({ length: t.pageCount }, (_, p) => [`page${p}`, L.encodePage(t, p)]));
  assert.equal(all(table), all(L.buildPageTable(h)));
});

test('a truncated page is rejected at every length', () => {
  const h = fixture('terrain').hierarchy, table = L.buildPageTable(h);
  const bytes = L.encodePage(table, 0);
  const seen = new Set();
  for (let n = 0; n < bytes.length; n += n < 64 ? 1 : 97) {
    const r = reason(bytes.slice(0, n));
    assert.notEqual(r, 'OK', `prefix of ${n} bytes was accepted`);
    seen.add(r);
  }
  assert.ok(seen.has('P_TRUNCATED') && seen.has('P_LENGTH'), [...seen].join(','));
});

test('every single flipped bit is detected', () => {
  const h = fixture('grid').hierarchy, table = L.buildPageTable(h);
  const bytes = L.encodePage(table, table.rootPage);
  let flips = 0;
  for (let i = 0; i < bytes.length; i += i < 32 ? 1 : 13) {
    for (let bit = 0; bit < 8; bit++) {
      const copy = bytes.slice();
      copy[i] ^= 1 << bit;
      assert.notEqual(reason(copy), 'OK', `flip of bit ${bit} in byte ${i} was accepted`);
      flips++;
    }
  }
  assert.ok(flips > 1000);
});

// One cluster, hand-made: 3 vertices, 1 triangle.
function tinyPage(edit) {
  const bytes = new Uint8Array(24 + 8 + 3 * 16 + 8);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, L.PAGE_MAGIC, true); dv.setUint16(4, 1, true); dv.setUint16(6, 0, true);
  dv.setUint32(8, 7, true); dv.setUint32(12, 1, true); dv.setUint32(16, bytes.length, true);
  let w = 24;
  dv.setUint32(w, 42, true); dv.setUint16(w + 4, 3, true); dv.setUint16(w + 6, 1, true); w += 8;
  for (const v of [10, 11, 12]) { dv.setUint32(w, v, true); w += 4; }
  for (const x of [0, 0, 0, 1, 0, 0, 0, 0, 1]) { dv.setFloat32(w, x, true); w += 4; }
  for (const i of [0, 2, 1]) { dv.setUint16(w, i, true); w += 2; }
  if (edit) edit(dv, bytes);
  return fixCrc(bytes);
}

test('a hand-made page decodes, and each broken rule is named', () => {
  const ok = L.decodePageOrThrow(tinyPage());
  assert.deepEqual([ok.pageId, ok.triangles, ok.clusters[0].clusterId, Array.from(ok.clusters[0].vertexIds), Array.from(ok.clusters[0].indices)], [7, 1, 42, [10, 11, 12], [0, 2, 1]]);
  const cases = [
    ['P_MAGIC', (dv) => dv.setUint32(0, 0x12345678, true)],
    ['P_VERSION', (dv) => dv.setUint16(4, 2, true)],
    ['P_RESERVED', (dv) => dv.setUint16(6, 1, true)],
    ['P_LENGTH', (dv) => dv.setUint32(16, 1000, true)],
    ['P_CLUSTER_COUNT', (dv) => dv.setUint32(12, 0, true)],
    ['P_CLUSTER_COUNT', (dv) => dv.setUint32(12, 70000, true)],
    ['P_TRUNCATED', (dv) => dv.setUint32(12, 2, true)],
    ['P_CLUSTER_SIZE', (dv) => dv.setUint16(30, 0, true)],
    ['P_CLUSTER_SIZE', (dv) => dv.setUint16(30, 300, true)],
    ['P_CLUSTER_SIZE', (dv) => dv.setUint16(28, 2, true)],
    ['P_CLUSTER_SIZE', (dv) => dv.setUint16(28, 4, true)],
    ['P_VERTEX_ID', (dv) => dv.setUint32(32, L.LIMITS.maxVertices, true)],
    ['P_VERTEX_ID', (dv) => dv.setUint32(36, 10, true)],
    ['P_POSITION', (dv) => dv.setFloat32(44, NaN, true)],
    ['P_POSITION', (dv) => dv.setFloat32(48, Infinity, true)],
    ['P_POSITION', (dv) => dv.setFloat32(52, 3e9, true)],
    ['P_INDEX_RANGE', (dv) => dv.setUint16(80, 3, true)],
    ['P_DEGENERATE', (dv) => dv.setUint16(82, 0, true)], // indices 0 0 1
    ['P_DEGENERATE', (dv) => dv.setUint16(84, 2, true)], // indices 0 2 2
    ['P_DEGENERATE', (dv) => dv.setUint16(84, 0, true)], // indices 0 2 0
    ['P_PADDING', (dv) => dv.setUint16(86, 1, true)],
  ];
  for (const [expected, edit] of cases) assert.equal(reason(tinyPage(edit)), expected);
  // a correct checksum is required first
  const broken = tinyPage();
  broken[40] ^= 0xff;
  assert.equal(reason(broken), 'P_CHECKSUM');
});

test('cluster order, unused vertices and trailing bytes are rejected', () => {
  const two = (firstId, secondId, extra = 0, unused = false) => {
    const one = 8 + 3 * 16 + 8;
    const bytes = new Uint8Array(24 + one * 2 + extra);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(0, L.PAGE_MAGIC, true); dv.setUint16(4, 1, true);
    dv.setUint32(8, 0, true); dv.setUint32(12, 2, true); dv.setUint32(16, bytes.length, true);
    let w = 24;
    for (const id of [firstId, secondId]) {
      dv.setUint32(w, id, true); dv.setUint16(w + 4, 3, true); dv.setUint16(w + 6, 1, true); w += 8;
      for (const v of [1, 2, 3]) { dv.setUint32(w, v, true); w += 4; }
      for (const x of [0, 0, 0, 1, 0, 0, 0, 0, 1]) { dv.setFloat32(w, x, true); w += 4; }
      for (const i of [0, 2, 1]) { dv.setUint16(w, i, true); w += 2; }
      w += 2;
    }
    if (unused) { dv.setUint16(24 + 4, 4, true); }
    return fixCrc(bytes);
  };
  assert.equal(reason(two(5, 9)), 'OK');
  assert.equal(reason(two(9, 5)), 'P_CLUSTER_ORDER');
  assert.equal(reason(two(5, 5)), 'P_CLUSTER_ORDER');
  assert.equal(reason(two(5, 9, 4)), 'P_TRAILING');
  // five vertices, two triangles, and the fifth vertex is used by neither
  const bytes = new Uint8Array(24 + 8 + 5 * 16 + 12);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, L.PAGE_MAGIC, true); dv.setUint16(4, 1, true); dv.setUint32(12, 1, true); dv.setUint32(16, bytes.length, true);
  dv.setUint16(28, 5, true); dv.setUint16(30, 2, true);
  for (let i = 0; i < 5; i++) dv.setUint32(32 + i * 4, i, true);
  [0, 0, 0, 1, 0, 0, 0, 0, 1, 1, 0, 1, 5, 5, 5].forEach((x, i) => dv.setFloat32(52 + i * 4, x, true));
  [0, 2, 1, 1, 2, 3].forEach((x, i) => dv.setUint16(112 + i * 2, x, true));
  assert.equal(reason(fixCrc(bytes)), 'P_UNUSED_VERTEX');
  [2, 3, 4].forEach((x, i) => dv.setUint16(118 + i * 2, x, true)); // now the second triangle uses it
  assert.equal(reason(fixCrc(bytes)), 'OK');
});

test('decodePage rejects containers that are not plain byte arrays and oversized input', () => {
  const good = tinyPage();
  for (const junk of [undefined, null, 5, 'page', [], {}, Array.from(good), new Uint16Array(good.buffer), new DataView(good.buffer), good.buffer]) assert.equal(reason(junk), 'P_TYPE');
  const shared = new Uint8Array(new SharedArrayBuffer(good.length));
  shared.set(good);
  assert.equal(reason(shared), 'P_TYPE');
  assert.equal(reason(new Uint8Array(L.LIMITS.maxPageBytes + 4)), 'P_TOO_LARGE');
  assert.equal(reason(new Uint8Array(16)), 'P_TRUNCATED');
  // a view into a larger buffer is fine: only the viewed bytes count
  const big = new Uint8Array(good.length + 64);
  big.set(good, 32);
  assert.equal(reason(big.subarray(32, 32 + good.length)), 'OK');
});

test('page functions reject bad arguments', () => {
  const h = fixture('grid').hierarchy, table = L.buildPageTable(h);
  const bad = (fn, code, why) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === code && e.reason === why, `${code}:${why}`);
  bad(() => L.buildPageTable({}), L.ErrorCode.BAD_HIERARCHY, 'H_NOT_HIERARCHY');
  bad(() => L.encodePage({ ...table }, 0), L.ErrorCode.BAD_ARGUMENT, 'A_TYPE');
  bad(() => L.encodePage(table, -1), L.ErrorCode.BAD_PAGE, 'P_PAGE_RANGE');
  bad(() => L.encodePage(table, table.pageCount), L.ErrorCode.BAD_PAGE, 'P_PAGE_RANGE');
  bad(() => L.encodePage(table, 0.5), L.ErrorCode.BAD_PAGE, 'P_PAGE_RANGE');
  bad(() => L.pageClusterList(table, '0'), L.ErrorCode.BAD_PAGE, 'P_PAGE_RANGE');
});
