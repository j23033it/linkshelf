"""Validate the archive and exported IPA before TestFlight upload."""

import plistlib
import re
import subprocess
import sys
from pathlib import Path


def verify(target: Path) -> None:
    info = plistlib.loads((target / "Info.plist").read_bytes())
    for key, pattern in (
        ("DTSDKName", r"iphoneos(\d+)(?:\.\d+)*"),
        ("DTPlatformVersion", r"(\d+)(?:\.\d+)*"),
    ):
        value = info.get(key)
        match = re.fullmatch(pattern, value, re.ASCII) if isinstance(value, str) else None
        if not match or int(match[1]) < 27:
            sys.exit(f"{target}: expected {key} for iOS SDK 27 or newer, got {value!r}")

    if info.get("UIDeviceFamily") != [1]:
        sys.exit(f"{target}: expected iPhone only, got {info.get('UIDeviceFamily')}")
    if not (target / "PrivacyInfo.xcprivacy").is_file():
        sys.exit(f"{target}: missing PrivacyInfo.xcprivacy")
    xml = subprocess.check_output(
        ["codesign", "-d", "--entitlements", "-", "--xml", str(target)]
    )
    groups = plistlib.loads(xml).get("com.apple.security.application-groups", [])
    if "group.xyz.0030514.linkshelf" not in groups:
        sys.exit(f"{target}: missing linkshelf App Group")


if __name__ == "__main__":
    app = Path(sys.argv[1])
    verify(app)
    verify(app / "PlugIns/LinkshelfShareExtension.appex")
