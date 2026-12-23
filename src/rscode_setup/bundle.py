"""`rscode-setup bundle`: config/ and our own extensions, as the one folder `uvx kixit rscode` applies."""

import argparse
import json
import shutil
import subprocess
import zipfile
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from xml.sax.saxutils import escape

from kixit.adapters.machine import find

ROOT = Path(__file__).resolve().parents[2]
CONFIG = ROOT / "config"
# Our own extensions, by the folder of their source.
OWN = {
    "mde-pach.devkit": "extension",
    "a-devkit.early": "extension-early",
    "vscode.github-authentication": "extension-github",
}


def bundle(target: Path, version: str, bun: str) -> None:
    """Writes the bundle in `target`, an empty or missing folder."""
    target.mkdir(parents=True, exist_ok=True)
    for name in ("extensions.json", "settings.jsonc", "tools.toml"):
        shutil.copy(CONFIG / name, target / name)
    ignore = shutil.ignore_patterns(".ruff_cache")
    shutil.copytree(CONFIG / "home", target / "home", ignore=ignore, dirs_exist_ok=True)
    own: dict[str, dict[str, str]] = {}
    for ext, folder in OWN.items():
        vsix, ext_version = pack_extension(ROOT / folder, target, bun)
        own[ext] = {"version": ext_version, "file": vsix.name}
    about = {"version": version, **json.loads((CONFIG / "setup.json").read_text(encoding="utf-8")), "own": own}
    (target / "bundle.json").write_text(json.dumps(about, indent=2) + "\n", encoding="utf-8")


def pack_extension(source: Path, target: Path, bun: str) -> tuple[Path, str]:
    """One of our extensions with its dependencies in one file, built by Bun."""
    if (source / "bun.lock").exists():
        subprocess.run([bun, "install", "--frozen-lockfile"], cwd=source, stdout=subprocess.DEVNULL, check=True)
    build = [bun, "build", "src/extension.js", "--target=bun", "--format=cjs", "--external=vscode"]
    code = subprocess.run(build, cwd=source, stdout=subprocess.PIPE, check=True).stdout
    manifest = json.loads((source / "package.json").read_text(encoding="utf-8"))
    files = {"package.json": (source / "package.json").read_bytes(), "dist/extension.js": code}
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


def main() -> None:
    parser = argparse.ArgumentParser(prog="rscode-setup")
    sub = parser.add_subparsers(dest="command", required=True)
    cmd = sub.add_parser("bundle", help="what `uvx kixit rscode --from FOLDER` applies")
    cmd.add_argument("folder", type=Path)
    cmd.add_argument("--version", default="checkout")
    args = parser.parse_args()
    editor = find().editor
    bun = str(editor.bun) if editor else shutil.which("bun")
    if bun is None:
        parser.error("bun builds the extensions: install rscode, which brings it, or bun itself (https://bun.sh)")
    bundle(args.folder, args.version, bun)
