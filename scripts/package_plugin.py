"""Build the installable Better Notebooks plugin archive from the repository."""

import json
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile


def package_plugin(root: Path) -> Path:
    """Archive plugin files from root (Path) and return the ZIP path (Path)."""
    version = json.loads((root / "plugin.json").read_text())["version"]
    target = root / "release" / f"better-notebooks-{version}.zip"
    target.parent.mkdir(exist_ok=True)
    with ZipFile(target, "w", ZIP_DEFLATED) as archive:
        archive.write(root / "plugin.json", "plugin.json")
        for directory in ("webapps", "code-env", "python-lib"):
            for path in sorted((root / directory).rglob("*")):
                relative = path.relative_to(root)
                if path.is_file() and not any(part.startswith(".") or part == "__pycache__" for part in relative.parts):
                    archive.write(path, relative.as_posix())
    return target


if __name__ == "__main__":
    print(package_plugin(Path(__file__).resolve().parents[1]))
