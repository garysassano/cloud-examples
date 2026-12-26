"""Build the architecture diagram, both themes.

    python3 scripts/build-diagram.py

User and WebMCP site sit outside the Cloudflare boundary at either end of the
top row. Inside the boundary, the Worker opens a Chrome Lab session over raw
CDP WebSocket (no Playwright bundle) and consults Workers AI on every step as
the page dynamically registers WebMCP tools.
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
    "title": "Workers AI WebMCP browser agent on Browser Run",
    "description": (
        "A Worker opens a Chrome Lab or Kitesurf session on Browser Run over raw CDP WebSocket, "
        "discovers the page's WebMCP tools, and lets Gemma 4 26B on Workers AI invoke them."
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
            "sub": "webmcp-ai-sdk",
            "position": [1, 0],
        },
        {
            "key": "browser",
            "icon": "browser-run",
            "title": "Browser Run",
            "sub": "Chrome Lab / Kitesurf",
            "position": [2, 0],
        },
        {
            "key": "page",
            "icon": "globe",
            "title": "WebMCP site",
            "inside": False,
            "external": True,
            "position": [3, 0],
        },
        {
            "key": "ai",
            "icon": "workers-ai",
            "title": "Workers AI",
            "sub": "gemma-4-26b-a4b-it",
            "position": [1, 1],
        },
    ],
    "flows": [
        {"from": "user", "to": "worker", "label": "GET /", "sub": "or /tools"},
        {"from": "worker", "to": "browser", "label": "WebMCP", "sub": "over CDP"},
        {
            "from": "browser",
            "to": "page",
            "label": "discovers &",
            "sub": "invokes tools",
        },
        {
            "from": "worker",
            "to": "ai",
            "label": "picks each",
            "sub": "WebMCP tool",
            "arrow": "both",
        },
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
