// Fast drop-in for makefun-diff/1 (v2): returns exactly the patch
// makefun-diff 1.0.0 returns for { old, new }, computed with an interned
// forward Myers search whose furthest points live in one triangular
// Int32Array (row d holds the diagonals -d..d), so the walk back reads
// history directly instead of copying a snapshot per edit count.
// Line equality includes the trailing "\n" (or its absence); the search
// keeps the furthest point on each diagonal, prefers the deletion when
// both moves reach the same point, never steps past either text's end,
// prunes no diagonal, and follows every run of equal lines as far as it
// goes. Edit distances beyond TRI_MAX_D fall back to a checkpointed
// search with the same semantics and bounded memory.

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;
const TRI_MAX_D = 12288;
const CKPT = 256;

/** Split a text into lines after every "\n"; the last line may lack one. */
function splitLines(text) {
  const parts = text.split('\n');
  const last = parts.length - 1;
  if (parts[last] === '') {
    parts.length = last;
    return { parts, bare: false };
  }
  return { parts, bare: true };
}

/**
 * Edit runs between two interned token slices, as a flat
 * [kind, count, ...] array. Forward Myers over a triangular store:
 * row d occupies (d + 1) entries for j = 0..d (diagonal k = -d + 2j)
 * plus a -1 guard, starting at d(d + 3)/2 + 1 (slot 0 is a guard too).
 * The deletion predecessor of (d, j) is row d-1 entry j-1 and the
 * insertion predecessor is row d-1 entry j, guards covering the edges.
 * Returns null when the edit distance outgrows the triangular cap.
 */
function editRunsTri(a, b) {
  const N = a.length;
  const M = b.length;
  let capD = 5120;
  let tri = new Int32Array(1 + ((capD + 1) * (capD + 4)) / 2);
  tri[0] = -1;
  let foundD = -1;
  {
    let x = 0;
    while (x < N && x < M && a[x] === b[x]) x++;
    tri[1] = x;
    tri[2] = -1;
    if (x >= N && x >= M) foundD = 0;
  }
  let prevBase = 1;
  for (let d = 1; foundD < 0; d++) {
    if (d > capD) {
      if (d > TRI_MAX_D) return null;
      const nd = Math.min(TRI_MAX_D, Math.max(capD * 2, d + 16));
      const grown = new Int32Array(1 + ((nd + 1) * (nd + 4)) / 2);
      grown.set(tri);
      tri = grown;
      capD = nd;
    }
    const curBase = prevBase + d + 1;
    let p = prevBase - 1;
    let w = curBase;
    let k = -d;
    let xD = tri[p];
    for (let j = 0; j <= d; j++, k += 2, p++, w++) {
      const xI = tri[p + 1];
      // Fast path: the furthest x is max(xD + 1, xI) whenever that point
      // lies inside both texts and at least one predecessor is real;
      // the walk back re-decides the move, so only x is needed here.
      let x = xD + 1;
      if (xI > x) x = xI;
      let y = x - k;
      if (x > N || y > M || (xD < 0 && xI < 0)) {
        const canDel = xD >= 0 && xD < N;
        const canIns = xI >= 0 && xI - k - 1 < M;
        if (!canDel && !canIns) {
          tri[w] = -1;
          xD = xI;
          continue;
        }
        const byDel = canDel ? xD + 1 : -2;
        const byIns = canIns ? xI : -2;
        x = byDel >= byIns ? byDel : byIns;
        y = x - k;
      }
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      tri[w] = x;
      if (x >= N && y >= M) {
        foundD = d;
        break;
      }
      xD = xI;
    }
    tri[curBase + d + 1] = -1;
    prevBase = curBase;
  }
  // Walk back from the far corner, re-deciding each step the same way.
  const rev = [];
  let x = N;
  let y = M;
  for (let d = foundD; d >= 1; d--) {
    const k = x - y;
    const j = (k + d) >> 1;
    const rs = ((d - 1) * (d + 2)) / 2;
    const xD = tri[rs + j];
    const xI = tri[rs + j + 1];
    const canDel = xD >= 0 && xD < N;
    const canIns = xI >= 0 && xI - k - 1 < M;
    const byDel = canDel ? xD + 1 : -2;
    const byIns = canIns ? xI : -2;
    const del = byDel >= byIns;
    const prevX = del ? xD : xI;
    const snake = x - prevX - (del ? 1 : 0);
    if (snake > 0) rev.push(KEEP, snake);
    rev.push(del ? DEL : INS, 1);
    x = prevX;
    y = prevX - (del ? k - 1 : k + 1);
  }
  if (x > 0) rev.push(KEEP, x);
  const runs = [];
  for (let i = rev.length - 2; i >= 0; i -= 2) {
    const kind = rev[i];
    const count = rev[i + 1];
    if (runs.length >= 2 && runs[runs.length - 2] === kind) runs[runs.length - 1] += count;
    else runs.push(kind, count);
  }
  return runs;
}

/**
 * The same forward Myers search with bounded memory for very large
 * edit distances: one parity V array, a snapshot every CKPT edit
 * counts, and a blockwise walk back that re-runs each block's forward
 * steps into a small triangular store. Same decisions, same script.
 */
function editRunsCkpt(a, b) {
  const N = a.length;
  const M = b.length;
  const maxD = N + M;
  const offset = maxD + 1;
  const V = new Int32Array(2 * maxD + 3).fill(-1);
  const snaps = [];
  let foundD = -1;
  {
    let x = 0;
    while (x < N && x < M && a[x] === b[x]) x++;
    V[offset] = x;
    snaps.push(V.slice());
    if (x >= N && x >= M) foundD = 0;
  }
  for (let d = 1; d <= maxD && foundD < 0; d++) {
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k;
      const xD = V[idx - 1];
      const xI = V[idx + 1];
      const canDel = xD >= 0 && xD < N;
      const canIns = xI >= 0 && xI - k - 1 < M;
      if (!canDel && !canIns) {
        V[idx] = -1;
        continue;
      }
      const byDel = canDel ? xD + 1 : -2;
      const byIns = canIns ? xI : -2;
      let x = byDel >= byIns ? byDel : byIns;
      let y = x - k;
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
    if (d % CKPT === 0) snaps.push(V.slice());
  }
  const rev = [];
  let x = N;
  let y = M;
  let dTop = foundD;
  while (dTop > 0) {
    const blockStart = Math.floor((dTop - 1) / CKPT) * CKPT;
    const rowsInBlock = dTop - blockStart;
    // Re-run this block forward, storing each row's diagonals.
    const starts = new Int32Array(rowsInBlock + 1);
    let total = 1;
    for (let r = 0; r < rowsInBlock; r++) {
      starts[r] = total;
      total += blockStart + r + 3;
    }
    starts[rowsInBlock] = total;
    const tri = new Int32Array(total + 1);
    tri[0] = -1;
    V.set(snaps[blockStart / CKPT]);
    for (let r = 0; r < rowsInBlock; r++) {
      const d = blockStart + r + 1;
      const base = starts[r];
      for (let k = -d; k <= d; k += 2) {
        const idx = offset + k;
        const xD = V[idx - 1];
        const xI = V[idx + 1];
        const canDel = xD >= 0 && xD < N;
        const canIns = xI >= 0 && xI - k - 1 < M;
        let xv;
        if (!canDel && !canIns) {
          xv = -1;
        } else {
          const byDel = canDel ? xD + 1 : -2;
          const byIns = canIns ? xI : -2;
          let xx = byDel >= byIns ? byDel : byIns;
          let yy = xx - k;
          while (xx < N && yy < M && a[xx] === b[yy]) {
            xx++;
            yy++;
          }
          xv = xx;
        }
        V[idx] = xv;
        tri[base + (k + d) / 2] = xv;
      }
      tri[base + d + 1] = -1;
    }
    // Walk back inside the block.
    for (let d = dTop; d > blockStart; d--) {
      const k = x - y;
      const j = (k + d) >> 1;
      let xD;
      let xI;
      if (d - 1 === blockStart) {
        const snap = snaps[blockStart / CKPT];
        xD = snap[offset + k - 1];
        xI = snap[offset + k + 1];
      } else {
        const rs = starts[d - 1 - blockStart - 1] - 1;
        xD = tri[rs + j];
        xI = tri[rs + j + 1];
      }
      const canDel = xD >= 0 && xD < N;
      const canIns = xI >= 0 && xI - k - 1 < M;
      const byDel = canDel ? xD + 1 : -2;
      const byIns = canIns ? xI : -2;
      const del = byDel >= byIns;
      const prevX = del ? xD : xI;
      const snake = x - prevX - (del ? 1 : 0);
      if (snake > 0) rev.push(KEEP, snake);
      rev.push(del ? DEL : INS, 1);
      x = prevX;
      y = prevX - (del ? k - 1 : k + 1);
    }
    dTop = blockStart;
  }
  if (x > 0) rev.push(KEEP, x);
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
function emit(out, op, parts, bare, i) {
  out.push(op, parts[i], '\n');
  if (bare && i === parts.length - 1) out.push('%\n');
}

/** makefun-diff/1's patch of input.old into input.new. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const A = splitLines(input.old);
  const B = splitLines(input.new);
  const aParts = A.parts;
  const bParts = B.parts;
  const n = aParts.length;
  const m = bParts.length;
  const map = new Map();
  const aIds = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const key = aParts[i];
    let id = map.get(key);
    if (id === undefined) {
      id = map.size;
      map.set(key, id);
    }
    aIds[i] = id * 2 + (A.bare && i === n - 1 ? 0 : 1);
  }
  const bIds = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const key = bParts[i];
    let id = map.get(key);
    if (id === undefined) {
      id = map.size;
      map.set(key, id);
    }
    bIds[i] = id * 2 + (B.bare && i === m - 1 ? 0 : 1);
  }
  let prefix = 0;
  const minNM = n < m ? n : m;
  while (prefix < minNM && aIds[prefix] === bIds[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && aIds[n - 1 - suffix] === bIds[m - 1 - suffix]) suffix++;
  const midN = n - prefix - suffix;
  const midM = m - prefix - suffix;
  let mid;
  if (midN === 0) mid = midM === 0 ? [] : [INS, midM];
  else if (midM === 0) mid = [DEL, midN];
  else {
    const a = aIds.subarray(prefix, prefix + midN);
    const b = bIds.subarray(prefix, prefix + midM);
    mid = editRunsTri(a, b);
    if (mid === null) mid = editRunsCkpt(a, b);
  }
  const merged = [];
  const pushRun = (kind, count) => {
    if (count <= 0) return;
    if (merged.length >= 2 && merged[merged.length - 2] === kind) merged[merged.length - 1] += count;
    else merged.push(kind, count);
  };
  pushRun(KEEP, prefix);
  for (let i = 0; i < mid.length; i += 2) pushRun(mid[i], mid[i + 1]);
  pushRun(KEEP, suffix);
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
      for (; at < c.o; at++) emit(out, '=', aParts, A.bare, at);
      for (let i = 0; i < c.dels; i++) emit(out, '-', aParts, A.bare, c.o + i);
      for (let i = 0; i < c.ins; i++) emit(out, '+', bParts, B.bare, c.p + i);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) emit(out, '=', aParts, A.bare, at);
  }
  return out.join('');
}
