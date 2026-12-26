import { fromEnv } from "@aws-sdk/credential-provider-env";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import { ProtobufMetricsSerializer } from "@opentelemetry/otlp-transformer";
import {
  AggregationTemporality,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";

// Exports delta-temporality OTLP/protobuf metrics directly to CloudWatch's OTLP metrics
// endpoint (https://monitoring.<region>.amazonaws.com/v1/metrics), signed with SigV4.
export class CloudWatchMetricExporter implements PushMetricExporter {
  readonly #url: URL;
  readonly #signer: SignatureV4;
  readonly #pending = new Set<Promise<void>>();

  constructor(region: string) {
    this.#url = new URL(`https://monitoring.${region}.amazonaws.com/v1/metrics`);
    this.#signer = new SignatureV4({
      service: "monitoring",
      region,
      credentials: fromEnv(),
      sha256: Hash.bind(null, "sha256"),
    });
  }

  selectAggregationTemporality(): AggregationTemporality {
    // Delta temporality fits ephemeral Lambda execution environments and enables
    // CloudWatch Metrics Pipeline destructive processors (delete/rename/substitute).
    return AggregationTemporality.DELTA;
  }

  export(metrics: ResourceMetrics, resultCallback: (result: ExportResult) => void): void {
    const sent = this.#send(metrics).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (error: Error) => resultCallback({ code: ExportResultCode.FAILED, error }),
    );
    this.#pending.add(sent);
    void sent.finally(() => this.#pending.delete(sent));
  }

  async #send(metrics: ResourceMetrics): Promise<void> {
    const body = ProtobufMetricsSerializer.serializeRequest(metrics);
    if (!body) throw new Error("Failed to serialize OTLP metrics");

    const { headers } = await this.#signer.sign({
      method: "POST",
      protocol: this.#url.protocol,
      hostname: this.#url.hostname,
      path: this.#url.pathname,
      headers: { host: this.#url.hostname, "content-type": "application/x-protobuf" },
      body,
    });
    // fetch sets the host header itself and refuses one passed in.
    const { host: _, ...fetchHeaders } = headers;
    const response = await fetch(this.#url, { method: "POST", headers: fetchHeaders, body });
    if (!response.ok) {
      throw new Error(
        `CloudWatch OTLP metrics endpoint returned ${response.status}: ${await response.text()}`,
      );
    }
  }

  async forceFlush(): Promise<void> {
    await Promise.all(this.#pending);
  }

  async shutdown(): Promise<void> {
    await this.forceFlush();
  }
}
