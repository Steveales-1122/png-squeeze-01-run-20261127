[![competition](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Steveales-1122/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Steveales-1122/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

**PNG Squeeze — Lossless Optimizer** — rewrites each 1280×720 screenshot as the
smallest lossless PNG it can find, in one deterministic run over the whole set
of 8, inside the 60-second wall budget.

## How it works

1. **Decode** the stored input PNG to raw RGBA (all five PNG filters undone).
2. **Analyse** the pixels: opaque? grey? at most 256 distinct colours? one
   fully-transparent colour usable as a tRNS key?
3. **Try every lossless form**: palette (colour type 3 + tRNS) in two entry
   orders when the image has ≤ 256 colours; grey (0), grey+alpha (4), RGB (2)
   or RGBA (6) otherwise — dropping the alpha channel when every pixel is
   opaque, or replacing it with a tRNS key when only one transparent colour
   exists.
4. **Filter each row five ways at once** and build eight candidate streams per
   form: one fixed filter (0–4), the per-row minimum-sum choice, the
   fewest-distinct-byte-pairs choice, and a brute-force choice (each filter
   compressed by zlib level 4 after the 32 KiB already written).
5. **Screen** every candidate with zlib level 6, re-compress the best two at
   level 9 (default and filtered strategies), and keep the smallest total file
   including PLTE/tRNS overhead.
6. **Write** IHDR (+ PLTE / tRNS) + one IDAT + IEND, bit depth 8, not
   interlaced — exactly what the checker reads. Every pixel, including a fully
   transparent pixel's colour, decodes back exactly.

## Run it

```sh
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Node 22, standard library only, no dependencies, no network, no clock, no
randomness — two runs write byte-identical output.
