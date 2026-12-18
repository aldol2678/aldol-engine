// Self test: leaf clusters and cluster bounds (sphere, box, normal cone).
import test from 'node:test';
import assert from 'node:assert/strict';
import * as L from '../../src/index.mjs';
import { MESH_MAKERS, SMALL, fixture } from '../fixtures/meshes.mjs';

const B = L.BOUNDS_STRIDE;

test('leaf clusters respect the triangle cap and partition the source triangles', () => {
  for (const name of SMALL) {
    const mesh = MESH_MAKERS[name]();
    for (const cap of [8, 32, 128, 256]) {
      const h = L.buildHierarchy(mesh, { maxClusterTriangles: cap });
      const off = h.clusterIndexOffset;
      let total = 0;
      for (let c = 0; c < h.clusterCount; c++) {
        const t = (off[c + 1] - off[c]) / 3;
        assert.ok(t >= 1 && t <= cap, `${name} cap ${cap}: cluster ${c} has ${t} triangles`);
        if (c < h.leafClusterCount) total += t;
      }
      assert.equal(total, mesh.triangleCount);
      assert.ok(h.leafClusterCount >= Math.ceil(mesh.triangleCount / cap));
      // the leaves are the source triangles, each exactly once, vertex order kept
      const seen = new Uint8Array(mesh.triangleCount);
      for (let k = 0; k < mesh.triangleCount; k++) {
        const s = h.leafSourceTriangle[k];
        assert.equal(seen[s], 0);
        seen[s] = 1;
        for (let j = 0; j < 3; j++) assert.equal(h.indices[k * 3 + j], mesh.indices[s * 3 + j]);
      }
    }
  }
});

test('leaf clusters are balanced: no leaf is smaller than half the cap unless the mesh is tiny', () => {
  for (const name of SMALL) {
    const h = fixture(name).hierarchy, off = h.clusterIndexOffset;
    for (let c = 0; c < h.leafClusterCount; c++) assert.ok((off[c + 1] - off[c]) / 3 >= 64, `${name}: leaf ${c} has ${(off[c + 1] - off[c]) / 3} triangles`);
  }
});

test('every cluster bound contains the cluster: sphere, box and normal cone', () => {
  for (const name of SMALL) {
    const h = fixture(name).hierarchy, pos = h.positions, ix = h.indices, off = h.clusterIndexOffset, cb = h.clusterBounds;
    let cones = 0;
    for (let c = 0; c < h.clusterCount; c++) {
      const b = c * B;
      const r = cb[b + 3];
      assert.ok(r > 0 && Number.isFinite(r));
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = off[c]; i < off[c + 1]; i++) {
        const v = ix[i] * 3, x = pos[v], y = pos[v + 1], z = pos[v + 2];
        assert.ok(Math.hypot(x - cb[b], y - cb[b + 1], z - cb[b + 2]) <= r, `${name}: cluster ${c} vertex outside its sphere`);
        minX = Math.min(minX, x); minY = Math.min(minY, y); minZ = Math.min(minZ, z);
        maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); maxZ = Math.max(maxZ, z);
      }
      // the box is tight up to its safety padding
      const pad = 1e-6 * (1 + r);
      for (const [stored, exact, sign] of [[cb[b + 4], minX, -1], [cb[b + 5], minY, -1], [cb[b + 6], minZ, -1], [cb[b + 7], maxX, 1], [cb[b + 8], maxY, 1], [cb[b + 9], maxZ, 1]]) {
        assert.ok(sign * (stored - exact) >= 0, `${name}: cluster ${c} box does not contain the cluster`);
        assert.ok(sign * (stored - exact) <= pad, `${name}: cluster ${c} box is loose`);
      }
      const cutoff = cb[b + 13];
      if (cutoff > 1) { assert.equal(cutoff, L.CONE_DISABLED); continue; }
      cones++;
      const ax = cb[b + 10], ay = cb[b + 11], az = cb[b + 12];
      assert.ok(Math.abs(Math.hypot(ax, ay, az) - 1) < 1e-9);
      assert.ok(cutoff >= 0);
      const minDot = Math.sqrt(Math.max(0, 1 - cutoff * cutoff));
      for (let i = off[c]; i < off[c + 1]; i += 3) {
        const p0 = ix[i] * 3, p1 = ix[i + 1] * 3, p2 = ix[i + 2] * 3;
        const e1 = [pos[p1] - pos[p0], pos[p1 + 1] - pos[p0 + 1], pos[p1 + 2] - pos[p0 + 2]];
        const e2 = [pos[p2] - pos[p0], pos[p2 + 1] - pos[p0 + 1], pos[p2 + 2] - pos[p0 + 2]];
        const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
        const nl = Math.hypot(n[0], n[1], n[2]);
        assert.ok((n[0] * ax + n[1] * ay + n[2] * az) / nl >= minDot - 1e-7, `${name}: cluster ${c} has a normal outside its cone`);
      }
    }
    if (name === 'grid') assert.equal(cones, h.clusterCount);
    assert.ok(cones > 0, `${name}: no cluster has a normal cone`);
  }
});

test('a cluster whose normals span more than a half-space has its cone disabled', () => {
  // a whole small sphere in one cluster
  const h = L.buildHierarchy(L.makeSphere({ n: 2, radius: 5 }));
  assert.equal(h.clusterCount, 1);
  assert.equal(h.clusterBounds[13], L.CONE_DISABLED);
});
