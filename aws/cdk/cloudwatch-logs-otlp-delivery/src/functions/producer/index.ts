import { randomUUID } from "node:crypto";
import { SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeTracerProvider, SimpleSpanProcessor } from "@opentelemetry/sdk-trace-node";
import { ATTR_SERVICE_NAME } from "@opentelemetry/semantic-conventions";
import { CloudWatchSpanExporter } from "./cloudwatch-span-exporter.js";

const region = process.env.AWS_REGION ?? "us-east-1";
const serviceName = process.env.OTEL_SERVICE_NAME ?? "telemetry-producer";

const exporter = new CloudWatchSpanExporter(region);
const provider = new NodeTracerProvider({
  resource: resourceFromAttributes({ [ATTR_SERVICE_NAME]: serviceName }),
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
provider.register();

const tracer = trace.getTracer(serviceName);

export const handler = async (event: { orderId?: string } = {}) => {
  const orderId = event.orderId ?? randomUUID();

  const result = await tracer.startActiveSpan(
    "handle-order",
    {
      kind: SpanKind.SERVER,
      attributes: { "order.id": orderId },
    },
    async (rootSpan) => {
      const { traceId, spanId } = rootSpan.spanContext();

      await tracer.startActiveSpan(
        "validate-order",
        {
          kind: SpanKind.INTERNAL,
          attributes: { "order.id": orderId, "order.valid": true },
        },
        async (childSpan) => {
          childSpan.setStatus({ code: SpanStatusCode.OK });
          childSpan.end();
        },
      );

      const sentAt = Date.now();
      // Written to /aws/lambda/telemetry-producer as standard JSON logs. CloudWatch Logs
      // converts this to an OTLP log record and sends it to /v1/logs with aws.log.* and
      // cloud.* resource attributes, keeping the JSON string as the raw body.
      console.log(
        JSON.stringify({
          msg: "processed order",
          orderId,
          traceId,
          spanId,
          sentAt,
        }),
      );

      rootSpan.setStatus({ code: SpanStatusCode.OK });
      rootSpan.end();
      return { orderId, traceId, spanId, sentAt };
    },
  );

  // Flush spans to https://xray.<region>.amazonaws.com/v1/traces before Lambda freezes.
  // With Transaction Search enabled, CloudWatch stores them in aws/spans with
  // @data_format = "AWS-OTEL-TRACE-V1", and the subscription policy forwards them to /v1/traces.
  await exporter.forceFlush();

  return {
    statusCode: 200,
    ...result,
  };
};
