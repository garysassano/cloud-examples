use std::time::Duration;

use aws_durable_execution_sdk as durable;
use aws_durable_execution_sdk::builders::RetryStrategyConfig;
use aws_durable_execution_sdk::{
    BoxError, DurableContext, RetryDecision, StepSemantics, TypedError,
};
use aws_durable_execution_sdk_telemetry_exporter::{
    DurableExecutionTelemetry, DynamoDbExporter, LambdaLogExporter, S3Exporter,
};
use serde::{Deserialize, Serialize};
use thiserror::Error;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Order {
    order_id: String,
    amount: f64,
}

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
struct Payment {
    authorization_id: String,
    capture_id: String,
}

#[derive(Debug, Error)]
#[error("card declined for {0}")]
struct PaymentDeclinedError(f64);

#[derive(Debug, Error)]
#[error("payment processor timed out")]
struct ProcessorTimeoutError;

async fn process_payment(
    order: Order,
    ctx: DurableContext,
    capture_fail_rate: f64,
) -> Result<Payment, BoxError> {
    let amount = order.amount;

    // Authorizing is not idempotent, so it runs at most once and a decline fails the execution.
    let authorization_id = ctx
        .step(move |_| async move {
            if amount > 1000.0 {
                return Err(Box::new(TypedError::new(PaymentDeclinedError(amount))) as BoxError);
            }
            Ok(Uuid::new_v4().to_string())
        })
        .name("authorize-payment")
        .semantics(StepSemantics::AtMostOnce)
        .retry_strategy(|_err, _attempt| RetryDecision::Stop)
        .await?;

    // The function suspends here and Lambda invokes it again when the wait ends.
    ctx.wait(Duration::from_secs(5))
        .name("settlement-window")
        .await?;

    // A flaky processor: each attempt fails 20% of the time, and the SDK retries with backoff.
    let capture_id = ctx
        .step(move |_| async move {
            if capture_fail_rate > 0.0 && rand::random::<f64>() < capture_fail_rate {
                return Err(Box::new(TypedError::new(ProcessorTimeoutError)) as BoxError);
            }
            Ok(Uuid::new_v4().to_string())
        })
        .name("capture-payment")
        .retry_strategy_config(
            RetryStrategyConfig::builder()
                .max_attempts(5)
                .initial_delay(Duration::from_secs(1))
                .max_delay(Duration::from_secs(5))
                .build(),
        )
        .await?;

    Ok(Payment {
        authorization_id,
        capture_id,
    })
}

async fn handler(order: Order, ctx: DurableContext) -> Result<Payment, BoxError> {
    process_payment(order, ctx, 0.2).await
}

#[tokio::main]
async fn main() -> Result<(), BoxError> {
    let table_name = std::env::var("TELEMETRY_TABLE_NAME")
        .map_err(|_| "Missing TELEMETRY_TABLE_NAME environment variable")?;
    let bucket_name = std::env::var("TELEMETRY_BUCKET_NAME")
        .map_err(|_| "Missing TELEMETRY_BUCKET_NAME environment variable")?;

    durable::init_default_subscriber()?;

    // One record per execution when it ends, sent to every exporter in parallel.
    // Exporters are feature-gated in Cargo.toml, so only the DynamoDB and S3 clients are linked.
    let telemetry = DurableExecutionTelemetry::builder()
        .exporter(LambdaLogExporter::new())
        .exporter(DynamoDbExporter::builder(table_name).build()?)
        .exporter(S3Exporter::builder(bucket_name).build()?)
        .build();

    let options = durable::Options::builder().plugin(telemetry).build()?;
    durable::run_with_options(handler, options).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aws_durable_execution_sdk::test_util::LocalRunner;

    #[tokio::test]
    async fn approved_order_completes() {
        let runner = LocalRunner::new();
        let result = runner
            .run(
                |order: Order, ctx| process_payment(order, ctx, 0.0),
                Order {
                    order_id: "ord-1".to_owned(),
                    amount: 250.0,
                },
            )
            .await
            .expect("execution should succeed");

        let payment = result.output().expect("expected payment output");
        assert!(!payment.authorization_id.is_empty());
        assert!(!payment.capture_id.is_empty());
    }

    #[tokio::test]
    async fn declined_order_fails_without_waiting() {
        let runner = LocalRunner::new();
        let result = runner
            .run(
                |order: Order, ctx| process_payment(order, ctx, 0.0),
                Order {
                    order_id: "ord-2".to_owned(),
                    amount: 1500.0,
                },
            )
            .await
            .expect("runner should return terminal result");

        let err = result.error().expect("expected payment decline error");
        assert_eq!(err.error_type(), Some("PaymentDeclinedError"));
    }
}
