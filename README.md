# png-squeeze-01-run-20261127

Lossless PNG re-encoder for make.fun png-squeeze-01: colour-type reduction
(palette / grey / RGB / RGBA, tRNS key for a single transparent value),
per-row adaptive filtering plus all-Paeth, zlib level 9 under three
strategies, smallest exact PNG wins. Single file, Node 22, no dependencies.

Run: `node main.ts` with MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR set.
