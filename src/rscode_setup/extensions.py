"""Pinned extensions: install from Open VSX through the rscode CLI, plus devkit packed from this repo."""

import json
import os
import subprocess
import zipfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from rscode_setup.platforms import BUN
from rscode_setup.profile import CLI_ENV, Profile

# Our own extensions, by the folder of their source.
OWN = {
    "mde-pach.devkit": "extension",
    "a-devkit.early": "extension-early",
    "vscode.github-authentication": "extension-github",
}
# Former ids of ours, removed where still installed.
RENAMED = ("mde-pach.devkit-testing",)


def _cli(profile: Profile, *args: str) -> str:
    """What the rscode command prints."""
    command = [*profile.cli(), *args]
    done = subprocess.run(
        command, capture_output=True, text=True, encoding="utf-8", check=False, env={**os.environ, **CLI_ENV}
    )
    if done.returncode:
        msg = f"rscode {' '.join(args)}: {(done.stderr or done.stdout).strip()}"
        raise RuntimeError(msg)
    return done.stdout


def installed(profile: Profile) -> dict[str, str]:
    out = _cli(profile, "--list-extensions", "--show-versions")
    pairs = (line.strip().rsplit("@", 1) for line in out.splitlines() if "@" in line)
    return {name.lower(): version for name, version in pairs}


def install(profile: Profile, spec: str) -> None:
    """`spec` is `publisher.name@version` or the path of a .vsix."""
    _cli(profile, "--install-extension", spec, "--force")


def uninstall(profile: Profile, ext: str) -> None:
    _cli(profile, "--uninstall-extension", ext)


def same(profile: Profile, vsix: Path, folder: str) -> bool:
    """Whether what is installed in `folder` is what the .vsix holds: a version of ours changes as we work on it."""
    code = "dist/extension.js"
    installed_code = profile.extensions_dir / folder / code
    with zipfile.ZipFile(vsix) as z:
        return installed_code.exists() and installed_code.read_bytes() == z.read(f"extension/{code}")


def pack_devkit(source: Path, target: Path) -> tuple[Path, str]:
    """One of our extensions with its dependencies in one file, built by the Bun that ships with rscode."""
    if (source / "bun.lock").exists():
        subprocess.run([BUN, "install", "--frozen-lockfile"], cwd=source, capture_output=True, check=True)
    build = [BUN, "build", "src/extension.js", "--target=bun", "--format=cjs", "--external=vscode"]
    bundle = subprocess.run(build, cwd=source, capture_output=True, check=True).stdout
    manifest = json.loads((source / "package.json").read_text())
    files = {"package.json": (source / "package.json").read_bytes(), "dist/extension.js": bundle}
    return pack(manifest, files, target), manifest["version"]


def pack(manifest: Mapping[str, Any], files: Mapping[str, bytes], target: Path) -> Path:
    """A VSIX is a zip: the extension under extension/, a vsixmanifest and a content-types file."""
    version: str = manifest["version"]
    vsix = target / f"{manifest['name']}-{version}.vsix"
    target.mkdir(parents=True, exist_ok=True)
    meta = f"""<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="{manifest["name"]}" Version="{version}" Publisher="{manifest["publisher"]}" />
    <DisplayName>{escape(manifest["displayName"])}</DisplayName>
    <Description xml:space="preserve">{escape(manifest["description"])}</Description>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="{manifest["engines"]["vscode"]}" />
    </Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
  </Assets>
</PackageManifest>
"""
    types = (
        '<?xml version="1.0" encoding="utf-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension=".json" ContentType="application/json" /><Default Extension=".js" '
        'ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>'
    )
    with zipfile.ZipFile(vsix, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("extension.vsixmanifest", meta)
        z.writestr("[Content_Types].xml", types)
        for name, content in files.items():
            z.writestr(f"extension/{name}", content)
    return vsix
