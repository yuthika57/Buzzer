#!/usr/bin/env python3
"""Reproduce T7 map assets; check immutable releases against a trusted Git commit."""

import argparse
import hashlib
import json
from pathlib import Path
import subprocess

import shapefile
from shapely.geometry import shape, mapping
from shapely.geometry.polygon import orient

ROOT = Path(__file__).resolve().parents[1]
DATA = ROOT / "scripts/map_data"


def encoded(value):
    return (
        json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        + "\n"
    ).encode()


def digest(data):
    return hashlib.sha256(data).hexdigest()


def generate(version):
    manifest_path = DATA / f"{version}.json"
    manifest = json.loads(manifest_path.read_text())
    fingerprints = {
        str(manifest_path.relative_to(ROOT)): digest(manifest_path.read_bytes())
    }
    for source in manifest["sources"]:
        path = DATA / "sources" / source["file"]
        actual = digest(path.read_bytes())
        assert actual == source["sha256"], f"Source checksum mismatch: {path}"
        fingerprints[str(path.relative_to(ROOT))] = actual
    countries = manifest["countries"]
    ids = {c["countryId"] for c in countries}
    assert len(ids) == len(countries) == 195
    assert all(c["view"] in manifest["views"] for c in countries), (
        "Unknown navigation view"
    )
    assert all(c["name"] and len(c["focus"]) == 2 for c in countries)
    sources = {s: c["countryId"] for c in countries for s in c["sourceIds"]}
    features = []
    seen = set()
    reader = shapefile.Reader(str(DATA / "sources/ne_50m_admin_0_countries.zip"))
    for item in reader.shapeRecords():
        source_id = item.record["ADM0_A3"]
        country_id = sources.get(source_id)
        seen.add(source_id)
        assert country_id or source_id in manifest["backgroundSourceIds"]
        geo = shape(item.shape.__geo_interface__)
        # D3 uses clockwise exterior rings (opposite RFC7946), counterclockwise holes.
        if geo.geom_type == "Polygon":
            geo = orient(geo, sign=-1)
        else:
            geo = type(geo)([orient(p, sign=-1) for p in geo.geoms])
        features.append(
            {
                "type": "Feature",
                "properties": {"countryId": country_id},
                "geometry": mapping(geo),
            }
        )
    assert set(sources) <= seen
    catalog = encoded(
        {"mapVersion": version, "views": manifest["views"], "countries": countries}
    )
    outputs = {
        f"{prefix}/data/maps/{version}/catalog.json": catalog
        for prefix in ("backend/app", "frontend/player/src", "frontend/host/src")
    }
    outputs[f"frontend/player/src/data/maps/{version}/countries.geojson.json"] = (
        encoded({"type": "FeatureCollection", "features": features})
    )
    fingerprints.update({path: digest(data) for path, data in outputs.items()})
    return outputs, fingerprints


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    parser.add_argument(
        "--released-ref",
        help="Trusted earlier release commit; required once releases.json is tracked in HEAD",
    )
    args = parser.parse_args()
    releases_path = DATA / "releases.json"
    releases = json.loads(releases_path.read_text()) if releases_path.exists() else {}
    if args.check:
        tracked = (
            subprocess.run(
                ["git", "cat-file", "-e", "HEAD:scripts/map_data/releases.json"],
                cwd=ROOT,
                capture_output=True,
            ).returncode
            == 0
        )
        if tracked and not args.released_ref:
            raise SystemExit(
                "Pass --released-ref from outside this patch (the merge-request base or a prior release commit)"
            )
        ref = args.released_ref or "HEAD"
        verified = subprocess.run(
            ["git", "rev-parse", "--verify", f"{ref}^{{commit}}"],
            cwd=ROOT,
            capture_output=True,
        )
        if verified.returncode:
            raise SystemExit("Trusted release commit could not be resolved")
        prior = subprocess.run(
            ["git", "show", f"{ref}:scripts/map_data/releases.json"],
            cwd=ROOT,
            capture_output=True,
        )
        if prior.returncode == 0:
            trusted = json.loads(prior.stdout)
            for version, fingerprint in trusted.items():
                assert releases.get(version) == fingerprint, (
                    f"Released {version} was changed; create a new version"
                )
        else:
            # A verified pre-T7 commit is the empty baseline for the first release.
            exists = subprocess.run(
                ["git", "ls-tree", ref, "scripts/map_data/releases.json"],
                cwd=ROOT,
                capture_output=True,
                check=True,
            )
            if exists.stdout.strip():
                raise SystemExit("Trusted release manifest could not be read")
    for path in sorted(DATA.glob("world-*.json")):
        outputs, fingerprints = generate(path.stem)
        if args.check:
            assert releases.get(path.stem) == fingerprints, (
                f"Release fingerprints drifted: {path.stem}"
            )
        elif path.stem in releases:
            assert releases[path.stem] == fingerprints, (
                "Released assets are immutable; use a new version"
            )
        else:
            releases[path.stem] = fingerprints
        for name, data in outputs.items():
            dest = ROOT / name
            if args.check:
                assert dest.read_bytes() == data, f"Generated asset drift: {name}"
            else:
                dest.parent.mkdir(parents=True, exist_ok=True)
                dest.write_bytes(data)
    if not args.check:
        releases_path.write_text(json.dumps(releases, indent=2, sort_keys=True) + "\n")
    print("Map assets, catalog parity and release fingerprints verified")


if __name__ == "__main__":
    main()
