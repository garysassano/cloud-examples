"""Build the architecture diagram, both themes.

    python3 scripts/build-diagram.py

User sits outside the Cloudflare boundary on the left. Inside Cloudflare, the
Worker calls its federated credential binding (`env.AWS`), which exchanges a
Worker-scoped OIDC token with AWS STS outside Worker memory and signs outbound
S3 requests with SigV4. AWS STS/IAM and the private S3 bucket sit outside the
Cloudflare boundary on the right.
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
    "title": "Cloudflare Workers Federated Credentials to AWS S3",
    "description": (
        "A zero-dependency Cloudflare Worker reads a private Amazon S3 object through "
        "a federated_credentials AWS binding that exchanges a Worker OIDC token with "
        "AWS STS and signs requests with SigV4 outside Worker memory."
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
            "sub": "federated-credentials-aws",
            "position": [1, 0],
        },
        {
            "key": "binding",
            "icon": "security",
            "title": "Federated Credential",
            "sub": "env.AWS (provider: aws)",
            "dashed": True,
            "position": [2, 0],
        },
        {
            "key": "s3",
            "icon": "globe",
            "title": "Amazon S3",
            "sub": "private bucket",
            "inside": False,
            "external": True,
            "position": [3, 0],
        },
        {
            "key": "sts",
            "icon": "access",
            "title": "AWS STS / IAM",
            "sub": "OIDC trust policy",
            "inside": False,
            "external": True,
            "position": [3, 1],
        },
    ],
    "flows": [
        {"from": "user", "to": "worker", "label": "GET /", "sub": "optional ?key="},
        {"from": "worker", "to": "binding", "label": "env.AWS.fetch()", "sub": "no keys in memory"},
        {"from": "binding", "to": "s3", "label": "SigV4 GetObject", "sub": "HTTPS"},
        {
            "from": "binding",
            "to": "sts",
            "label": "AssumeRoleWithWebIdentity",
            "sub": "OIDC token → 15m creds",
            "arrow": "both",
            "dashed": True,
        },
    ],
}

for theme in ("light", "dark"):
    path = OUT / f"arch-diagram{'' if theme == 'light' else '-dark'}.svg"
    path.write_text(render_model(MODEL, theme))
    print(f"  {path.name}")
