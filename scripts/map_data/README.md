# Versioned T7 map assets

`world-v1.json` is the explicit 195-country roster (193 UN members plus the Holy See
and Palestine), source-feature mapping, display names, fixed viewport definitions,
focus points and curated tiny-marker offsets. Countries outside that roster are
visible background and cannot be selected. This is a classroom selection catalog,
not a statement about sovereignty or disputed boundaries.

The two source ZIPs are Natural Earth **5.1.1**, 1:50m Admin 0 Countries and Admin 0
Tiny Countries. Their original download URLs, versions and SHA-256 hashes are in the
manifest. Natural Earth data is public domain; see [terms of use](https://www.naturalearthdata.com/about/terms-of-use/)
and [source downloads](https://www.naturalearthdata.com/downloads/50m-cultural-vectors/).
No runtime CDN or map service is required.

Create a virtual environment, install `requirements.txt`, then run from the repo root:

```sh
python scripts/build_map_data.py
python scripts/build_map_data.py --check --released-ref <trusted-base-commit>
```

The generator preserves every polygon component and hole. It changes ring winding
for D3's spherical convention (clockwise exteriors), not geography. Country IDs use
the manifest rather than Natural Earth's sometimes non-ISO IDs: SSD maps to SDS,
PSE to PSX, and VAT is explicit. Unmapped source features have a null selectable ID.
Catalogs are identical in backend, host and player; only the player bundles geometry.

Tiny-country points and offsets remain in the immutable catalog as historical metadata,
with documented main-island overrides for Marshall Islands and Seychelles. The current
renderer draws and selects only the preserved polygons. Deep bounded zoom replaces marker
circles, leader lines and letter insets. Focus points still support Show selection/results;
there is no player name list.

`releases.json` fingerprints the canonical manifest, original ZIPs and every generated
output. The check compares them with an earlier Git manifest supplied from outside
the patch, then independently verifies regeneration/copy parity. CI uses the merge
request's base SHA and fails if it is missing. A verified pre-T7 commit provides the
empty initial baseline. Once tracked, `--check` requires an explicit baseline; simply
changing hashes alongside a released asset is insufficient. Keep old versions intact;
add a new manifest/version for future data changes and extend runtime version dispatch.

Reachability fixtures are in `tests/browser/data/map-witnesses.json`, using the
independent Natural Earth populated-places 5.1.2 layer. The browser test imports the
production Canvas and observes its real callback after geographic pointer actions.


As of 2026-10-03, the renderer uses only existing polygon geometry. Marker/offset fields
remain frozen provenance/navigation metadata; they are no longer painted or selectable
as separate targets. d3-zoom reaches 4096× to expose real microstate polygons.
