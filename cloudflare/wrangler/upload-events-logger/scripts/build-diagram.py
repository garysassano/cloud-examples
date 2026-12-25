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
    "title": "Upload events logger architecture",
    "description": (
        "A user uploads to R2, which notifies a queue; a Worker consumes "
        "batches and writes one JSON log per batch to another R2 bucket."
    ),
    "layout": {"per_row": 5},
    "nodes": [
        {
            "key": "user",
            "icon": "person",
            "title": "User",
            "inside": False,
            "external": True,
        },
        {
            "key": "upload",
            "icon": "r2",
            "title": "R2",
            "sub": "upload-bucket",
        },
        {
            "key": "queue",
            "icon": "queues",
            "title": "Queues",
            "sub": "upload-events",
        },
        {
            "key": "worker",
            "icon": "workers",
            "title": "Workers",
            "sub": "event-logger",
        },
        {
            "key": "log",
            "icon": "r2",
            "title": "R2",
            "sub": "log-bucket",
        },
    ],
    "flows": [
        {"from": "user", "to": "upload", "label": "PutObject"},
        {"from": "upload", "to": "queue", "label": "notifies"},
        {"from": "queue", "to": "worker", "label": "consumes", "sub": "100 / 5s"},
        {"from": "worker", "to": "log", "label": "writes", "sub": "1 per batch"},
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
