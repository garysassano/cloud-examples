import { join } from "node:path";
import {
  CfnDiscovery,
  CfnInstrumentationConfig,
  CfnServiceLevelObjective,
} from "aws-cdk-lib/aws-applicationsignals";
import { SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { Platform } from "aws-cdk-lib/aws-ecr-assets";
import {
  Cluster,
  ContainerDependencyCondition,
  ContainerImage,
  CpuArchitecture,
  FargateService,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
  Protocol,
} from "aws-cdk-lib/aws-ecs";
import {
  ApplicationLoadBalancer,
  ApplicationProtocol,
} from "aws-cdk-lib/aws-elasticloadbalancingv2";
import { ManagedPolicy, PolicyStatement } from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnOutput, Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";

const SERVICE_NAME = "orders-api";
const DEPLOYMENT_ENV = "ecs:orders-demo";

// CloudWatch Agent configuration enabling Application Signals trace and metric
// collection on localhost:4316 (OTLP/HTTP).
const CW_AGENT_CONFIG = JSON.stringify({
  traces: {
    traces_collected: {
      application_signals: {},
    },
  },
  logs: {
    metrics_collected: {
      application_signals: {},
    },
  },
});

function parseBooleanContext(raw: unknown, defaultValue: boolean, name: string): boolean {
  if (raw === undefined) return defaultValue;
  if (typeof raw === "boolean") return raw;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`Context "${name}" must be "true" or "false", got "${String(raw)}"`);
}

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    const enableDiscovery = parseBooleanContext(
      this.node.tryGetContext("discovery"),
      true,
      "discovery",
    );
    const enableSlo = parseBooleanContext(this.node.tryGetContext("slo"), false, "slo");

    //==============================================================================
    // APPLICATION SIGNALS ACCOUNT DISCOVERY (SINGLETON)
    //==============================================================================

    const discovery = enableDiscovery ? new CfnDiscovery(this, "AppSignalsDiscovery") : undefined;

    //==============================================================================
    // NETWORK & ECS CLUSTER
    //==============================================================================

    // Public-only VPC with zero NAT gateways so Fargate tasks pull images and reach
    // CloudWatch directly with no hourly NAT charges.
    const vpc = new Vpc(this, "Vpc", {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [
        {
          name: "Public",
          subnetType: SubnetType.PUBLIC,
        },
      ],
    });

    const cluster = new Cluster(this, "Cluster", {
      vpc,
      clusterName: "orders-app-signals",
    });

    //==============================================================================
    // FARGATE TASK DEFINITION (ADOT PYTHON APP + CLOUDWATCH AGENT SIDECAR)
    //==============================================================================

    const appLogGroup = new LogGroup(this, "OrdersApiLogGroup", {
      logGroupName: `/ecs/${SERVICE_NAME}`,
      retention: RetentionDays.ONE_WEEK,
    });
    const agentLogGroup = new LogGroup(this, "CloudWatchAgentLogGroup", {
      logGroupName: `/ecs/${SERVICE_NAME}-cw-agent`,
      retention: RetentionDays.ONE_WEEK,
    });

    const taskDef = new FargateTaskDefinition(this, "TaskDefinition", {
      cpu: 512,
      memoryLimitMiB: 1024,
      runtimePlatform: {
        cpuArchitecture: CpuArchitecture.ARM64,
        operatingSystemFamily: OperatingSystemFamily.LINUX,
      },
    });
    // Grants the CloudWatch Agent sidecar permission to publish Application Signals
    // metrics, X-Ray traces, and Dynamic Instrumentation snapshot logs, plus poll
    // and report status for Dynamic Instrumentation configs (not yet in CloudWatchAgentServerPolicy).
    taskDef.taskRole.addManagedPolicy(
      ManagedPolicy.fromAwsManagedPolicyName("CloudWatchAgentServerPolicy"),
    );
    taskDef.taskRole.addToPrincipalPolicy(
      new PolicyStatement({
        actions: [
          "application-signals:ListInstrumentationConfigurations",
          "application-signals:ReportInstrumentationConfigurationStatus",
        ],
        resources: ["*"],
      }),
    );

    const cwAgent = taskDef.addContainer("cloudwatch-agent", {
      image: ContainerImage.fromRegistry("public.ecr.aws/cloudwatch-agent/cloudwatch-agent:latest"),
      essential: true,
      environment: {
        CW_CONFIG_CONTENT: CW_AGENT_CONFIG,
      },
      logging: LogDrivers.awsLogs({
        logGroup: agentLogGroup,
        streamPrefix: "cw-agent",
      }),
    });

    const appContainer = taskDef.addContainer("app", {
      image: ContainerImage.fromAsset(join(import.meta.dirname, "../app"), {
        platform: Platform.LINUX_ARM64,
      }),
      essential: true,
      portMappings: [{ containerPort: 8080, protocol: Protocol.TCP }],
      environment: {
        OTEL_SERVICE_NAME: SERVICE_NAME,
        OTEL_RESOURCE_ATTRIBUTES: `deployment.environment.name=${DEPLOYMENT_ENV}`,
        OTEL_EXPORTER_OTLP_PROTOCOL: "http/protobuf",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://localhost:4316/v1/traces",
        OTEL_AWS_APPLICATION_SIGNALS_EXPORTER_ENDPOINT: "http://localhost:4316/v1/metrics",
        OTEL_AWS_APPLICATION_SIGNALS_ENABLED: "true",
        OTEL_AWS_DYNAMIC_INSTRUMENTATION_ENABLED: "true",
        OTEL_METRICS_EXPORTER: "none",
        OTEL_LOGS_EXPORTER: "none",
        OTEL_PYTHON_DISTRO: "aws_distro",
        OTEL_PYTHON_CONFIGURATOR: "aws_configurator",
      },
      logging: LogDrivers.awsLogs({
        logGroup: appLogGroup,
        streamPrefix: "app",
      }),
    });
    appContainer.addContainerDependencies({
      container: cwAgent,
      condition: ContainerDependencyCondition.START,
    });

    const service = new FargateService(this, "OrdersService", {
      cluster,
      taskDefinition: taskDef,
      desiredCount: 1,
      minHealthyPercent: 100,
      assignPublicIp: true,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
      circuitBreaker: { rollback: true },
    });

    //==============================================================================
    // APPLICATION LOAD BALANCER
    //==============================================================================

    const alb = new ApplicationLoadBalancer(this, "Alb", {
      vpc,
      internetFacing: true,
      vpcSubnets: { subnetType: SubnetType.PUBLIC },
    });
    const listener = alb.addListener("HttpListener", {
      port: 80,
      protocol: ApplicationProtocol.HTTP,
    });
    listener.addTargets("OrdersTarget", {
      port: 8080,
      protocol: ApplicationProtocol.HTTP,
      deregistrationDelay: Duration.seconds(10),
      targets: [
        service.loadBalancerTarget({
          containerName: appContainer.containerName,
          containerPort: 8080,
        }),
      ],
      healthCheck: {
        path: "/health",
        interval: Duration.seconds(15),
        healthyThresholdCount: 2,
      },
    });

    //==============================================================================
    // APPLICATION SIGNALS SLO (REQUEST-BASED AVAILABILITY)
    //==============================================================================

    // Application Signals validates at creation time that the service and operation
    // have already emitted telemetry. Deploy once, send traffic, then redeploy with
    // `-c slo=true` to attach the SLO.
    if (enableSlo) {
      const slo = new CfnServiceLevelObjective(this, "OrdersAvailabilitySlo", {
        name: "orders-api-availability",
        description: "99% availability SLO for GET /orders/{order_id} on orders-api",
        goal: {
          attainmentGoal: 99,
          warningThreshold: 50,
          interval: {
            rollingInterval: {
              duration: 7,
              durationUnit: "DAY",
            },
          },
        },
        burnRateConfigurations: [{ lookBackWindowMinutes: 60 }],
        requestBasedSli: {
          // ComparisonOperator and MetricThreshold apply only to LATENCY SLIs;
          // AVAILABILITY request-based SLIs omit them.
          requestBasedSliMetric: {
            keyAttributes: {
              Type: "Service",
              Name: SERVICE_NAME,
              Environment: DEPLOYMENT_ENV,
            },
            operationName: "GET /orders/{order_id}",
            metricType: "AVAILABILITY",
          },
        },
      });
      if (discovery) {
        slo.addResourceDependency(discovery);
      }

      new CfnOutput(this, "SloArn", {
        value: slo.attrArn,
      });
    }

    //==============================================================================
    // DYNAMIC INSTRUMENTATION PROBE (LIVE RUNTIME STATE CAPTURE)
    //==============================================================================

    // Captures arguments, locals, return value, and stack trace from calculate_discount()
    // at runtime without redeploying the container. Snapshots land in
    // /aws/application-signals/orders-api.
    const probe = new CfnInstrumentationConfig(this, "DiscountPricingProbe", {
      instrumentationType: "PROBE",
      service: SERVICE_NAME,
      environment: DEPLOYMENT_ENV,
      signalType: "SNAPSHOT",
      description: "Capture discount pricing state live on ECS",
      location: {
        codeLocation: {
          language: "Python",
          codeUnit: "orders",
          methodName: "calculate_discount",
          filePath: "orders.py",
        },
      },
      captureConfiguration: {
        codeCapture: {
          captureArguments: ["order_id", "amount", "tier"],
          captureLocals: ["discount_rate", "final_amount"],
          captureReturn: true,
          captureStackTrace: true,
          captureLimits: {
            maxStringLength: 255,
            maxCollectionWidth: 20,
            maxObjectDepth: 3,
            maxFieldsPerObject: 20,
            maxStackFrames: 20,
          },
        },
      },
    });
    if (discovery) {
      probe.addResourceDependency(discovery);
    }

    //==============================================================================
    // OUTPUTS
    //==============================================================================

    new CfnOutput(this, "ServiceUrl", {
      value: `http://${alb.loadBalancerDnsName}`,
    });
    new CfnOutput(this, "DynamicInstrumentationArn", {
      value: probe.attrArn,
    });
  }
}
