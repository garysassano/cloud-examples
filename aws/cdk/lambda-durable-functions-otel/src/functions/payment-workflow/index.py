import os
import random
import uuid
from typing import Any

import requests
from aws_durable_execution_sdk_python import (
    DurableContext,
    StepContext,
    durable_execution,
)
from aws_durable_execution_sdk_python.config import Duration, StepConfig, StepSemantics
from aws_durable_execution_sdk_python.retries import (
    RetryDecision,
    RetryStrategyConfig,
    create_retry_strategy,
)
from aws_durable_execution_sdk_python.types import LambdaContext
from aws_durable_execution_sdk_python_otel import (
    OtelContextLogFilter,
    OtelPluginConfig,
    create_otel_plugin_factory,
)
from aws_lambda_powertools import Logger, Metrics
from aws_lambda_powertools.metrics import MetricUnit
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

from sigv4_auth import SigV4RequestsAuth

REGION = os.environ["AWS_REGION"]

# Service name and namespace come from POWERTOOLS_SERVICE_NAME and POWERTOOLS_METRICS_NAMESPACE.
logger = Logger()
metrics = Metrics()
# The plugin stamps traceId and spanId on records through the root logger's handlers, but
# Powertools Logger writes through its own handler, so it gets the same filter directly.
logger.addFilter(OtelContextLogFilter())

# An application-owned provider that sends OTLP/protobuf to CloudWatch, signed with the
# function's role. The plugin flushes it at the end of every invocation.
session = requests.Session()
session.auth = SigV4RequestsAuth("xray", REGION)
provider = TracerProvider(
    resource=Resource.create({"service.name": os.environ["AWS_LAMBDA_FUNCTION_NAME"]})
)
provider.add_span_processor(
    BatchSpanProcessor(
        OTLPSpanExporter(
            endpoint=f"https://xray.{REGION}.amazonaws.com/v1/traces", session=session
        )
    )
)
otel = create_otel_plugin_factory(OtelPluginConfig(tracer_provider=provider))


class PaymentDeclinedError(Exception):
    pass


def authorize(order: dict) -> str:
    if order["amount"] > 1000:
        raise PaymentDeclinedError(f"card declined for {order['amount']}")
    return str(uuid.uuid4())


def capture(_: StepContext) -> str:
    # A flaky processor: each attempt fails 20% of the time, and the SDK retries with backoff.
    if random.random() < 0.2:
        raise ConnectionError("payment processor timed out")
    return str(uuid.uuid4())


def workflow(event: dict, context: DurableContext) -> dict:
    # The durable logger drops records from code that replay runs again, so each line is
    # written once per execution.
    context.set_logger(logger)
    context.logger.info(
        "Payment requested",
        extra={"order_id": event["orderId"], "amount": event["amount"]},
    )

    # Authorizing is not idempotent, so it runs at most once and a decline fails the execution.
    authorization_id = context.step(
        lambda _: authorize(event),
        name="authorize-payment",
        config=StepConfig(
            step_semantics=StepSemantics.AT_MOST_ONCE_PER_RETRY,
            retry_strategy=lambda _error, _attempts: RetryDecision.no_retry(),
        ),
    )

    # The function suspends here and Lambda invokes it again when the wait ends.
    context.wait(Duration.from_seconds(5), name="settlement-window")

    capture_id = context.step(
        capture,
        name="capture-payment",
        config=StepConfig(
            retry_strategy=create_retry_strategy(
                RetryStrategyConfig(
                    max_attempts=5,
                    initial_delay=Duration.from_seconds(1),
                    max_delay=Duration.from_seconds(5),
                )
            )
        ),
    )

    # A step, so the metric is recorded once per execution rather than on every replay.
    context.step(
        lambda _: metrics.add_metric(
            name="PaymentsCaptured", unit=MetricUnit.Count, value=1
        ),
        name="record-capture",
    )
    context.logger.info("Payment captured", extra={"capture_id": capture_id})

    return {"authorizationId": authorization_id, "captureId": capture_id}


# durable_execution is called with the workflow rather than used as @durable_execution(...),
# whose return type its annotations don't describe.
durable_handler = durable_execution(workflow, plugins=[otel])


def handler(event: dict, context: LambdaContext) -> Any:
    try:
        return durable_handler(event, context)
    finally:
        # Publishes what the invocation recorded when it returns, including when the execution
        # suspends. Most invocations record nothing, so this skips the warning log_metrics gives.
        if metrics.metric_set:
            metrics.flush_metrics()
