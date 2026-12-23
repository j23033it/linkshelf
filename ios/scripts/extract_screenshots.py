#!/usr/bin/env python3
"""Extract PNG screenshots from an Xcode .xcresult bundle."""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any


def sanitize(raw_name: str) -> str:
    cleaned = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in raw_name)
    return cleaned.strip("_") or "screenshot"


def export_via_modern_cli(xcresult: Path, prefix: str, output_dir: Path) -> int | None:
    """Use Xcode 16+ `xcresulttool export attachments` if supported."""
    with tempfile.TemporaryDirectory() as tmp:
        tmp_dir = Path(tmp)
        proc = subprocess.run(
            [
                "xcrun",
                "xcresulttool",
                "export",
                "attachments",
                "--path",
                str(xcresult),
                "--output-path",
                str(tmp_dir),
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            return None

        exported = 0
        manifest_path = tmp_dir / "manifest.json"
        if manifest_path.exists():
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            entries = manifest if isinstance(manifest, list) else []
            for entry in entries:
                attachments = entry.get("attachments", []) if isinstance(entry, dict) else []
                for item in attachments:
                    if not isinstance(item, dict):
                        continue
                    exported_file = item.get("exportedFileName")
                    suggested_name = item.get("suggestedHumanReadableName") or exported_file or "screen"
                    if not isinstance(exported_file, str):
                        continue
                    src = tmp_dir / exported_file
                    if src.exists() and src.suffix.lower() == ".png":
                        base = Path(str(suggested_name)).stem
                        dest = output_dir / f"{prefix}-{sanitize(base)}.png"
                        shutil.copy2(src, dest)
                        exported += 1

        if exported == 0:
            for idx, png in enumerate(sorted(tmp_dir.glob("*.png")), start=1):
                dest = output_dir / f"{prefix}-{idx:02d}-{sanitize(png.stem)}.png"
                shutil.copy2(png, dest)
                exported += 1
        return exported


def run_xcresulttool_legacy(xcresult: Path, obj_id: str | None = None) -> dict[str, Any]:
    cmd = ["xcrun", "xcresulttool", "get", "--legacy", "--format", "json", "--path", str(xcresult)]
    if obj_id is not None:
        cmd.extend(["--id", obj_id])
    out = subprocess.check_output(cmd, text=True)
    return json.loads(out)


def export_attachment_legacy(xcresult: Path, payload_id: str, output_path: Path) -> None:
    subprocess.check_call(
        [
            "xcrun",
            "xcresulttool",
            "export",
            "--legacy",
            "--type",
            "file",
            "--path",
            str(xcresult),
            "--id",
            payload_id,
            "--output-path",
            str(output_path),
        ]
    )


def walk_ids(node: Any, key_name: str, found: set[str]) -> None:
    if isinstance(node, dict):
        if key_name in node and isinstance(node[key_name], dict):
            value = node[key_name].get("_value")
            if isinstance(value, str):
                found.add(value)
        for v in node.values():
            walk_ids(v, key_name, found)
    elif isinstance(node, list):
        for item in node:
            walk_ids(item, key_name, found)


def walk_attachments(node: Any, attachments: list[tuple[str, str]]) -> None:
    if isinstance(node, dict):
        type_info = node.get("_type", {})
        if isinstance(type_info, dict) and type_info.get("_name") == "ActionTestAttachment":
            name = node.get("name", {}).get("_value", "")
            payload = node.get("payloadRef", {}).get("id", {}).get("_value", "")
            uti = node.get("uniformTypeIdentifier", {}).get("_value", "")
            if name and payload and ("png" in uti or "image" in uti):
                attachments.append((name, payload))
        for v in node.values():
            walk_attachments(v, attachments)
    elif isinstance(node, list):
        for item in node:
            walk_attachments(item, attachments)


def export_via_legacy_cli(xcresult: Path, prefix: str, output_dir: Path) -> int:
    root = run_xcresulttool_legacy(xcresult)

    tests_ref_ids: set[str] = set()
    walk_ids(root, "testsRef", tests_ref_ids)

    summary_ids: set[str] = set()
    for ref_id in tests_ref_ids:
        tree = run_xcresulttool_legacy(xcresult, ref_id)
        walk_ids(tree, "summaryRef", summary_ids)

    attachments: list[tuple[str, str]] = []
    for summary_id in summary_ids:
        summary = run_xcresulttool_legacy(xcresult, summary_id)
        walk_attachments(summary, attachments)

    exported = 0
    seen_names: set[str] = set()
    for raw_name, payload_id in attachments:
        filename = f"{prefix}-{sanitize(raw_name)}.png"
        if filename in seen_names:
            continue
        seen_names.add(filename)
        export_attachment_legacy(xcresult, payload_id, output_dir / filename)
        exported += 1
    return exported


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--xcresult", required=True, type=Path)
    parser.add_argument("--prefix", required=True)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()

    args.output_dir.mkdir(parents=True, exist_ok=True)
    count = export_via_modern_cli(args.xcresult, args.prefix, args.output_dir)
    if count is None:
        count = export_via_legacy_cli(args.xcresult, args.prefix, args.output_dir)
    print(f"Exported {count} screenshot(s) to {args.output_dir}")


if __name__ == "__main__":
    main()
