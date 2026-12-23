// 단일 HTML 만들기:  node build.mjs          → render-fast-lab.html
//                    node build.mjs --check  → 다시 만들어 커밋된 파일과 같은지만 확인
// render-cost/lab/build.mjs와 같은 방식이다. PR #14 엔진은 이 저장소의 지금 소스(../renderer/src, ../m0.2a-s/src)를 그대로 묶는다. esbuild는 버전을 고정해 npx로 쓴다.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { brotliDecompressSync } from 'node:zlib';
import path from 'node:path';

const LAB = path.dirname(fileURLToPath(import.meta.url));
const NEXT = path.join(LAB, '..'), COST = path.join(LAB, '../render-cost/lab');
const OUT = path.join(LAB, 'render-fast-lab.html');
const ESBUILD = 'esbuild@0.25.12';
const BEFORE = '7c88929c3be185396b40745c21ddc6c9af74ec3b';
// 화면에 보이는 PR #14 엔진의 커밋. 묶는 파일이 이 커밋의 것과 다르면 만들지 않는다
const ENGINE = '0963117c7287a298afb35f3d556a5741b1ec7841';
const GAME = 'a3b11f8195a270f4a2cac8fe88ea13b7f3b6cbbc';
// 고친 엔진 가운데 이 페이지에 들어가는 파일
export const AFTER_FILES = ['renderer/src/frame.mjs', 'renderer/src/backend.mjs', 'renderer/src/host.mjs', 'renderer/src/resources.mjs', 'renderer/src/errors.mjs', 'renderer/src/capabilities.mjs',
  'm0.2a-s/src/webgl2-driver.mjs', 'm0.2a-s/src/mesh-arena.mjs', 'm0.2a-s/src/shapes.mjs', 'm0.2a-s/src/mat4.mjs'];

const FAST_FILES = ['pose-stream', 'packed-scene', 'shaders', 'r-fast', 'r-three-fast', 'sim', 'app'].map((f) => `render-fast/src/${f}.mjs`);

const sha = (b) => createHash('sha256').update(b).digest('hex');
const read = (f) => readFileSync(path.join(LAB, f));
const cost = (f) => readFileSync(path.join(COST, f));
const wasm = cost('data/house.wasm');
const trace = brotliDecompressSync(cost('data/collapse.json.br')).toString();
if (JSON.parse(trace).meta.wasmSha256 !== sha(wasm)) throw new Error('기록이 이 house.wasm에서 나온 것이 아니다');
const digest = (list) => sha(list.map((f) => sha(readFileSync(path.join(NEXT, f)))).join('\n')).slice(0, 10);
for (const f of AFTER_FILES) if (!execFileSync('git', ['show', `${ENGINE}:research/engine-next/${f}`], { cwd: LAB, maxBuffer: 1 << 26 }).equals(readFileSync(path.join(NEXT, f)))) throw new Error(`${f}가 ${ENGINE}의 것과 다르다`);
const after = digest(AFTER_FILES), fast = digest(FAST_FILES);
const three = cost('data/three.r186.js').toString();
const core = cost('data/wasm-core.js').toString();
const page = read('src/page.html').toString();
const app = execFileSync('npx', ['--yes', ESBUILD, 'src/app.mjs', '--bundle', '--format=iife', '--target=es2022', '--charset=utf8', '--legal-comments=inline', '--log-level=warning'], { cwd: LAB, maxBuffer: 1 << 26 }).toString();
const safe = (s) => s.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
const id = sha(app + three + core + trace + sha(wasm) + page).slice(0, 10);
const tag = (attrs, s) => `<script${attrs}>${s}</script>\n`;
const buf = Buffer.from(page.replace('<!--DATA-->', () =>
  `<!--\n이 파일에 들어 있는 것\n- three.js r186: Copyright 2010-2026 Three.js Authors, MIT License (전문은 아래 코드의 표기와 https://github.com/mrdoob/three.js/blob/master/LICENSE)\n- 《마법사 샌드박스》 물리 코어와 붕괴 기록: https://github.com/aldol2678/wizard-sandbox\n- 알돌엔진 research/engine-next 일부(고치기 전 ${BEFORE}, PR #14 ${ENGINE} ${after}, 시제품 ${fast}):\n\n${cost('before/LICENSE')}\n-->\n`
  + tag(' type="application/json" id="lab-meta"', JSON.stringify({ game: GAME, before: BEFORE, engine: ENGINE, after, fast, id, wasm: sha(wasm), three: 'r186' }))
  + tag(' type="application/json" id="lab-trace"', safe(trace)) + tag(' type="text/plain" id="lab-wasm"', wasm.toString('base64'))
  + tag('', safe(three)) + tag('', safe(core)) + tag('', safe(app))));

if (process.argv.includes('--check')) {
  const same = existsSync(OUT) && buf.equals(readFileSync(OUT));
  console.log(`${same ? '같음' : '다름'} ${sha(buf)}`);
  process.exit(same ? 0 : 1);
}
writeFileSync(OUT, buf);
console.log(`render-fast-lab.html ${buf.length} B\nSHA-256 ${sha(buf)}\nPR #14 엔진 ${ENGINE.slice(0, 7)} (소스 ${after}) · 시제품 ${fast} · 빌드 ${id}`);
