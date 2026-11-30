// rubiks-cube-solver-01: two-phase solver (Kociemba, cubejs port in twophase.mjs/cube.mjs,
// MIT, see NOTICE) driven to shorter solutions than the house baseline:
//   Phase A: solve the cube under all 24 whole-cube rotations, trying maxLength 20
//     first per rotation (falling back to 22), and keep the shortest first solution
//     found. The two-phase subgroup depends on which axis is U/D, so the first
//     solution found varies by orientation.
//   Phase B: deepen the best orientation with decreasing maxLength targets, keeping
//     every shorter solution found.
// Everything is budgeted by search nodes, never by the clock, so two executions
// write the same bytes. No network, no environment reads, no randomness.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Cube, moveName, parseMoves } from './cube.mjs';
import { initTables, solve } from './twophase.mjs';

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// --- deterministic work budgets (nodes, not time) ---
const CAP_20 = 1000000; // per orientation, Phase A maxLength-20 attempt
const CAP_22 = 1000000; // per orientation, Phase A maxLength-22 fallback
const CAP_B = 4000000; // per deepening attempt, Phase B
const GLOBAL_NODES = 350000000; // hard total budget; optional work stops past it
const MIN_TARGET = 14; // do not deepen below this length
let spentTotal = 0;

// --- whole-cube rotations (3D facelet coordinates: position + outward normal) ---
const FACES = 'URFDLB';
const NORM = { U: [0, 1, 0], R: [1, 0, 0], F: [0, 0, 1], D: [0, -1, 0], L: [-1, 0, 0], B: [0, 0, -1] };
const FACE_OF_NORMAL = { '0,1,0': 'U', '1,0,0': 'R', '0,0,1': 'F', '0,-1,0': 'D', '-1,0,0': 'L', '0,0,-1': 'B' };
function pos(face, r, c) {
  switch (face) {
    case 'U': return [c - 1, 1, r - 1];
    case 'D': return [c - 1, -1, 1 - r];
    case 'F': return [c - 1, 1 - r, 1];
    case 'B': return [1 - c, 1 - r, -1];
    case 'R': return [1, 1 - r, 1 - c];
    case 'L': return [-1, 1 - r, c - 1];
  }
}
function faceRC(p, n) {
  const face = FACE_OF_NORMAL[n.join(',')];
  const [x, y, z] = p;
  switch (face) {
    case 'U': return ['U', z + 1, x + 1];
    case 'D': return ['D', 1 - z, x + 1];
    case 'F': return ['F', 1 - y, x + 1];
    case 'B': return ['B', 1 - y, 1 - x];
    case 'R': return ['R', 1 - y, 1 - z];
    case 'L': return ['L', 1 - y, z + 1];
  }
}
const idx = (face, r, c) => 9 * FACES.indexOf(face) + 3 * r + c;
function rotMats() {
  const mats = [];
  const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const p of perms)
    for (const s of [1, -1])
      for (const t of [1, -1])
        for (const u of [1, -1]) {
          const sign = (p[0] === 0 && p[1] === 1) || (p[0] === 1 && p[1] === 2) || (p[0] === 2 && p[1] === 0) ? 1 : -1;
          if (sign * s * t * u !== 1) continue;
          const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
          M[p[0]][0] = s; M[p[1]][1] = t; M[p[2]][2] = u;
          mats.push(M);
        }
  return mats;
}
const applyMat = (M, v) => [
  M[0][0] * v[0] + M[0][1] * v[1] + M[0][2] * v[2],
  M[1][0] * v[0] + M[1][1] * v[1] + M[1][2] * v[2],
  M[2][0] * v[0] + M[2][1] * v[1] + M[2][2] * v[2],
];
const transpose = (M) => [[M[0][0], M[1][0], M[2][0]], [M[0][1], M[1][1], M[2][1]], [M[0][2], M[1][2], M[2][2]]];
// Face permutation induced by a rotation: old face letter -> new face letter.
function facePerm(M) {
  const pi = {};
  for (const f of FACES) pi[f] = FACE_OF_NORMAL[applyMat(M, NORM[f]).join(',')];
  return pi;
}
// The facelet string of the cube rotated by M.
function rotateFacelets(s, M) {
  const Mi = transpose(M);
  const pi = facePerm(M);
  const out = new Array(54);
  for (const g of FACES)
    for (let r = 0; r < 3; r++)
      for (let c = 0; c < 3; c++) {
        const p2 = applyMat(Mi, pos(g, r, c));
        const n2 = applyMat(Mi, NORM[g]);
        const [f2, r2, c2] = faceRC(p2, n2);
        out[idx(g, r, c)] = pi[s[idx(f2, r2, c2)]];
      }
  return out.join('');
}
// Map a move list found on the rotated cube back to the original cube's frame.
function mapBack(moves, M) {
  const pi = facePerm(M);
  const invPi = {};
  for (const f of FACES) invPi[pi[f]] = f;
  return moves.map((m) => invPi[FACES[(m / 3) | 0]] + ['', '2', "'"][m % 3]).join(' ');
}

const MATS = rotMats(); // 24 rotations, identity first (perms[0] with s=t=u=1)
initTables();

for (const id of readdirSync(I).sort()) {
  const facelets = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
  const cube = Cube.fromFacelets(facelets);
  if (cube === null) throw new Error(`${id}/cube.txt names no cube`);

  let bestMoves = null; // move numbers in the rotated frame of bestMat
  let bestLen = Infinity;
  let bestMat = MATS[0];

  // Phase A: all 24 orientations; try 20 moves first, fall back to 22.
  for (let k = 0; k < MATS.length; k++) {
    // The identity orientation (k=0) always runs so every cube gets a solution.
    if (k > 0 && spentTotal + CAP_20 > GLOBAL_NODES) break;
    const M = MATS[k];
    const rot = Cube.fromFacelets(rotateFacelets(facelets, M));
    let r = solve(rot, { maxLength: 20, nodes: CAP_20, first: true });
    spentTotal += r.nodes;
    if (!r.moves) {
      r = solve(rot, { maxLength: 22, nodes: CAP_22, first: true });
      spentTotal += r.nodes;
    }
    if (r.moves && r.moves.length < bestLen) {
      bestLen = r.moves.length;
      bestMat = M;
      bestMoves = r.moves;
    }
  }
  // Phase B: deepen the best orientation while the budget allows.
  if (bestMoves !== null) {
    let target = bestLen - 1;
    while (target >= MIN_TARGET && spentTotal + CAP_B <= GLOBAL_NODES) {
      const rot = Cube.fromFacelets(rotateFacelets(facelets, bestMat));
      const r = solve(rot, { maxLength: target, nodes: CAP_B, first: true });
      spentTotal += r.nodes;
      if (!r.moves) break;
      bestLen = r.moves.length;
      bestMoves = r.moves;
      target = bestLen - 1;
    }
  }

  // Fallback: plain first solution on the unrotated cube (should never trigger).
  if (bestMoves === null) {
    const r = solve(cube, { maxLength: 22, first: true });
    spentTotal += r.nodes;
    bestMoves = r.moves ?? [];
    bestMat = MATS[0];
  }

  let text = mapBack(bestMoves, bestMat);
  // Defensive check: the mapped moves must solve the original cube.
  const check = cube.clone().apply(parseMoves(text));
  if (!check.isSolved()) {
    const r = solve(cube, { maxLength: 22, first: true });
    text = (r.moves ?? []).map(moveName).join(' ');
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), text + '\n');
}
