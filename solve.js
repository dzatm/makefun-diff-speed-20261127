// Fast drop-in for makefun-diff/1: returns exactly the patch makefun-diff
// 1.0.0 returns for { old, new }, computed with an interned, typed-array
// Myers search. Line equality includes the trailing "\n" (or its absence);
// the search keeps the furthest point on each diagonal, prefers the
// deletion when both moves reach the same point, never steps past either
// text's end, prunes no diagonal, and follows every run of equal lines.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;

/** Split a text into lines after every "\n"; the last line may lack one. */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  if (parts[last] === '') {
    parts.length = last;
    return { parts, lastBare: false };
  }
  return { parts, lastBare: true };
}

/** Intern every line to a small integer id; the newline flag rides along. */
function internAll(lines, map) {
  const parts = lines.parts;
  const n = parts.length;
  const ids = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const key = parts[i];
    let id = map.get(key);
    if (id === undefined) {
      id = map.size;
      map.set(key, id);
    }
    const bare = lines.lastBare && i === n - 1;
    ids[i] = id * 2 + (bare ? 0 : 1);
  }
  return ids;
}

/**
 * The edit runs between two token slices, as a flat [kind, count, ...]
 * array. Forward Myers over a single Int32Array of furthest points (the
 * parity of the diagonals keeps the previous step's values in place),
 * with one snapshot per edit count kept for the walk back.
 */
function editRuns(aIds, aOff, aLen, bIds, bOff, bLen) {
  const N = aLen;
  const M = bLen;
  if (N === 0) return M === 0 ? [] : [INS, M];
  if (M === 0) return [DEL, N];
  const a = aIds.subarray(aOff, aOff + N);
  const b = bIds.subarray(bOff, bOff + M);
  const maxD = N + M;
  const offset = maxD + 1;
  const V = new Int32Array(2 * maxD + 3).fill(-1);
  // One growing buffer holds every step's snapshot; histOff[d] is its start.
  let histBuf = new Int32Array(1 << 20);
  const histOff = new Int32Array(maxD + 1);
  let histLen = 0;
  const snapshot = (d) => {
    const lo = offset - d;
    const len = 2 * d + 1;
    if (histLen + len > histBuf.length) {
      const grown = new Int32Array(Math.max(histBuf.length * 2, histLen + len));
      grown.set(histBuf.subarray(0, histLen));
      histBuf = grown;
    }
    histOff[d] = histLen;
    histBuf.set(V.subarray(lo, lo + len), histLen);
    histLen += len;
  };
  let foundD = -1;
  {
    let x = 0;
    let y = 0;
    while (x < N && y < M && a[x] === b[y]) {
      x++;
      y++;
    }
    V[offset] = x;
    snapshot(0);
    if (x >= N && y >= M) foundD = 0;
  }
  for (let d = 1; d <= maxD && foundD < 0; d++) {
    const lo = offset - d;
    const hi = offset + d;
    for (let idx = lo; idx <= hi; idx += 2) {
      const xDelPrev = V[idx - 1];
      const xInsPrev = V[idx + 1];
      const canDel = xDelPrev >= 0 && xDelPrev < N;
      const canIns = xInsPrev >= 0 && xInsPrev - (idx - offset + 1) < M;
      if (!canDel && !canIns) {
        V[idx] = -1;
        continue;
      }
      const byDel = canDel ? xDelPrev + 1 : -2;
      const byIns = canIns ? xInsPrev : -2;
      let x = byDel >= byIns ? byDel : byIns;
      let y = x - (idx - offset);
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      V[idx] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
    }
    snapshot(d);
  }
  // Walk back from the far corner, re-deciding each step the same way.
  const rev = [];
  let x = N;
  let y = M;
  for (let d = foundD; d >= 1; d--) {
    const k = x - y;
    const base = histOff[d - 1];
    const pOff = d - 1;
    const xDelPrev = k - 1 >= -pOff ? histBuf[base + k - 1 + pOff] : -1;
    const xInsPrev = k + 1 <= pOff ? histBuf[base + k + 1 + pOff] : -1;
    const canDel = xDelPrev >= 0 && xDelPrev < N;
    const canIns = xInsPrev >= 0 && xInsPrev - (k + 1) < M;
    const byDel = canDel ? xDelPrev + 1 : -2;
    const byIns = canIns ? xInsPrev : -2;
    const del = byDel >= byIns;
    const prevX = del ? xDelPrev : xInsPrev;
    const prevY = prevX - (del ? k - 1 : k + 1);
    const snake = x - (prevX + (del ? 1 : 0));
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(del ? DEL : INS, 1);
    x = prevX;
    y = prevY;
  }
  if (x > 0) rev.push(KEEP, x);
  // Reverse the segments and merge neighbours of one kind.
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length >= 2 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/** Push one patch line: its op, the line, and "%" after a bare last line. */
function written(out, op, lines, i) {
  if (lines.lastBare && i === lines.parts.length - 1) out.push(op + lines.parts[i] + '\n%\n');
  else out.push(op + lines.parts[i] + '\n');
}

/** makefun-diff/1's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const A = splitLines(input.old);
  const B = splitLines(input.new);
  const map = new Map();
  const aIds = internAll(A, map);
  const bIds = internAll(B, map);
  const n = A.parts.length;
  const m = B.parts.length;
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push(KEEP, prefix);
  const mid = editRuns(aIds, prefix, n - prefix - suffix, bIds, prefix, m - prefix - suffix);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push(KEEP, suffix);
  // Merge the seams where the trimmed ends meet the middle runs.
  const merged = [];
  for (let i = 0; i < runs.length; i += 2) {
    const kind = runs[i];
    const count = runs[i + 1];
    if (merged.length >= 2 && merged[merged.length - 2] === kind) merged[merged.length - 1] += count;
    else merged.push(kind, count);
  }
  // The change runs between kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < merged.length; i += 2) {
    const kind = merged[i];
    const count = merged[i + 1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }
  // Change runs at most 2 * CONTEXT kept lines apart share a hunk.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h === undefined ? undefined : h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) written(out, '=', A, at);
      for (let i = 0; i < c.dels; i++) written(out, '-', A, c.o + i);
      for (let i = 0; i < c.ins; i++) written(out, '+', B, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written(out, '=', A, at);
  }
  return out.join('');
}
