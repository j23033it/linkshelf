"""Validate the archive and exported IPA before TestFlight upload."""

import plistlib
import subprocess
import sys
from pathlib import Path


def verify(target: Path) -> None:
    info = plistlib.loads((target / "Info.plist").read_bytes())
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
