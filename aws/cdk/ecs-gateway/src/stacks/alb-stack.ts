import { SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import { Cluster, CpuArchitecture, LogDrivers, OperatingSystemFamily } from "aws-cdk-lib/aws-ecs";
import { ApplicationLoadBalancedFargateService } from "aws-cdk-lib/aws-ecs-patterns";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { Duration, Stack, type StackProps } from "aws-cdk-lib/core";
import type { Construct } from "constructs";
import { APPS } from "../utils/apps.js";

/**
 * The same two services, each behind an Application Load Balancer that this stack manages,
 * for comparison with the gateway. Without a domain of its own, a load balancer serves
 * plain HTTP on its AWS-generated DNS name.
 */
export class AlbStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    //==============================================================================
    // VPC
    //==============================================================================

    const defaultVpc = Vpc.fromLookup(this, "DefaultVpc", { isDefault: true });

    //==============================================================================
    // ECS SERVICES
    //==============================================================================

    const cluster = new Cluster(this, "Cluster", { vpc: defaultVpc });

    for (const app of APPS) {
      const logGroup = new LogGroup(this, `${app.name}LogGroup`, {
        retention: RetentionDays.ONE_WEEK,
      });

      // The default VPC has only public subnets, so tasks get public IPs to pull images
      // instead of going through a NAT gateway or VPC endpoints.
      const service = new ApplicationLoadBalancedFargateService(this, `${app.name}Service`, {
        cluster,
        taskSubnets: { subnetType: SubnetType.PUBLIC },
        assignPublicIp: true,
        publicLoadBalancer: true,
        cpu: 256,
        memoryLimitMiB: 512,
        runtimePlatform: {
          cpuArchitecture: CpuArchitecture.ARM64,
          operatingSystemFamily: OperatingSystemFamily.LINUX,
        },
        taskImageOptions: {
          image: app.image,
          containerName: app.name,
          containerPort: app.containerPort,
          logDriver: LogDrivers.awsLogs({ logGroup, streamPrefix: app.name.toLowerCase() }),
        },
        desiredCount: 2,
        minHealthyPercent: 100,
        circuitBreaker: { rollback: true },
        healthCheckGracePeriod: Duration.seconds(30),
      });

      //==============================================================================
      // ALB
      //==============================================================================

      // The same health check and deregistration delay as the gateway's connectors.
      service.targetGroup.configureHealthCheck({
        path: "/",
        healthyHttpCodes: "200",
        interval: Duration.seconds(10),
        healthyThresholdCount: 2,
      });
      service.targetGroup.setAttribute("deregistration_delay.timeout_seconds", "30");
    }
  }
}
