"""Build the architecture diagram, both themes.

    python3 scripts/build-diagram.py
"""

import pathlib
import sys

sys.path.insert(
    0, str(pathlib.Path.home() / ".agents/skills/cloudflare-diagrams/assets")
)

from cfdiagram import render_model

OUT = pathlib.Path(__file__).resolve().parent.parent / "src/assets"

MODEL = {
    "title": "Playwright screenshot architecture",
    "description": (
        "A user calls a Worker, which launches Browser Run with Playwright to "
        "navigate a web page and returns a PNG."
    ),
    "layout": {"per_row": 4, "band_top": 34},
    "nodes": [
        {
            "key": "user",
            "icon": "person",
            "title": "User",
            "inside": False,
            "external": True,
        },
        {
            "key": "worker",
            "icon": "workers",
            "title": "Workers",
            "sub": "screenshot-worker",
        },
        {
            "key": "browser",
            "icon": "browser-run",
            "title": "Browser Run",
        },
        {
            "key": "page",
            "icon": "globe",
            "title": "Web page",
            "inside": False,
            "external": True,
        },
    ],
    "flows": [
        {"from": "user", "to": "worker", "label": "GET /"},
        {"from": "worker", "to": "browser", "label": "launch", "sub": "playwright"},
        {"from": "browser", "to": "page", "label": "navigates"},
        {
            "from": "worker",
            "to": "user",
            "label": "returns image/png",
            "route": "above",
            "offset": 20,
            "dashed": True,
            "tone": "ok",
            "annotation": True,
        },
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
