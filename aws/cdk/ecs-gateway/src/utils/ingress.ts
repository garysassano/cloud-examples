const INGRESSES = ["gateway", "alb", "all"] as const;

export type Ingress = (typeof INGRESSES)[number];

// The app deploys the ECS Gateway unless told otherwise. Pass `-c ingress=alb` for a load
// balancer per service, or `-c ingress=all` for both side by side.
export function getIngress(input: unknown): Ingress {
  if (input === undefined) {
    return "gateway";
  }

  const ingress = INGRESSES.find((name) => name === input);
  if (ingress === undefined) {
    throw new Error(`ingress must be one of ${INGRESSES.join(", ")}, got "${input}"`);
  }
  return ingress;
}
