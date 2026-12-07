# Rubik's Cube Solver — make.fun bounty entry

A dependency-free Kociemba two-phase solver in a single file (`main.ts`,
plain JavaScript syntax, runs directly with `node main.ts` — no build step,
no packages).

## How to run

The program reads cube definitions and prints one solution line per cube
(moves in Singmaster notation, HTM metric, space-separated):

- If `./input/` contains sub-directories with `cube.txt` files, every such
  instance is solved in name order.
- Else if `./cube.txt` exists in the working directory, that single cube is
  solved.
- A file or directory path may also be passed as the first CLI argument.

Each `cube.txt` holds the 54 facelets in Kociemba order
(U1..U9, R1..R9, F1..F9, D1..D9, L1..L9, B1..B9).

## Algorithm

- Facelet → cubie conversion; cubie-level move tables derived from a 3D
  geometric facelet model (verified against the specification's move
  conventions).
- Coordinates: twist (2187), flip (2048), slice (495), corner permutation
  (40320), UD-edge permutation (40320), slice permutation (24).
- Four BFS pruning tables are generated at start-up (~1–2 s, ~7 MB):
  (slice, twist), (slice, flip), (slicePerm, cornerPerm),
  (slicePerm, edgePerm).
- Phase 1 solutions are enumerated by increasing depth; every phase-1
  solution is completed with a phase-2 IDA\* search whenever it can beat the
  incumbent, so the search keeps improving the total move count instead of
  stopping at the first solution. The same optimisation runs on the inverse
  cube and the better result wins.
- Search effort is governed by fixed node budgets (never by wall clock),
  so output is byte-for-byte deterministic across runs. When solving a
  set, every instance gets a base budget and nodes an easy instance does
  not use roll over to later instances; total work is strictly bounded.

## Local measurements

On 30 random scrambles generated exactly like the contest specification
(16–18 HTM moves, no cancelling neighbours):

- optimised solver: **17.9 moves average** (par average 15.2)
- first-solution two-phase strategy (same code path, no optimisation loop):
  22.3 moves average
- wall time: median ≈ 1.2 s per cube on one core, worst ≈ 2.3 s.

End-to-end CLI check on a 10-cube set (`input/i001..i010/cube.txt`):
16.3 moves average, every line verified to solve its cube, two consecutive
runs byte-identical, ≈ 11–19 s total including table generation — well
inside the 60 s set budget.

Correctness is covered by a local test suite: specification move anchors,
move-group identities ((R U R' U')⁶ = identity, every face turn has order 4),
facelet↔cubie round-trips on 200 scrambles, and verification that every
emitted solution actually solves its cube.
