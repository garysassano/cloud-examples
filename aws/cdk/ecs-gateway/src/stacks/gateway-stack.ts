import { CfnServicePropsMixin } from "@aws-cdk/cfn-property-mixins/aws-ecs";
import { SubnetType, Vpc } from "aws-cdk-lib/aws-ec2";
import {
  CfnGateway,
  CfnGatewayClusterAssociations,
  Cluster,
  CpuArchitecture,
  FargateService,
  FargateTaskDefinition,
  LogDrivers,
  OperatingSystemFamily,
} from "aws-cdk-lib/aws-ecs";
import { ManagedPolicy, Role, ServicePrincipal } from "aws-cdk-lib/aws-iam";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import { CfnOutput, Stack, type StackProps, Validations } from "aws-cdk-lib/core";
import {
  AwsCustomResource,
  AwsCustomResourcePolicy,
  PhysicalResourceId,
} from "aws-cdk-lib/custom-resources";
import type { Construct } from "constructs";
import { APPS } from "../utils/apps.js";

// The named container port that the gateway connector routes traffic to.
const PORT_NAME = "web";

/**
 * Two ECS services on Fargate behind one ECS Gateway. ECS provisions the Application Load
 * Balancer, its HTTPS listener, a certificate and hostname per service, the listener rules,
 * target groups and security groups, and shares one load balancer across up to 25 services.
 * @see https://docs.aws.amazon.com/AmazonECS/latest/developerguide/gateway-overview.html
 */
export class GatewayStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps = {}) {
    super(scope, id, props);

    //==============================================================================
    // VPC
    //==============================================================================

    const defaultVpc = Vpc.fromLookup(this, "DefaultVpc", { isDefault: true });

    //==============================================================================
    // IAM
    //==============================================================================

    // Role that ECS uses to create and remove the load balancers, listeners, target groups,
    // security groups and certificates behind the gateway.
    const infrastructureRole = new Role(this, "GatewayInfrastructureRole", {
      assumedBy: new ServicePrincipal("ecs.amazonaws.com"),
      managedPolicies: [
        ManagedPolicy.fromAwsManagedPolicyName(
          "AmazonECSInfrastructureRoleForGatewayHostSharedALB",
        ),
      ],
    });

    //==============================================================================
    // ECS GATEWAY
    //==============================================================================

    // Creating a gateway provisions nothing; ECS creates the first load balancer when the
    // first service connects. Without subnets, the gateway covers every subnet of the default
    // VPC, so it serves services in any of its Availability Zones.
    const gateway = new CfnGateway(this, "Gateway", {
      gatewayName: this.stackName,
      infrastructureRoleArn: infrastructureRole.roleArn,
      // On by default and passed on to the load balancers, which would make `cdk destroy`
      // fail on the gateway.
      deletionProtection: false,
      configuration: {
        hostSharedAlb: {
          scheme: "internet-facing",
          // The default, dualstack, needs IPv6 subnets, which the default VPC does not have.
          networkConfiguration: { ipAddressType: "ipv4" },
        },
      },
    });

    const cluster = new Cluster(this, "Cluster", { vpc: defaultVpc });

    // Services in a cluster can connect only to the gateways associated with it.
    const association = new CfnGatewayClusterAssociations(this, "GatewayClusterAssociation", {
      gateway: gateway.attrArn,
      cluster: cluster.clusterArn,
    });

    //==============================================================================
    // ECS SERVICES
    //==============================================================================

    for (const app of APPS) {
      const logGroup = new LogGroup(this, `${app.name}LogGroup`, {
        retention: RetentionDays.ONE_WEEK,
      });

      const taskDefinition = new FargateTaskDefinition(this, `${app.name}TaskDefinition`, {
        cpu: 256,
        memoryLimitMiB: 512,
        runtimePlatform: {
          cpuArchitecture: CpuArchitecture.ARM64,
          operatingSystemFamily: OperatingSystemFamily.LINUX,
        },
      });
      taskDefinition.addContainer(app.name, {
        image: app.image,
        portMappings: [{ name: PORT_NAME, containerPort: app.containerPort }],
        logging: LogDrivers.awsLogs({ logGroup, streamPrefix: app.name.toLowerCase() }),
      });

      // The default VPC has only public subnets, so tasks get public IPs to pull images
      // instead of going through a NAT gateway or VPC endpoints.
      const service = new FargateService(this, `${app.name}Service`, {
        cluster,
        taskDefinition,
        vpcSubnets: { subnetType: SubnetType.PUBLIC },
        assignPublicIp: true,
        desiredCount: 2,
        minHealthyPercent: 100,
        circuitBreaker: { rollback: true },
      });
      service.with(
        // FargateService has no property for gateway connectors yet (aws/aws-cdk#39445).
        new CfnServicePropsMixin({
          gatewayConnectors: [
            {
              portName: PORT_NAME,
              healthCheck: {
                healthCheckPath: "/",
                healthCheckIntervalSeconds: 10,
                healthyThresholdCount: 2,
              },
              // nginx and httpd have no long-lived requests to drain, so the 300-second
              // default only slows down deployments. A connector's target group settings can
              // be set only when the service first connects.
              deregistrationDelay: { timeoutSeconds: 30 },
            },
          ],
        }),
      );

      // CloudFormation accepts DeregistrationDelay on a gateway connector, but the resource
      // schemas in @aws/cloudformation-validate, which runs `cdk synth --strict`, predate it.
      Validations.of(service).acknowledge({
        id: "CloudFormation-Validate::F3002",
        reason: "GatewayConnectors.DeregistrationDelay is newer than the bundled schema",
      });

      // ECS rejects a gateway connector unless an association is already active.
      service.node.addDependency(association);

      //==============================================================================
      // SERVICE URL
      //==============================================================================

      // Each service gets a random hostname under ecs.<region>.on.aws, which ECS reports on
      // the gateway route it creates for the service, not on the service itself. The SDK in
      // the Lambda runtime predates the gateway APIs, so both calls install the latest one.
      const route = new AwsCustomResource(this, `${app.name}GatewayRoute`, {
        onUpdate: {
          service: "ECS",
          action: "listGatewayRoutes",
          parameters: {
            gateway: gateway.attrArn,
            cluster: cluster.clusterArn,
            service: service.serviceArn,
          },
          physicalResourceId: PhysicalResourceId.fromResponse("gatewayRoutes.0.gatewayRouteArn"),
          outputPaths: ["gatewayRoutes.0.gatewayRouteArn"],
        },
        installLatestAwsSdk: true,
        policy: AwsCustomResourcePolicy.fromSdkCalls({
          resources: AwsCustomResourcePolicy.ANY_RESOURCE,
        }),
      });
      route.node.addDependency(service);

      const routeUrl = new AwsCustomResource(this, `${app.name}GatewayRouteUrl`, {
        onUpdate: {
          service: "ECS",
          action: "describeGatewayRoute",
          parameters: {
            gatewayRouteArn: route.getResponseField("gatewayRoutes.0.gatewayRouteArn"),
          },
          physicalResourceId: PhysicalResourceId.fromResponse("gatewayRoute.gatewayRouteArn"),
          outputPaths: ["gatewayRoute.serviceUrl"],
        },
        installLatestAwsSdk: true,
        policy: AwsCustomResourcePolicy.fromSdkCalls({
          resources: AwsCustomResourcePolicy.ANY_RESOURCE,
        }),
      });

      new CfnOutput(this, `${app.name}Url`, {
        value: routeUrl.getResponseField("gatewayRoute.serviceUrl"),
      });
    }
  }
}
