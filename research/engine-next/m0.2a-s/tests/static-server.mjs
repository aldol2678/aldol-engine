// M0.2A-S — local preview server (loopback only, read-only, no dependencies).
// Serves the repository root so that the baseline (games/supuli/) and the candidate
// (research/engine-next/m0.2a-s/supuli/) load the same sim, world and HUD files.
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, sep } from 'node:path';

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.wasm': 'application/wasm', '.png': 'image/png', '.glb': 'model/gltf-binary',
  '.css': 'text/css; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
};

export function startServer(root, port = 0) {
  const base = normalize(root);
  const log = [];
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      let path = normalize(join(base, decodeURIComponent(url.pathname)));
      if (path !== base && !path.startsWith(base + sep)) { res.writeHead(403).end(); log.push([403, url.pathname]); return; }
      const s = await stat(path).catch(() => null);
      if (s && s.isDirectory()) path = join(path, 'index.html');
      const body = await readFile(path);
      res.writeHead(200, { 'content-type': TYPES[extname(path)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(body);
      log.push([200, url.pathname]);
    } catch {
      res.writeHead(404).end();
      log.push([404, req.url]);
    }
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: p } = server.address();
      resolve({ origin: `http://127.0.0.1:${p}`, log, close: () => new Promise((r) => server.close(r)) });
    });
  });
}
