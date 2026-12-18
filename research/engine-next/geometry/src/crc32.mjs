// ALDOL ENGINE NEXT M1.0 GEOMETRY LAB — CRC-32 (IEEE 802.3, reflected). Detects accidental corruption only;
// it is not a signature and says nothing about who produced the bytes.
const TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  TABLE[n] = c >>> 0;
}

// `previous` continues a checksum: crc32(b, 4, 8, crc32(b, 0, 4)) equals crc32(b, 0, 8).
export function crc32(bytes, start = 0, end = bytes.length, previous = 0) {
  let c = (previous ^ 0xffffffff) >>> 0;
  for (let i = start; i < end; i++) c = TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
