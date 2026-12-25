import { join } from "node:path";
import {
  InstanceClass,
  InstanceSize,
  InstanceType,
  SecurityGroup,
  SubnetType,
  Vpc,
} from "aws-cdk-lib/aws-ec2";
import {
  Architecture,
  CapacityProvider,
  InstanceTypeFilter,
  LoggingFormat,
  Runtime,
} from "aws-cdk-lib/aws-lambda";
import { NodejsFunction } from "aws-cdk-lib/aws-lambda-nodejs";
import { LogGroup } from "aws-cdk-lib/aws-logs";
import { Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";

export class MyStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    const defaultVpc = Vpc.fromLookup(this, "DefaultVpc", { isDefault: true });

    const defaultSg = new SecurityGroup(this, "DefaultSg", {
      vpc: defaultVpc,
    });

    const lmiCapacityProvider = new CapacityProvider(this, "LMICapacityProvider", {
      capacityProviderName: "lmi-capacity-provider",
      subnets: defaultVpc.selectSubnets({ subnetType: SubnetType.PUBLIC }).subnets,
      securityGroups: [defaultSg],
      architectures: [Architecture.ARM_64],
      instanceTypeFilter: InstanceTypeFilter.allow([
        InstanceType.of(InstanceClass.C9G, InstanceSize.XLARGE),
      ]),
      maxVCpuCount: 64,
      // Lambda would otherwise create this log group outside the stack
      logGroup: new LogGroup(this, "LMICapacityProviderLogGroup", {
        logGroupName: "/aws/lambda/capacity-provider/lmi-capacity-provider",
      }),
    });

    const lmiFunction = new NodejsFunction(this, "LMIFunction", {
      functionName: "lmi-function",
      entry: join(import.meta.dirname, "../functions/hello/index.ts"),
      runtime: Runtime.NODEJS_26_X,
      architecture: Architecture.ARM_64,
      memorySize: 2048,
      timeout: Duration.minutes(1),
      loggingFormat: LoggingFormat.JSON,
      // Lambda starts execution environments when it publishes the function, so the log group
      // must exist before the function; CDK's default one is created after it, too late to log.
      logGroup: new LogGroup(this, "LMIFunctionLogGroup", {
        logGroupName: "/aws/lambda/lmi-function",
      }),
    });

    lmiCapacityProvider.addFunction(lmiFunction, {
      executionEnvironmentMemoryGiBPerVCpu: 2,
      perExecutionEnvironmentMaxConcurrency: 1,
      latestPublishedScalingConfig: {
        minExecutionEnvironments: 1,
        maxExecutionEnvironments: 4,
      },
    });
  }
}
