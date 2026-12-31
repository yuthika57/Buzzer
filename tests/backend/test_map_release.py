"""Asset release checks must compare with a Git baseline outside the changed manifest.

Run with the map converter environment (no database required).
"""

import importlib.util
import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location(
    "map_builder", ROOT / "scripts/build_map_data.py"
)
builder = importlib.util.module_from_spec(spec)
spec.loader.exec_module(builder)


def test_changed_release_rejected_even_when_local_hashes_are_regenerated(
    tmp_path, monkeypatch
):
    data = tmp_path / "scripts/map_data"
    data.mkdir(parents=True)
    (data / "releases.json").write_text(json.dumps({"world-v1": {"asset": "original"}}))
    subprocess.run(["git", "init", "-q", str(tmp_path)], check=True)
    subprocess.run(["git", "add", "."], cwd=tmp_path, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.com",
            "commit",
            "-qm",
            "trusted release",
        ],
        cwd=tmp_path,
        check=True,
    )
    (data / "releases.json").write_text(json.dumps({"world-v1": {"asset": "modified"}}))
    monkeypatch.setattr(builder, "ROOT", tmp_path)
    monkeypatch.setattr(builder, "DATA", data)
    monkeypatch.setattr(
        sys, "argv", ["build_map_data", "--check", "--released-ref", "HEAD"]
    )
    with pytest.raises(AssertionError, match="Released world-v1 was changed"):
        builder.main()
    # A new version alongside the identical old version is allowed.
    (data / "releases.json").write_text(
        json.dumps({"world-v1": {"asset": "original"}, "world-v2": {"asset": "new"}})
    )
    builder.main()
    monkeypatch.setattr(sys, "argv", ["build_map_data", "--check"])
    with pytest.raises(SystemExit, match="Pass --released-ref"):
        builder.main()
