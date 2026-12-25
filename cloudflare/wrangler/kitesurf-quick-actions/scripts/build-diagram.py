"""Build the architecture diagram, both themes.

    python3 scripts/build-diagram.py

User and Web page sit outside the Cloudflare boundary on the top row. The
Worker calls Browser Run's quickAction() binding directly (Kitesurf by default,
or Chromium when requested) — no Playwright library in the Worker. The /json
action also invokes Workers AI internally for structured extraction.
"""

import pathlib
import sys

sys.path.insert(
    0, str(pathlib.Path.home() / ".agents/skills/cloudflare-diagrams/assets")
)

from cfdiagram import render_model

OUT = pathlib.Path(__file__).resolve().parent.parent / "src/assets"
OUT.mkdir(parents=True, exist_ok=True)

MODEL = {
    "title": "Kitesurf Quick Actions on Browser Run",
    "description": (
        "A zero-dependency Worker calls Browser Run quickAction() endpoints on Kitesurf "
        "(or Chromium) to extract JSON, accessibility trees, Markdown, or screenshots from a page."
    ),
    "nodes": [
        {
            "key": "user",
            "icon": "person",
            "title": "User",
            "inside": False,
            "external": True,
            "position": [0, 0],
        },
        {
            "key": "worker",
            "icon": "workers",
            "title": "Workers",
            "sub": "kitesurf-quick-actions",
            "position": [1, 0],
        },
        {
            "key": "browser",
            "icon": "browser-run",
            "title": "Browser Run",
            "sub": "Kitesurf / Chromium",
            "position": [2, 0],
        },
        {
            "key": "page",
            "icon": "globe",
            "title": "Web page",
            "inside": False,
            "external": True,
            "position": [3, 0],
        },
        {
            "key": "ai",
            "icon": "workers-ai",
            "title": "Workers AI",
            "sub": "used by /json",
            "position": [2, 1],
        },
    ],
    "flows": [
        {"from": "user", "to": "worker", "label": "GET /<action>", "sub": "json, tree, markdown"},
        {"from": "worker", "to": "browser", "label": "quickAction()", "sub": "browser: kitesurf"},
        {"from": "browser", "to": "page", "label": "renders", "sub": "networkidle0"},
        {
            "from": "browser",
            "to": "ai",
            "label": "extracts JSON",
            "sub": "for /json",
            "arrow": "both",
            "dashed": True,
        },
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
