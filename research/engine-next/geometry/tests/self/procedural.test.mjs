// Self test: fixed-seed procedural meshes (no external assets).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as L from '../../src/index.mjs';
import { meshDigest } from '../fixtures/digest.mjs';
import { MESH_MAKERS } from '../fixtures/meshes.mjs';

const golden = JSON.parse(readFileSync(new URL('../fixtures/golden.json', import.meta.url), 'utf8'));

test('grid and terrain have the expected size and border', () => {
  for (const [nx, nz] of [[1, 1], [3, 5], [32, 32], [100, 7]]) {
    for (const make of [L.makeGrid, L.makeTerrain]) {
      const mesh = make({ nx, nz });
      const r = L.validateMesh(mesh);
      assert.equal(r.ok, true);
      assert.equal(mesh.triangleCount, 2 * nx * nz);
      assert.equal(mesh.vertexCount, (nx + 1) * (nz + 1));
      assert.equal(r.value.borderEdges, 2 * (nx + nz));
      assert.equal(r.value.unreferencedVertices, 0);
    }
  }
});

test('the grid is exactly flat and the terrain is not', () => {
  const grid = L.makeGrid({ nx: 8, nz: 8 });
  for (let v = 0; v < grid.vertexCount; v++) assert.equal(grid.positions[v * 3 + 1], 0);
  const terrain = L.makeTerrain({ nx: 8, nz: 8 });
  let varies = false;
  for (let v = 1; v < terrain.vertexCount; v++) if (terrain.positions[v * 3 + 1] !== terrain.positions[1]) varies = true;
  assert.ok(varies);
});

test('sphere and building are closed 2-manifolds of genus 0', () => {
  for (const mesh of [L.makeSphere({ n: 1 }), L.makeSphere({ n: 7 }), L.makeSphere({ n: 12, roughness: 0.3 }), L.makeBuilding({ seed: 1, bays: 2, floors: 3 }), L.makeBuilding({ seed: 99 })]) {
    const r = L.validateMesh(mesh);
    assert.equal(r.ok, true, r.ok ? '' : r.error.message);
    assert.equal(r.value.closed, true);
    assert.equal(r.value.unreferencedVertices, 0);
    assert.equal(mesh.vertexCount - r.value.edges + mesh.triangleCount, 2);
  }
  assert.equal(L.makeSphere({ n: 7 }).triangleCount, 12 * 7 * 7);
});

test('sphere vertices are on the sphere', () => {
  const mesh = L.makeSphere({ n: 9, radius: 50 });
  for (let v = 0; v < mesh.vertexCount; v++) {
    const r = Math.hypot(mesh.positions[v * 3], mesh.positions[v * 3 + 1], mesh.positions[v * 3 + 2]);
    assert.ok(Math.abs(r - 50) < 1e-4, `vertex ${v} at radius ${r}`);
  }
});

test('the same options give byte-identical meshes and other seeds give other meshes', () => {
  for (const name of Object.keys(MESH_MAKERS)) assert.equal(meshDigest(MESH_MAKERS[name]()), meshDigest(MESH_MAKERS[name]()), name);
  assert.notEqual(meshDigest(L.makeTerrain({ nx: 16, nz: 16, seed: 1 })), meshDigest(L.makeTerrain({ nx: 16, nz: 16, seed: 2 })));
  assert.notEqual(meshDigest(L.makeBuilding({ seed: 1 })), meshDigest(L.makeBuilding({ seed: 2 })));
  assert.notEqual(meshDigest(L.makeSphere({ n: 8, roughness: 0.2, seed: 1 })), meshDigest(L.makeSphere({ n: 8, roughness: 0.2, seed: 2 })));
});

test('mesh digests match the pinned values (recorded on the author machine)', () => {
  for (const name of Object.keys(MESH_MAKERS)) assert.equal(meshDigest(MESH_MAKERS[name]()), golden.meshes[name], name);
});

test('the lab PRNG is deterministic and stays in range', () => {
  const a = L.makeRng(2678), b = L.makeRng(2678), c = L.makeRng(2679);
  const sa = [], sb = [], sc = [];
  for (let i = 0; i < 1000; i++) { sa.push(a.u32()); sb.push(b.u32()); sc.push(c.u32()); }
  assert.deepEqual(sa, sb);
  assert.notDeepEqual(sa, sc);
  assert.ok(sa.every((x) => Number.isInteger(x) && x >= 0 && x <= 0xffffffff));
  const r = L.makeRng(5);
  for (let i = 0; i < 10000; i++) {
    const f = r.float();
    assert.ok(f >= 0 && f < 1);
    const k = r.int(7);
    assert.ok(Number.isInteger(k) && k >= 0 && k < 7);
  }
  assert.deepEqual(sa.slice(0, 4), golden.rngFirst4);
});

test('generators reject bad options', () => {
  const bad = (fn, reason) => assert.throws(fn, (e) => e instanceof L.GeoError && e.code === L.ErrorCode.BAD_ARGUMENT && (reason === undefined || e.reason === reason));
  bad(() => L.makeGrid({ nx: 0 }), 'A_RANGE');
  bad(() => L.makeGrid({ nx: 2.5 }), 'A_NOT_INTEGER');
  bad(() => L.makeGrid({ nx: 1e9 }), 'A_RANGE');
  bad(() => L.makeTerrain({ amplitude: NaN }), 'A_NONFINITE');
  bad(() => L.makeTerrain({ seed: -1 }), 'A_RANGE');
  bad(() => L.makeSphere({ n: 4, radius: 0 }), 'A_RANGE');
  bad(() => L.makeSphere({ roughness: 0.9 }), 'A_RANGE');
  bad(() => L.makeBuilding({ segmentsPerBay: 1 }), 'A_RANGE');
  bad(() => L.makeBuilding({ windows: 3 }), 'A_UNKNOWN_KEY');
  bad(() => L.makeRng(1.5), 'A_SEED');
  bad(() => L.makeRng(-1), 'A_SEED');
});
