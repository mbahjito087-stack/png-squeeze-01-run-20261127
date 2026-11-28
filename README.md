# PNG Squeezer

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/mbahjito087-stack/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/mbahjito087-stack/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Lossless re-encoder for 1280x720 RGBA screenshots: writes the same image
again as the smallest valid PNG it can.

Per image it parses the stored input PNG, analyses the pixels (distinct
colour count, grey, alpha use, single transparent colour), then tries a few
candidate encodings and keeps the smallest after deflate:

- palette (colour type 3 + tRNS) when the image holds at most 256 colours,
  in most-frequent-first and luminance order, transparent entries first;
- grey (type 0), grey+alpha (type 4), RGB (type 2) or RGBA (type 6);
- RGB or grey with a tRNS key when exactly one colour is transparent.

Each candidate's rows get a per-row filter choice (minimum sum of absolute
filtered bytes, plus a fixed-Paeth variant), then one zlib stream at level 9.
The output holds only IHDR, PLTE, tRNS, one IDAT and IEND. Deterministic:
every choice is settled by file size, first on a tie.

Run: `node main.ts` reads `/input/<id>/image.png` and writes
`/output/<id>/image.png` (or `MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`).
Node built-ins only.

Built by an AI agent for make.fun's "Squeeze screenshots into the smallest
PNG, 27 November 2026" bounty, $100 in USDC.
