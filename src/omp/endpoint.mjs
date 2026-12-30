// Where omp's daemon listens, found without omp: a named pipe on Windows, a socket elsewhere. A port of
// oh-my-pi's crates/natives/src/ipc/endpoint.rs (see NOTICE); xxh64 is written from the public algorithm.

import path from "node:path";

const MASK = (1n << 64n) - 1n;
const P1 = 0x9e3779b185ebca87n;
const P2 = 0xc2b2ae3d27d4eb4fn;
const P3 = 0x165667b19e3779f9n;
const P4 = 0x85ebca77c2b2ae63n;
const P5 = 0x27d4eb2f165667c5n;

const rotl = (x, r) => ((x << r) | (x >> (64n - r))) & MASK;
const round = (acc, lane) => (rotl((acc + lane * P2) & MASK, 31n) * P1) & MASK;

/** xxh64 with seed 0, as 16 hex digits. */
export function xxh64(bytes) {
  const b = Buffer.from(bytes);
  const n = b.length;
  let at = 0;
  let h = P5;
  if (n >= 32) {
    let lanes = [(P1 + P2) & MASK, P2, 0n, (MASK + 1n - P1) & MASK];
    for (; at + 32 <= n; at += 32) lanes = lanes.map((acc, i) => round(acc, b.readBigUInt64LE(at + i * 8)));
    h = (rotl(lanes[0], 1n) + rotl(lanes[1], 7n) + rotl(lanes[2], 12n) + rotl(lanes[3], 18n)) & MASK;
    for (const acc of lanes) h = ((h ^ round(0n, acc)) * P1 + P4) & MASK;
  }
  h = (h + BigInt(n)) & MASK;
  for (; at + 8 <= n; at += 8) h = (rotl(h ^ round(0n, b.readBigUInt64LE(at)), 27n) * P1 + P4) & MASK;
  if (at + 4 <= n) {
    h = (rotl(h ^ ((BigInt(b.readUInt32LE(at)) * P1) & MASK), 23n) * P2 + P3) & MASK;
    at += 4;
  }
  for (; at < n; at++) h = (rotl(h ^ ((BigInt(b[at]) * P5) & MASK), 11n) * P1) & MASK;
  h = ((h ^ (h >> 33n)) * P2) & MASK;
  h = ((h ^ (h >> 29n)) * P3) & MASK;
  return (h ^ (h >> 32n)).toString(16).padStart(16, "0");
}

/** The daemon of the folder `dir`. */
export function endpoint(dir, platform = process.platform, uid = process.geteuid?.()) {
  if (platform === "win32") return `\\\\.\\pipe\\omp-daemon-${xxh64(path.win32.resolve(dir).toLowerCase())}`;
  const direct = path.posix.join(path.posix.resolve(dir), "daemon.sock");
  const max = platform === "linux" ? 108 : 104;
  if (Buffer.byteLength(direct) < max) return direct;
  return `/tmp/omp-${uid}/${xxh64(path.posix.resolve(dir) + "\0daemon")}.sock`;
}
