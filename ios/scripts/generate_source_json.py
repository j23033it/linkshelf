#!/usr/bin/env python3
"""Generate SideStore / AltStore compatible source.json for linkshelf iOS builds."""

from __future__ import annotations

import argparse
import json
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def load_previous_versions(path: Path | None) -> list[dict[str, Any]]:
    if path is None or not path.exists():
        return []
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        apps = data.get("apps", [])
        if apps and isinstance(apps[0], dict):
            versions = apps[0].get("versions", [])
            if isinstance(versions, list):
                return [v for v in versions if isinstance(v, dict)]
    except Exception:
        return []
    return []


def build_source(
    *,
    repo: str,
    version: str,
    build_version: str,
    ipa_filename: str,
    ipa_size: int,
    release_tag: str,
    description: str,
    previous_versions: list[dict[str, Any]],
    max_history: int = 5,
) -> dict[str, Any]:
    now_iso = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    download_url = f"https://github.com/{repo}/releases/download/{release_tag}/{ipa_filename}"
    icon_url = f"https://raw.githubusercontent.com/{repo}/main/public/icon-512.png"

    latest_entry: dict[str, Any] = {
        "version": version,
        "buildVersion": build_version,
        "date": now_iso,
        "localizedDescription": description,
        "downloadURL": download_url,
        "size": ipa_size,
        "minOSVersion": "17.0",
    }

    filtered_prev = [
        v
        for v in previous_versions
        if not (str(v.get("version")) == version and str(v.get("buildVersion")) == build_version)
    ]
    versions = [latest_entry] + filtered_prev[: max(0, max_history - 1)]

    return {
        "name": "linkshelf",
        "identifier": "xyz.0030514.linkshelf.source",
        "subtitle": "linkshelf iOS 公式テスト配布ソース",
        "description": "linkshelf の iOS ネイティブアプリを SideStore からワンタップ更新するための配布ソースです。",
        "iconURL": icon_url,
        "tintColor": "#2f6fde",
        "featuredApps": ["xyz.0030514.linkshelf"],
        "apps": [
            {
                "name": "linkshelf",
                "bundleIdentifier": "xyz.0030514.linkshelf",
                "developerName": "linkshelf",
                "subtitle": "あとで読む・AI 要約ブックマーク",
                "localizedDescription": "X のポストや Web 記事を保存し、AI で要約・タグ付けして整理できる自分専用ブックマークアプリです。",
                "iconURL": icon_url,
                "tintColor": "#2f6fde",
                "category": "productivity",
                "version": version,
                "versionDate": now_iso,
                "versionDescription": description,
                "downloadURL": download_url,
                "size": ipa_size,
                "versions": versions,
                "appPermissions": {
                    "entitlements": ["com.apple.security.application-groups"],
                    "privacy": {},
                },
            }
        ],
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--repo", required=True, help="owner/repo")
    parser.add_argument("--version", required=True, help="Marketing version (e.g. 0.1.0)")
    parser.add_argument("--build-version", required=True, help="Build number (e.g. 42)")
    parser.add_argument("--ipa-filename", required=True, help="IPA asset filename")
    parser.add_argument("--ipa-size", required=True, type=int, help="IPA size in bytes")
    parser.add_argument("--release-tag", required=True, help="GitHub release tag")
    parser.add_argument("--description", required=True, help="Release notes for this build")
    parser.add_argument("--previous", type=Path, default=None, help="Optional existing source.json")
    parser.add_argument("--output", required=True, type=Path, help="Output source.json path")
    args = parser.parse_args()

    previous_versions = load_previous_versions(args.previous)
    source = build_source(
        repo=args.repo,
        version=args.version,
        build_version=args.build_version,
        ipa_filename=args.ipa_filename,
        ipa_size=args.ipa_size,
        release_tag=args.release_tag,
        description=args.description,
        previous_versions=previous_versions,
    )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(source, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
