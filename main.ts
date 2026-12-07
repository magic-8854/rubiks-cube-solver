// Rubik's Cube solver for the make.fun "Rubik's Cube solver" bounty.
//
// Algorithm: Kociemba two-phase with IDA* in both phases, BFS pruning
// tables, and a length-optimisation loop (every phase-1 solution up to a
// growing depth is completed by phase 2 whenever it can beat the best
// total found so far; the inverse cube is searched as a second variant).
// The search budget is a fixed node count, so runs are deterministic:
// the same input always produces byte-identical output.
//
// Pure JavaScript in a .ts file (no type annotations), zero dependencies.
// Harness protocol (make.fun program/v1): instances live in
// $MAKEFUN_INPUT_DIR (default /input) as <id>/cube.txt (54 facelets,
// Kociemba order U1..U9 R1..R9 F1..F9 D1..D9 L1..L9 B1..B9); each answer
// is written to $MAKEFUN_OUTPUT_DIR (default /output)/<id>/solution.txt.
// Local fallback: ./cube.txt, ./input/iNNN/cube.txt or argv[2], with one
// solution line per instance on stdout. Moves are in the half-turn
// metric (U, U2, U'), space separated.

import { readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// ---------------------------------------------------------------------
// Facelet geometry. Each facelet gets a 3D cubie position and a normal;
// a clockwise quarter turn rotates the layer by -90 degrees about the
// face normal (right-hand rule). Facelet order inside a face follows
// Kociemba: the face is viewed from outside, U face with B at the top,
// D face with F at the top.
// ---------------------------------------------------------------------
const FACE_DEF = [
  { n: [0, 1, 0],  up: [0, 0, -1], right: [1, 0, 0] },   // U
  { n: [1, 0, 0],  up: [0, 1, 0],  right: [0, 0, -1] },  // R
  { n: [0, 0, 1],  up: [0, 1, 0],  right: [1, 0, 0] },   // F
  { n: [0, -1, 0], up: [0, 0, 1],  right: [1, 0, 0] },   // D
  { n: [-1, 0, 0], up: [0, 1, 0],  right: [0, 0, 1] },   // L
  { n: [0, 0, -1], up: [0, 1, 0],  right: [-1, 0, 0] },  // B
];
const FACE_LETTERS = 'URFDLB';
const SOLVED_STR = 'UUUUUUUUURRRRRRRRRFFFFFFFFFDDDDDDDDDLLLLLLLLLBBBBBBBBB';

const fPos = [], fNrm = [];
for (let f = 0; f < 6; f++) {
  const { n, up, right } = FACE_DEF[f];
  for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
    fPos.push([
      n[0] + right[0] * (c - 1) + up[0] * (1 - r),
      n[1] + right[1] * (c - 1) + up[1] * (1 - r),
      n[2] + right[2] * (c - 1) + up[2] * (1 - r),
    ]);
    fNrm.push(f);
  }
}
const faceletIndexAt = (() => {
  const map = new Map();
  for (let i = 0; i < 54; i++) {
    const p = fPos[i];
    map.set((p[0] + 1) + (p[1] + 1) * 3 + (p[2] + 1) * 9 + fNrm[i] * 27, i);
  }
  return (p, nIdx) => map.get((p[0] + 1) + (p[1] + 1) * 3 + (p[2] + 1) * 9 + nIdx * 27);
})();
function rotMinus90(v, a) {
  const cx = a[1] * v[2] - a[2] * v[1];
  const cy = a[2] * v[0] - a[0] * v[2];
  const cz = a[0] * v[1] - a[1] * v[0];
  const d = a[0] * v[0] + a[1] * v[1] + a[2] * v[2];
  return [-cx + a[0] * d, -cy + a[1] * d, -cz + a[2] * d];
}
// perm[j] = i means: after the move, facelet j shows what facelet i showed.
function buildQuarterPerm(f) {
  const a = FACE_DEF[f].n;
  const perm = new Int8Array(54);
  for (let i = 0; i < 54; i++) {
    const p = fPos[i];
    if (p[0] * a[0] + p[1] * a[1] + p[2] * a[2] === 1) {
      const p2 = rotMinus90(p, a);
      const n2 = rotMinus90(FACE_DEF[fNrm[i]].n, a);
      let nIdx = 0;
      for (let g = 0; g < 6; g++) {
        const gn = FACE_DEF[g].n;
        if (gn[0] === n2[0] && gn[1] === n2[1] && gn[2] === n2[2]) { nIdx = g; break; }
      }
      perm[faceletIndexAt(p2, nIdx)] = i;
    } else {
      perm[i] = i;
    }
  }
  return perm;
}
function composePerms(A, B) { // apply A, then B
  const r = new Int8Array(54);
  for (let j = 0; j < 54; j++) r[j] = A[B[j]];
  return r;
}
function applyPermToString(s, perm) {
  let out = '';
  for (let j = 0; j < 54; j++) out += s[perm[j]];
  return out;
}
// Moves 0..17: face*3 + (0: quarter CW, 1: half, 2: quarter CCW)
const MOVE_PERMS = [];
for (let f = 0; f < 6; f++) {
  const q = buildQuarterPerm(f);
  const h = composePerms(q, q);
  const c = composePerms(h, q);
  MOVE_PERMS.push(q, h, c);
}
const MOVE_NAMES = [];
for (let f = 0; f < 6; f++) {
  MOVE_NAMES.push(FACE_LETTERS[f], FACE_LETTERS[f] + '2', FACE_LETTERS[f] + "'");
}

// ---------------------------------------------------------------------
// Cubie representation: cp/co (8 corners), ep/eo (12 edges), Kociemba's
// corner order URF,UFL,ULB,UBR,DFR,DFL,DLB,DRB and edge order
// UR,UF,UL,UB,DR,DF,DL,DB,FR,FL,BL,BR.
// ---------------------------------------------------------------------
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46], [32, 16], [28, 25],
  [30, 43], [34, 52], [23, 12], [21, 41], [50, 39], [48, 14],
];
const cornerColorKey = [], edgeColorKey = [];
for (let i = 0; i < 8; i++) cornerColorKey.push(CORNER_FACELETS[i].map(x => SOLVED_STR[x]).sort().join(''));
for (let i = 0; i < 12; i++) edgeColorKey.push(EDGE_FACELETS[i].map(x => SOLVED_STR[x]).sort().join(''));
const cornerByColors = new Map(cornerColorKey.map((k, i) => [k, i]));
const edgeByColors = new Map(edgeColorKey.map((k, i) => [k, i]));
// Home colours of each cubie in slot order; slot 0 is the primary facelet.
const CORNER_HOME = CORNER_FACELETS.map(t => t.map(x => SOLVED_STR[x]));
const EDGE_HOME = EDGE_FACELETS.map(t => t.map(x => SOLVED_STR[x]));

function faceletToCubie(s) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const t = CORNER_FACELETS[i];
    let ori = 0;
    for (let k = 0; k < 3; k++) if (s[t[k]] === 'U' || s[t[k]] === 'D') ori = k;
    cp[i] = cornerByColors.get([s[t[0]], s[t[1]], s[t[2]]].sort().join(''));
    co[i] = ori;
  }
  for (let i = 0; i < 12; i++) {
    const t = EDGE_FACELETS[i];
    const c = edgeByColors.get([s[t[0]], s[t[1]]].sort().join(''));
    ep[i] = c;
    eo[i] = s[t[0]] === EDGE_HOME[c][0] ? 0 : 1;
  }
  return { cp, co, ep, eo };
}
function cubieToFacelet(cube) {
  const out = new Array(54);
  for (let f = 0; f < 6; f++) out[f * 9 + 4] = FACE_LETTERS[f];
  for (let i = 0; i < 8; i++) {
    const c = cube.cp[i], o = cube.co[i], t = CORNER_FACELETS[i], H = CORNER_HOME[c];
    for (let k = 0; k < 3; k++) out[t[k]] = H[(k - o + 3) % 3];
  }
  for (let i = 0; i < 12; i++) {
    const c = cube.ep[i], o = cube.eo[i], t = EDGE_FACELETS[i], H = EDGE_HOME[c];
    for (let k = 0; k < 2; k++) out[t[k]] = H[(k - o + 2) % 2];
  }
  return out.join('');
}
// multiply(a, b): the cubie state of doing a's moves first, then b's,
// when both are given as states reached from solved. Validated in tests
// against the facelet permutations above.
function cubieMultiply(a, b) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}
const SOLVED_CUBIE = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};
const MOVE_CUBIES = MOVE_PERMS.map(p => faceletToCubie(applyPermToString(SOLVED_STR, p)));
function applyMoveCubie(state, m) { return cubieMultiply(state, MOVE_CUBIES[m]); }
function cubieInverse(cube) {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) cp[cube.cp[i]] = i;
  for (let i = 0; i < 8; i++) co[i] = (3 - cube.co[cp[i]]) % 3;
  for (let i = 0; i < 12; i++) ep[cube.ep[i]] = i;
  for (let i = 0; i < 12; i++) eo[i] = cube.eo[ep[i]];
  return { cp, co, ep, eo };
}

// ---------------------------------------------------------------------
// Coordinates (Kociemba): twist 0..2186, flip 0..2047, slice 0..494
// (solved = 494), corner permutation 0..40319, UD-edge permutation
// 0..40319, slice permutation 0..23.
// ---------------------------------------------------------------------
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320, 362880, 3628800, 39916800, 479001600];
function comb(n, k) { return k < 0 || k > n ? 0 : FACT[n] / (FACT[k] * FACT[n - k]); }
function twistCoord(co) {
  let t = 0;
  for (let i = 0; i < 7; i++) t = t * 3 + co[i];
  return t;
}
function twistFromCoord(t) {
  const co = new Array(8).fill(0);
  let sum = 0;
  for (let i = 6; i >= 0; i--) { co[i] = t % 3; sum += co[i]; t = (t / 3) | 0; }
  co[7] = (3 - (sum % 3)) % 3;
  return co;
}
function flipCoord(eo) {
  let f = 0;
  for (let i = 0; i < 11; i++) f = f * 2 + eo[i];
  return f;
}
function flipFromCoord(f) {
  const eo = new Array(12).fill(0);
  let sum = 0;
  for (let i = 10; i >= 0; i--) { eo[i] = f % 2; sum += eo[i]; f = (f / 2) | 0; }
  eo[11] = (2 - (sum % 2)) % 2;
  return eo;
}
function sliceCoord(ep) {
  let rank = 0, k = 0;
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) { k++; rank += comb(i, k); }
  return rank;
}
function slicePositions(rank) {
  // unrank: positions p1<p2<p3<p4 with rank = C(p1,1)+C(p2,2)+C(p3,3)+C(p4,4)
  const pos = new Array(4);
  let r = rank;
  for (let k = 4; k >= 1; k--) {
    let p = k - 1;
    while (comb(p + 1, k) <= r) p++;
    pos[k - 1] = p;
    r -= comb(p, k);
  }
  return pos;
}
function permRank(p) {
  let rank = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) cnt++;
    rank += cnt * FACT[n - 1 - i];
  }
  return rank;
}
function permUnrank(rank, n, base) {
  const p = new Array(n);
  const avail = [];
  for (let i = 0; i < n; i++) avail.push(base + i);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (rank / f) | 0;
    rank -= idx * f;
    p[i] = avail.splice(idx, 1)[0];
  }
  return p;
}
function cornerPermCoord(cp) { return permRank(cp); }
function edgePermCoord(ep) { return permRank(ep.slice(0, 8)); } // UD edges sit in slots 0..7 in phase 2
function slicePermCoord(ep) { return permRank(ep.slice(8, 12).map(x => x - 8)); }

// ---------------------------------------------------------------------
// Move tables over coordinates.
// ---------------------------------------------------------------------
const twistMove = new Uint16Array(2187 * 18);
const flipMove = new Uint16Array(2048 * 18);
const sliceMove = new Uint16Array(495 * 18);
const cornerPermMove = new Uint16Array(40320 * 18);
const edgePermMove = new Uint16Array(40320 * 18);   // phase-2 moves only
const slicePermMove = new Uint16Array(24 * 18);     // phase-2 moves only
const P2_MOVES = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U,U2,U',D,D2,D',R2,L2,F2,B2
const P2_SET = new Set(P2_MOVES);

function buildMoveTables() {
  for (let t = 0; t < 2187; t++) {
    const cube = { cp: SOLVED_CUBIE.cp, co: twistFromCoord(t), ep: SOLVED_CUBIE.ep, eo: SOLVED_CUBIE.eo };
    for (let m = 0; m < 18; m++) twistMove[t * 18 + m] = twistCoord(applyMoveCubie(cube, m).co);
  }
  for (let f = 0; f < 2048; f++) {
    const cube = { cp: SOLVED_CUBIE.cp, co: SOLVED_CUBIE.co, ep: SOLVED_CUBIE.ep, eo: flipFromCoord(f) };
    for (let m = 0; m < 18; m++) flipMove[f * 18 + m] = flipCoord(applyMoveCubie(cube, m).eo);
  }
  for (let s = 0; s < 495; s++) {
    const pos = slicePositions(s);
    const ep = new Array(12);
    let si = 8, ui = 0;
    for (let i = 0; i < 12; i++) ep[i] = pos.includes(i) ? si++ : ui++;
    const cube = { cp: SOLVED_CUBIE.cp, co: SOLVED_CUBIE.co, ep, eo: SOLVED_CUBIE.eo };
    for (let m = 0; m < 18; m++) sliceMove[s * 18 + m] = sliceCoord(applyMoveCubie(cube, m).ep);
  }
  for (let p = 0; p < 40320; p++) {
    const cube = { cp: permUnrank(p, 8, 0), co: SOLVED_CUBIE.co, ep: SOLVED_CUBIE.ep, eo: SOLVED_CUBIE.eo };
    for (let m = 0; m < 18; m++) cornerPermMove[p * 18 + m] = cornerPermCoord(applyMoveCubie(cube, m).cp);
  }
  for (let p = 0; p < 40320; p++) {
    const ep = permUnrank(p, 8, 0).concat([8, 9, 10, 11]);
    const cube = { cp: SOLVED_CUBIE.cp, co: SOLVED_CUBIE.co, ep, eo: SOLVED_CUBIE.eo };
    for (const m of P2_MOVES) edgePermMove[p * 18 + m] = edgePermCoord(applyMoveCubie(cube, m).ep);
  }
  for (let p = 0; p < 24; p++) {
    const ep = [0, 1, 2, 3, 4, 5, 6, 7].concat(permUnrank(p, 4, 8));
    const cube = { cp: SOLVED_CUBIE.cp, co: SOLVED_CUBIE.co, ep, eo: SOLVED_CUBIE.eo };
    for (const m of P2_MOVES) slicePermMove[p * 18 + m] = slicePermCoord(applyMoveCubie(cube, m).ep);
  }
}

// ---------------------------------------------------------------------
// Pruning tables by BFS from the goal coordinate.
// ---------------------------------------------------------------------
function bfsPruning(sizeA, sizeB, goalIdx, transA, transB, moves) {
  const dist = new Uint8Array(sizeA * sizeB).fill(255);
  const queue = new Int32Array(sizeA * sizeB);
  let qh = 0, qt = 0;
  dist[goalIdx] = 0;
  queue[qt++] = goalIdx;
  while (qh < qt) {
    const cur = queue[qh++];
    const a = (cur / sizeB) | 0, b = cur % sizeB;
    const d = dist[cur] + 1;
    for (const m of moves) {
      const na = transA[a * 18 + m], nb = transB[b * 18 + m];
      const nIdx = na * sizeB + nb;
      if (dist[nIdx] === 255) { dist[nIdx] = d; queue[qt++] = nIdx; }
    }
  }
  return dist;
}
const ALL_MOVES = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
let prunTwist, prunFlip, prunCorner, prunEdge;
function buildPruning() {
  // index = slice * 2187 + twist ; goal slice 494, twist 0
  prunTwist = bfsPruning(495, 2187, 494 * 2187, sliceMove, twistMove, ALL_MOVES);
  prunFlip = bfsPruning(495, 2048, 494 * 2048, sliceMove, flipMove, ALL_MOVES);
  prunCorner = bfsPruning(24, 40320, 0, slicePermMove, cornerPermMove, P2_MOVES);
  prunEdge = bfsPruning(24, 40320, 0, slicePermMove, edgePermMove, P2_MOVES);
}
buildMoveTables();
buildPruning();

// ---------------------------------------------------------------------
// Search. Node budget is fixed per cube, so results are deterministic.
// ---------------------------------------------------------------------
const BUDGET = { hit: true };
let cumulativeNodes = 0;   // total search nodes spent, for budget pooling
let lastSolveNodes = 0;    // nodes spent by the most recent solve() call
function getLastSolveNodes() { return lastSolveNodes; }
const DONE = { done: true };
let nodes = 0, nodeLimit = 0;
let path1 = [], path2 = [];

function normalizeMoves(moves) {
  // merge adjacent turns of the same face (quarter-turn arithmetic)
  const stack = [];
  for (const m of moves) {
    const f = (m / 3) | 0, q = (m % 3) + 1;
    if (stack.length && stack[stack.length - 1][0] === f) {
      const sum = (stack[stack.length - 1][1] + q) % 4;
      stack.pop();
      if (sum) stack.push([f, sum]);
    } else stack.push([f, q]);
  }
  const out = [];
  for (const [f, q] of stack) out.push(f * 3 + (q - 1));
  return out;
}
function invertMoves(moves) {
  const out = [];
  for (let i = moves.length - 1; i >= 0; i--) {
    const m = moves[i];
    out.push(((m / 3) | 0) * 3 + (2 - (m % 3)));
  }
  return out;
}
function movesToString(moves) { return moves.map(m => MOVE_NAMES[m]).join(' '); }

function dfs2(cp, ep, sp, depth, lastFace) {
  if (cp === 0 && ep === 0 && sp === 0) return true;
  const h = Math.max(prunCorner[sp * 40320 + cp], prunEdge[sp * 40320 + ep]);
  if (h > depth) return false;
  for (const m of P2_MOVES) {
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    if (lastFace >= 0 && f === (lastFace ^ 3) && f < lastFace) continue;
    if (++nodes > nodeLimit) throw BUDGET;
    path2.push(m);
    if (dfs2(cornerPermMove[cp * 18 + m], edgePermMove[ep * 18 + m], slicePermMove[sp * 18 + m], depth - 1, f)) return true;
    path2.pop();
  }
  return false;
}
function ida2(cp, ep, sp, limit) {
  const lb = Math.max(prunCorner[sp * 40320 + cp], prunEdge[sp * 40320 + ep]);
  for (let d = lb; d <= limit; d++) {
    path2 = [];
    if (dfs2(cp, ep, sp, d, -1)) return path2.slice();
  }
  return null;
}
function phase2Coords(cubie) {
  return [cornerPermCoord(cubie.cp), edgePermCoord(cubie.ep), slicePermCoord(cubie.ep)];
}

// Enumerate phase-1 solutions of exactly depth d1; onLeaf(moves1) may
// throw BUDGET. When stopFirst is set, the first leaf unwinds at once.
let leafStop = false;
function dfs1(tw, fl, sl, depth, lastFace, onLeaf, stopFirst) {
  if (leafStop) return;
  if (depth === 0) {
    if (tw === 0 && fl === 0 && sl === 494) { onLeaf(); if (stopFirst) leafStop = true; }
    return;
  }
  const h = Math.max(prunTwist[sl * 2187 + tw], prunFlip[sl * 2048 + fl]);
  if (h > depth) return;
  for (let m = 0; m < 18; m++) {
    const f = (m / 3) | 0;
    if (f === lastFace) continue;
    if (lastFace >= 0 && f === (lastFace ^ 3) && f < lastFace) continue;
    if (++nodes > nodeLimit) throw BUDGET;
    path1.push(m);
    dfs1(twistMove[tw * 18 + m], flipMove[fl * 18 + m], sliceMove[sl * 18 + m], depth - 1, f, onLeaf, stopFirst);
    path1.pop();
    if (leafStop) return;
  }
}

// Plain two-phase: first phase-1 solution at the smallest depth, then
// the first phase-2 completion. This mirrors the house baseline's
// strategy (two-phase 1.0.0) and doubles as the safety fallback.
function firstSolution(cubie, budget) {
  nodes = 0; nodeLimit = budget;
  const tw0 = twistCoord(cubie.co), fl0 = flipCoord(cubie.eo), sl0 = sliceCoord(cubie.ep);
  const lb1 = Math.max(prunTwist[sl0 * 2187 + tw0], prunFlip[sl0 * 2048 + fl0]);
  let found = null;
  try {
    for (let d1 = lb1; d1 <= 14 && !found; d1++) {
      path1 = []; leafStop = false;
      dfs1(tw0, fl0, sl0, d1, -1, () => {
        let c2 = cubie;
        for (const m of path1) c2 = applyMoveCubie(c2, m);
        const [cp, ep, sp] = phase2Coords(c2);
        const sol2 = ida2(cp, ep, sp, 30);
        if (sol2) found = normalizeMoves(path1.concat(sol2));
      }, true);
    }
  } catch (e) { if (e !== BUDGET) throw e; }
  cumulativeNodes += nodes;
  return found;
}

// Optimising search: enumerate phase-1 solutions by growing depth and
// complete each with phase 2 whenever it can beat the incumbent.
function optimizeVariant(cubie, budget) {
  nodes = 0; nodeLimit = budget;
  let best = null, bestLen = Infinity;
  const tw0 = twistCoord(cubie.co), fl0 = flipCoord(cubie.eo), sl0 = sliceCoord(cubie.ep);
  const lb1 = Math.max(prunTwist[sl0 * 2187 + tw0], prunFlip[sl0 * 2048 + fl0]);
  try {
    for (let d1 = lb1; d1 <= 13 && d1 < bestLen; d1++) {
      path1 = []; leafStop = false;
      dfs1(tw0, fl0, sl0, d1, -1, () => {
        let c2 = cubie;
        for (const m of path1) c2 = applyMoveCubie(c2, m);
        const [cp, ep, sp] = phase2Coords(c2);
        const lb2 = Math.max(prunCorner[sp * 40320 + cp], prunEdge[sp * 40320 + ep]);
        if (d1 + lb2 >= bestLen) return;
        const sol2 = ida2(cp, ep, sp, bestLen - d1 - 1);
        if (sol2) {
          const total = normalizeMoves(path1.concat(sol2));
          if (total.length < bestLen) { best = total; bestLen = total.length; }
          if (bestLen <= 14) throw DONE;
        }
      }, false);
      if (nodes > nodeLimit) break;
    }
  } catch (e) { if (e !== BUDGET && e !== DONE) throw e; }
  cumulativeNodes += nodes;
  return best;
}

const NODE_BUDGET_PER_CUBE = 20000000;
function solve(faceletStr, budget) {
  const total = budget === undefined ? NODE_BUDGET_PER_CUBE : budget;
  const before = cumulativeNodes;
  const s = faceletStr.replace(/\s+/g, '');
  let out = '';
  if (s !== SOLVED_STR) {
    const cubie = faceletToCubie(s);
    let best = optimizeVariant(cubie, (total * 0.55) | 0);
    const bestInv = best && best.length <= 14 ? null
      : optimizeVariant(cubieInverse(cubie), (total * 0.45) | 0);
    if (bestInv) {
      const mapped = invertMoves(bestInv);
      if (!best || mapped.length < best.length) best = mapped;
    }
    if (!best) best = firstSolution(cubie, 200000000);
    out = movesToString(best);
  }
  lastSolveNodes = cumulativeNodes - before;
  return out;
}
function solveBaseline(faceletStr) {
  const s = faceletStr.replace(/\s+/g, '');
  if (s === SOLVED_STR) return '';
  const sol = firstSolution(faceletToCubie(s), 200000000);
  return movesToString(sol);
}

// ---------------------------------------------------------------------
// CLI: one instance (./cube.txt) or a whole set (./input/iNNN/cube.txt),
// or a path passed as argv[2] (a cube.txt file or a directory).
// ---------------------------------------------------------------------
function collectInputs() {
  const files = [];
  const addDir = (dir) => {
    const direct = join(dir, 'cube.txt');
    if (existsSync(direct)) { files.push(direct); return; }
    const inp = join(dir, 'input');
    if (existsSync(inp)) {
      for (const name of readdirSync(inp).sort()) {
        const f = join(inp, name, 'cube.txt');
        if (existsSync(f)) files.push(f);
      }
    }
  };
  const arg = process.argv[2];
  if (arg) {
    if (statSync(arg).isDirectory()) addDir(arg);
    else files.push(arg);
  } else {
    addDir(process.cwd());
  }
  return files;
}
function solveAll(texts) {
  // Deterministic budget pooling: every instance is guaranteed a base
  // budget; nodes an easy instance does not use roll over to later ones.
  // Total work is bounded by n * BASE + POOL regardless of the inputs.
  const BASE = 12000000;
  let pool = texts.length > 1 ? 100000000 : 28000000;
  const out = [];
  for (let i = 0; i < texts.length; i++) {
    const budget = BASE + Math.floor(pool / (texts.length - i));
    out.push(solve(texts[i], budget));
    pool -= Math.max(0, lastSolveNodes - BASE);
    if (pool < 0) pool = 0;
  }
  return out;
}
function main() {
  // Harness mode (program/v1): $MAKEFUN_INPUT_DIR (default /input) holds
  // one directory per instance; write each answer to
  // $MAKEFUN_OUTPUT_DIR (default /output)/<id>/solution.txt.
  const inDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  if (existsSync(inDir)) {
    const ids = readdirSync(inDir).sort()
      .filter((id) => existsSync(join(inDir, id, 'cube.txt')));
    if (ids.length) {
      const texts = ids.map((id) => readFileSync(join(inDir, id, 'cube.txt'), 'utf8'));
      const sols = solveAll(texts);
      for (let i = 0; i < ids.length; i++) {
        mkdirSync(join(outDir, ids[i]), { recursive: true });
        writeFileSync(join(outDir, ids[i], 'solution.txt'), sols[i] + '\n');
      }
      return;
    }
  }
  // Local fallback: ./cube.txt, ./input/iNNN/cube.txt or argv[2].
  const files = collectInputs();
  const sols = solveAll(files.map((f) => readFileSync(f, 'utf8')));
  if (sols.length) process.stdout.write(sols.join('\n') + '\n');
}
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();

export {
  solve, solveBaseline, faceletToCubie, cubieToFacelet, applyMoveCubie,
  cubieMultiply, cubieInverse, MOVE_PERMS, applyPermToString, SOLVED_STR,
  MOVE_NAMES, normalizeMoves, invertMoves,
  twistCoord, flipCoord, sliceCoord, getLastSolveNodes, cornerPermCoord, edgePermCoord, slicePermCoord,
  twistMove, flipMove, sliceMove, cornerPermMove, edgePermMove, slicePermMove,
  prunTwist, prunFlip, prunCorner, prunEdge, ida2, firstSolution, optimizeVariant,
  MOVE_CUBIES, SOLVED_CUBIE,
};
