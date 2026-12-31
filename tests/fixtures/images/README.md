# T8 image fixtures

All committed fixtures are original procedural artwork drawn for this repository, without
external artwork or embedded metadata. Browser tests upload/import them through the real
lossless WebP normalization endpoint.

- `shapes.png`: 320 × 180 RGB; red square and blue circle on a neutral background.
- `landmark-clue.png`: 300 × 180 RGB; a Japanese flag drawn with a white rectangle and red disc.
- `transparent.png`: 240 × 180 RGBA; translucent blue circle and yellow triangle with transparent margins.

The v2 sample embeds lossless WebP versions of these same pixels. Animated, malformed,
and oversized decoder inputs are constructed in test memory rather than committed.
