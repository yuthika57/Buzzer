# Independent map witnesses

`ne_50m_populated_places.zip` is Natural Earth 5.1.2, downloaded from the URL and verified
against the SHA-256 in `map-witnesses.json`. It is public-domain source data, separate from
the countries/tiny-country layers used to build the production map.

Each of the 195 rows records a named place's independent longitude/latitude, a continent
view, a zoom (default 4), and polygon targeting. The test projects that geographic
point into CSS coordinates, pans with real pointer input and observes the actual Canvas
callback. Country IDs are expected outcomes, not values injected into the control.

For coastal points outside the generalized 1:50m shoreline, `referencePoint` retains the
original independently sourced point and `point` records a manually reviewed inland
witness. These offsets are test navigation instructions, not changes to map geometry.
Nauru uses the independently published UN Trusteeship Council coordinates cited in its row.
The current renderer has no marker targets or letter chooser. Every witness selects actual
painted geometry after public wheel input. Tiny places use reviewed higher magnification,
up to 4096× for Vatican City. The 2026-10-03 revision preserves original independent place
coordinates in `referencePoint` and records inland offsets for 11 former marker witnesses
whose place point falls outside the generalized polygon. Tests save their selected-shape
screenshots for review; no production geometry or country coverage was altered.

The production marker exceptions for Marshall Islands and Seychelles use the countries
layer's main-island label coordinates; the independent witness remains Majuro/Victoria in
the populated-places layer. This avoids treating two copies of a generated focus point as
independent reachability evidence.
