/* SHA-256 (FIPS 180-4), canonical JSON and Merkle roots.
 * Synchronous and dependency-free so the same code runs on the server and in the browser
 * (the ledger explorer re-verifies the chain client-side). Ported from reference/trust-ledger-core.js. */

const K: number[] = [];
const H0: number[] = [];
(() => {
  const isPrime = (x: number) => {
    for (let d = 2; d * d <= x; d++) if (x % d === 0) return false;
    return true;
  };
  let n = 2;
  while (K.length < 64) {
    if (isPrime(n)) {
      if (H0.length < 8) H0.push(((Math.sqrt(n) % 1) * 4294967296) >>> 0);
      K.push(((Math.cbrt(n) % 1) * 4294967296) >>> 0);
    }
    n++;
  }
})();

const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

export function sha256(str: string): string {
  const bytes = new TextEncoder().encode(String(str));
  const l = bytes.length;
  const r = (l + 1) % 64;
  const zeros = r <= 56 ? 56 - r : 120 - r;
  const total = l + 1 + zeros + 8;
  const m = new Uint8Array(total);
  m.set(bytes);
  m[l] = 0x80;
  const dv = new DataView(m.buffer);
  dv.setUint32(total - 8, Math.floor(l / 0x20000000));
  dv.setUint32(total - 4, (l * 8) >>> 0);
  let H = H0.slice();
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const a15 = w[i - 15]!, a2 = w[i - 2]!;
      const s0 = rotr(a15, 7) ^ rotr(a15, 18) ^ (a15 >>> 3);
      const s1 = rotr(a2, 17) ^ rotr(a2, 19) ^ (a2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H as [number, number, number, number, number, number, number, number];
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    H = [a, b, c, d, e, f, g, h].map((x, j) => (H[j]! + x) >>> 0);
  }
  return H.map((x) => x.toString(16).padStart(8, '0')).join('');
}

/** Canonical JSON: sorted keys, undefined fields dropped, so the same content always hashes the same. */
export function canon(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(canon).join(',') + ']';
  const o = v as Record<string, unknown>;
  return (
    '{' +
    Object.keys(o)
      .filter((k) => o[k] !== undefined)
      .sort()
      .map((k) => JSON.stringify(k) + ':' + canon(o[k]))
      .join(',') +
    '}'
  );
}

export const hashOf = (v: unknown) => sha256(canon(v));

/** Merkle root over hex hashes: pairs are hashed together; an odd one out is paired with itself. */
export function merkleRoot(hashes: string[]): string {
  if (!hashes.length) return sha256('');
  let level = hashes.slice();
  while (level.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < level.length; i += 2) next.push(sha256(level[i]! + (level[i + 1] ?? level[i]!)));
    level = next;
  }
  return level[0]!;
}
