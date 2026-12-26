import { CfnEventBus, CfnEventSource, CfnSubscriber } from "aws-cdk-lib/aws-eventsv2";
import { Policy, PolicyStatement, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { Queue } from "aws-cdk-lib/aws-sqs";
import { ArnFormat, CfnOutput, Stack, type StackProps, Validations } from "aws-cdk-lib/core";
import type { Construct } from "constructs";

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    // Enhanced custom event bus (eventsv2) with 1-day built-in retention.
    const eventBus = new CfnEventBus(this, "WebhookEventBus", {
      name: "github-webhooks",
      description: "Enhanced custom event bus receiving GitHub-style HMAC webhooks",
      storageConfiguration: {
        retentionPeriodInDays: 1,
      },
    });

    // Role EventBridge assumes to read the auto-generated HMAC secret from Secrets Manager and
    // publish verified webhook payloads to the bus.
    const webhookSourceRole = new Role(this, "WebhookSourceRole", {
      assumedBy: new ServicePrincipal("events.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
        },
      }),
    });
    const webhookSourcePolicy = new Policy(this, "WebhookSourcePolicy", {
      roles: [webhookSourceRole],
      statements: [
        new PolicyStatement({
          actions: ["events:PutWebhookEvents"],
          resources: [eventBus.attrEventBusArn],
        }),
        new PolicyStatement({
          actions: ["secretsmanager:GetSecretValue"],
          resources: [
            this.formatArn({
              service: "secretsmanager",
              resource: "secret",
              arnFormat: ArnFormat.COLON_RESOURCE_NAME,
              resourceName: "events-webhook!*",
            }),
          ],
        }),
      ],
    });

    // Managed HTTPS webhook endpoint verifying GitHub-style HMAC-SHA256 signatures
    // (`X-Hub-Signature-256: sha256=<hex>` over the raw body). Omitting `secretValue` makes
    // EventBridge generate a random signing secret and store it only in AWS Secrets Manager.
    const webhookSource = new CfnEventSource(this, "GitHubWebhookSource", {
      name: "github-webhooks",
      description: "Inbound GitHub-compatible HMAC-SHA256 webhook endpoint",
      eventBusArn: eventBus.attrEventBusArn,
      configuration: {
        webhookEventsConfiguration: {
          roleArn: webhookSourceRole.roleArn,
          authConfiguration: {
            hmacAuthConfiguration: {
              algorithm: "SHA256",
              encoding: "HEX",
              signatureHttpHeader: "X-Hub-Signature-256",
              signaturePrefix: "sha256=",
              signedMessageComposition: "BODY",
            },
          },
          // Copy selected HTTP headers into event Metadata (lowercased) so Subscribers can
          // inspect and filter on them without parsing custom envelopes.
          metadataHttpHeaders: ["X-GitHub-Event", "X-GitHub-Delivery"],
          deduplicationConfiguration: {
            deduplicationType: "CONTENT_BASED",
          },
        },
      },
    });
    webhookSource.node.addDependency(webhookSourcePolicy);
    Validations.of(webhookSource).acknowledge({
      id: "CloudFormation-Validate::F3002",
      reason:
        "The bundled CloudFormation Validate schemas predate AWS::EventsV2::EventSource WebhookEventsConfiguration",
    });
    Validations.of(webhookSource).acknowledge({
      id: "CloudFormation-Validate::F3018",
      reason:
        "The bundled CloudFormation Validate schemas list only the older two EventSource Configuration branches",
    });
    Validations.of(this).acknowledge({
      id: "CloudFormation-Validate::F6101",
      reason:
        "The bundled CloudFormation Validate schemas predate AWS::EventsV2::EventSource Details.WebhookDetails attributes",
    });

    // Downstream SQS targets: one receives every verified webhook with its metadata envelope,
    // and one receives only newly opened GitHub issues filtered across both METADATA and DATA.
    const allEventsQueue = new Queue(this, "AllEventsQueue", {
      queueName: "github-webhooks-all",
    });
    const issuesOpenedQueue = new Queue(this, "IssuesOpenedQueue", {
      queueName: "github-webhooks-issues-opened",
    });

    const deliveryRole = new Role(this, "SubscriberDeliveryRole", {
      assumedBy: new ServicePrincipal("events.amazonaws.com", {
        conditions: {
          StringEquals: { "aws:SourceAccount": this.account },
          ArnLike: {
            "aws:SourceArn": this.formatArn({
              service: "events",
              resource: "subscriber",
              resourceName: "*",
            }),
          },
        },
      }),
    });
    const deliveryPolicy = new Policy(this, "SubscriberDeliveryPolicy", {
      roles: [deliveryRole],
      statements: [
        new PolicyStatement({
          actions: ["sqs:SendMessage"],
          resources: [allEventsQueue.queueArn, issuesOpenedQueue.queueArn],
        }),
      ],
    });

    const allEventsSubscriber = new CfnSubscriber(this, "AllEventsSubscriber", {
      name: "all-webhooks-to-sqs",
      description: "Delivers every verified webhook event with its metadata envelope to SQS",
      eventBusArn: eventBus.attrEventBusArn,
      type: "UNORDERED",
      startingPosition: "LATEST",
      state: "RUNNING",
      transformer: {
        type: "WITH_METADATA",
      },
      invokeConfiguration: {
        targetArn: allEventsQueue.queueArn,
        roleArn: deliveryRole.roleArn,
      },
    });
    allEventsSubscriber.node.addDependency(deliveryPolicy);

    const issuesOpenedSubscriber = new CfnSubscriber(this, "IssuesOpenedSubscriber", {
      name: "issues-opened-to-sqs",
      description: "Delivers only newly opened GitHub issue webhooks to SQS",
      eventBusArn: eventBus.attrEventBusArn,
      type: "UNORDERED",
      startingPosition: "LATEST",
      state: "RUNNING",
      filterConfiguration: {
        filters: [
          {
            scope: "METADATA",
            pattern: JSON.stringify({ "x-github-event": ["issues"] }),
          },
          {
            scope: "DATA",
            pattern: JSON.stringify({ action: ["opened"] }),
          },
        ],
      },
      transformer: {
        type: "RAW",
      },
      invokeConfiguration: {
        targetArn: issuesOpenedQueue.queueArn,
        roleArn: deliveryRole.roleArn,
      },
    });
    issuesOpenedSubscriber.node.addDependency(deliveryPolicy);

    new CfnOutput(this, "Region", { value: this.region });
    new CfnOutput(this, "EventBusArn", {
      value: eventBus.attrEventBusArn,
      description: "Enhanced custom event bus ARN",
    });
    new CfnOutput(this, "WebhookUrl", {
      value: webhookSource.attrDetailsWebhookDetailsWebhookUrl,
      description: "Managed HTTPS webhook URL (treat as sensitive)",
    });
    new CfnOutput(this, "WebhookSecretArn", {
      value: webhookSource.attrDetailsWebhookDetailsSecretArn,
      description: "Secrets Manager ARN holding the auto-generated HMAC signing secret",
    });
    new CfnOutput(this, "AllEventsQueueUrl", {
      value: allEventsQueue.queueUrl,
      description: "SQS queue receiving all verified webhooks with metadata envelopes",
    });
    new CfnOutput(this, "IssuesOpenedQueueUrl", {
      value: issuesOpenedQueue.queueUrl,
      description: "SQS queue receiving only opened GitHub issues",
    });
  }
}
