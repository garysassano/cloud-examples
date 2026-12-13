import { fromEnv } from "@aws-sdk/credential-provider-env";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace-node";
import { Hash } from "@smithy/hash-node";
import { SignatureV4 } from "@smithy/signature-v4";

// Sends spans as OTLP/protobuf to the CloudWatch OTLP traces endpoint, signing each request
// with SigV4 and the function's role, as the endpoint requires.
export class CloudWatchSpanExporter implements SpanExporter {
  readonly #url: URL;
  readonly #signer: SignatureV4;
  readonly #pending = new Set<Promise<void>>();

  constructor(region: string) {
    this.#url = new URL(`https://xray.${region}.amazonaws.com/v1/traces`);
    this.#signer = new SignatureV4({
      service: "xray",
      region,
      credentials: fromEnv(),
      sha256: Hash.bind(null, "sha256"),
    });
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    const sent = this.#send(spans).then(
      () => resultCallback({ code: ExportResultCode.SUCCESS }),
      (error: Error) => resultCallback({ code: ExportResultCode.FAILED, error }),
    );
    this.#pending.add(sent);
    void sent.finally(() => this.#pending.delete(sent));
  }

  async #send(spans: ReadableSpan[]): Promise<void> {
    const body = ProtobufTraceSerializer.serializeRequest(spans);
    if (!body) throw new Error("Failed to serialize spans");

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
        `CloudWatch OTLP endpoint returned ${response.status}: ${await response.text()}`,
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
