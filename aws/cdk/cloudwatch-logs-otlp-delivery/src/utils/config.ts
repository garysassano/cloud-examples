const DESTINATIONS = ["receiver", "external"] as const;
const SIGNALS = ["all", "traces"] as const;

export type Destination = (typeof DESTINATIONS)[number];
export type Signals = (typeof SIGNALS)[number];

// Defaults to the in-stack OTLP receiver Lambda so the app deploys and demonstrates
// native delivery without a third-party account. Pass `-c destination=external` to
// stream to your own OTLP/HTTP endpoint.
export function getDestination(input: unknown): Destination {
  if (input === undefined) {
    return "receiver";
  }

  const destination = DESTINATIONS.find((name) => name === input);
  if (destination === undefined) {
    throw new Error(`destination must be one of ${DESTINATIONS.join(", ")}, got "${input}"`);
  }
  return destination;
}

// Defaults to delivering both logs and traces (`Endpoint`). Pass `-c signals=traces`
// to route only OpenTelemetry spans (`@data_format = "AWS-OTEL-TRACE-V1"`) to
// `TracesEndpoint`.
export function getSignals(input: unknown): Signals {
  if (input === undefined) {
    return "all";
  }

  const signals = SIGNALS.find((name) => name === input);
  if (signals === undefined) {
    throw new Error(`signals must be one of ${SIGNALS.join(", ")}, got "${input}"`);
  }
  return signals;
}
