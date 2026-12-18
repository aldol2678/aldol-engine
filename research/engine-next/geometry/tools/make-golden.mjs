// Prints the pinned digests used by the self tests (tests/fixtures/golden.json).
// Usage: node tools/make-golden.mjs > tests/fixtures/golden.json
// The values only say "this is what the author machine produced". A different platform that produces
// other digests has found a determinism difference worth reporting; it has not found a wrong answer.
import * as L from '../src/index.mjs';
import { MESH_MAKERS } from '../tests/fixtures/meshes.mjs';
import { meshDigest, hierarchyDigest } from '../tests/fixtures/digest.mjs';

const out = { note: 'recorded by tools/make-golden.mjs on the author machine; little-endian host', meshes: {}, hierarchies: {}, rngFirst4: [] };
for (const name of Object.keys(MESH_MAKERS)) {
  const mesh = MESH_MAKERS[name]();
  out.meshes[name] = meshDigest(mesh);
  out.hierarchies[name] = hierarchyDigest(L.buildHierarchy(mesh));
}
const rng = L.makeRng(2678);
for (let i = 0; i < 4; i++) out.rngFirst4.push(rng.u32());
process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
