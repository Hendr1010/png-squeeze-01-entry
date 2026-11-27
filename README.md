# Squeeze — smallest PNGs for screenshots

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/Hendr1010/png-squeeze-01-entry/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/Hendr1010/png-squeeze-01-entry/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Entry for the make.fun bounty **png-squeeze-01-run-20261127**: squeeze screenshots into the smallest PNG, losslessly.

## How it works

`main.ts` (Node 22, standard library only) reads each screenshot from `/input/<id>/image.png` and writes the smallest lossless PNG it can to `/output/<id>/image.png`:

1. **Form screen** — the image is tried as a palette (by count, then by luminance), grey, grey+alpha, RGB, or RGBA, with a tRNS key when one fully transparent value can stand in for an alpha channel. Each form is tried with every filter (fixed 0–4, minimum-sum, fewest-distinct-pairs, brute force), and the winner is the smallest under zlib level 6.
2. **Optimal-parse DEFLATE** — the winner's filtered bytes are compressed with an own zopfli-style deflater: dual hash chains (6-byte and 3-byte), a backward dynamic-programming parse that keeps, per length symbol, the longest match and the smallest-distance match, and length-limited Huffman codes (heap Huffman with a zlib-style overflow fix, verified to be a complete code — a balanced-tree fallback guarantees the stream is always decodable). Dynamic vs fixed Huffman is chosen by true emitted cost. Blocks are 300,000 bytes; the chain depth is tiered by filtered size so the whole set of 8 fits the 60-second wall.
3. **Self-check** — every output is decoded again and compared pixel-for-pixel with the input (including fully transparent pixels' RGB) before it is written; on any mismatch it falls back to zlib level 9 of the same filtered data, then to copying the input.

Practice set (the kit's 8 screenshots): **740,131** — i001 768.6, i002 734.6, i003 718.4, i004 735.6, i005 787.2, i006 708.2, i007 715.0, i008 753.5. House baseline (fixed-paeth) is 420,399; scale is 666,667.

Deterministic: no clock, no randomness, no environment-dependent choices — two runs produce byte-identical outputs.

## Run it locally

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

The PNG codec and the form/filter screen follow make.fun's own MIT kit code; see NOTICE.
