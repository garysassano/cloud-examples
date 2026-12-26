const AUTH_MODES = ["iam", "oauth"] as const;

export type AuthMode = (typeof AUTH_MODES)[number];

// Defaults to IAM authentication (SigV4 via MCP Proxy for AWS). Pass `-c auth=oauth` to front the
// same Web Function with Amazon Cognito OAuth (DCR, CIMD, and RFC 8707 resource binding).
export function getAuthMode(input: unknown): AuthMode {
  if (input === undefined) {
    return "iam";
  }

  const mode = AUTH_MODES.find((name) => name === input);
  if (mode === undefined) {
    throw new Error(`auth must be one of ${AUTH_MODES.join(", ")}, got "${input}"`);
  }
  return mode;
}

// Optional comma-separated HTTPS URL patterns for external CIMD clients, e.g.
// `-c cimdUrlPatterns=https://client.example.com/oauth/client-metadata.json`.
export function getCimdPatterns(input: unknown): string[] {
  if (input === undefined || input === "") {
    return [];
  }

  const patterns = String(input)
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (patterns.length > 4) {
    throw new Error(
      "cimdUrlPatterns accepts at most 4 patterns (Cognito allows 5 per CIMD policy, and 1 is used by the demo client).",
    );
  }
  return patterns;
}
