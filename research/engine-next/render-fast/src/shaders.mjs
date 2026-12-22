// 시제품의 셰이더. 조명 식은 지금 엔진과 같다. E와 C3가 같은 글자를 쓴다. `#version 300 es`는 쓰는 쪽이 붙인다.
import { FS } from '../../render-cost/lab/src/scene.mjs';
import { TEX_WIDTH } from './pose-stream.mjs';
const body = FS.slice(FS.indexOf('vec3 toLin'));
const LIT = `vec3 toLin(vec3 c) { return pow(c, vec3(2.2)); }
vec3 lit(vec3 n, vec3 c) {
  float hemi = 0.5 + 0.5 * n.y;
  vec3 ambient = mix(toLin(vec3(0.227, 0.373, 0.227)), vec3(1.0), hemi) * 0.55;
  vec3 sun = toLin(vec3(1.0, 0.949, 0.8)) * 0.85 * max(dot(n, uSunDir), 0.0);
  return pow(toLin(c) * (ambient + sun), vec3(1.0 / 2.2));
}`;
/** flat: 조명을 면마다 한 번만(정점 셰이더에서) 계산한다. 면이 평평한 메시에만 쓸 수 있다 */
export const vertexShader = (flat) => `precision highp float;
precision highp int;
precision highp sampler2D;
layout(location=0) in vec3 position; // 이름은 three.js가 찾는 이름에 맞춘다
layout(location=1) in vec3 normal;
layout(location=2) in vec4 color;
layout(location=3) in uint piece;
uniform mat4 uViewProj;
uniform mat4 uView;
uniform sampler2D uPoses;
${flat ? 'uniform vec3 uSunDir;\nflat out vec3 vLit;' : 'out vec3 vNormal;\nout vec3 vColor;\nout vec3 vEmissive;'}
out float vDepth;
vec3 rotQ(vec3 p, vec4 q) { return p + 2.0 * cross(q.xyz, cross(q.xyz, p) + q.w * p); }
${flat ? LIT : ''}
void main() {
  int i = int(piece);
  ivec2 at = ivec2(i % ${TEX_WIDTH / 2} * 2, i / ${TEX_WIDTH / 2});
  vec4 q = texelFetch(uPoses, at + ivec2(1, 0), 0);
  vec4 world = vec4(rotQ(position, q) + texelFetch(uPoses, at, 0).xyz, 1.0);
  gl_Position = uViewProj * world;
  vDepth = -(uView * world).z;
  vec3 n = rotQ(normalize(normal), q);
  ${flat ? `vLit = lit(normalize(n), color.rgb);` : `vNormal = n; vColor = color.rgb; vEmissive = vec3(0.0);`}
}`;
export const fragmentShader = (flat) => flat ? `precision highp float;
flat in vec3 vLit;
in float vDepth;
uniform vec3 uFogColor;
uniform vec2 uFog;
out vec4 outColor;
void main() { outColor = vec4(mix(vLit, uFogColor, clamp((vDepth - uFog.x) / (uFog.y - uFog.x), 0.0, 1.0)), 1.0); }`
  : `precision highp float;\nin vec3 vNormal;\nin vec3 vColor;\nin vec3 vEmissive;\nin float vDepth;\nuniform vec3 uFogColor;\nuniform vec2 uFog;\nuniform vec3 uSunDir;\nout vec4 outColor;\n${body}`;
