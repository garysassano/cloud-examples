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
    "title": "Durable Objects queue architecture",
    "description": (
        "A user calls a Worker, which routes to a Durable Object by name; "
        "the object publishes its own ID to a queue."
    ),
    "layout": {"per_row": 4},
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
            "sub": "my-worker",
        },
        {
            "key": "do",
            "icon": "durable-objects",
            "title": "Durable Objects",
            "sub": "MyDurableObject",
        },
        {
            "key": "queue",
            "icon": "queues",
            "title": "Queues",
            "sub": "my-queue",
        },
    ],
    "flows": [
        {"from": "user", "to": "worker", "label": "GET /", "sub": "?userId="},
        {"from": "worker", "to": "do", "label": "routes", "sub": "idFromName"},
        {"from": "do", "to": "queue", "label": "publishes", "sub": "its own id"},
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
