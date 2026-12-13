# cdk-ecs-gateway

CDK app that runs two web servers, NGINX and Apache httpd, as Amazon ECS services on Fargate behind one [Amazon ECS Gateway](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/gateway-overview.html). ECS creates and runs the Application Load Balancer for them, gives each service its own HTTPS hostname and certificate, and shares the load balancer across up to 25 services.

The app can also deploy the same two services the classic way, each behind an Application Load Balancer of its own, to compare the two.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli_auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
  - The target Region must have a default VPC with public subnets in at least two Availability Zones.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.

## Installation

```sh
mise install
pnpm install
```

## Deployment

```sh
pnpm run deploy --all
```

This deploys the gateway and both services. To deploy them behind a load balancer each instead, or both ways side by side, pass `-c ingress=alb` or `-c ingress=all`:

```sh
pnpm run deploy --all -c ingress=all
```

The first deployment takes about eight minutes, most of it spent while ECS creates the load balancer. Each stack prints the URL of each service as an output.

## Usage

```sh
curl https://<id>.ecs.<region>.on.aws/
```

Each hostname reaches its own service, NGINX or httpd, although both resolve to the same load balancer.

## Cleanup

```sh
pnpm destroy --all -c ingress=all
```

With `-c ingress=all` the app includes both stacks, so this removes whichever you deployed. Deleting the services removes their routes, and ECS deletes the load balancer, listener, certificates, target groups and security groups when the last service leaves. Nothing is left behind.

## Architecture Diagram

### High Level

![Architecture Diagram - High Level](./src/assets/arch-hld.svg)

### Low Level

![Architecture Diagram - Low Level](./src/assets/arch-lld.svg)

1. **Requesting a hostname**
   - A client calls `https://<id>.ecs.<region>.on.aws`. Every service's hostname resolves to the same load balancer, which presents the certificate for the requested hostname.

2. **Forwarding by host**
   - The listener matches the `Host` header against each route's rule and forwards the request to that service's target group, whose targets are the service's tasks. A hostname without a rule gets a 404.

3. **Associating the gateway**
   - At deployment, the stack creates the gateway, which provisions nothing yet, and associates it with the cluster. Only services in a cluster associated with a gateway can connect to it.

4. **Deploying a service**
   - Each service has a gateway connector that names its container port `web`. When the service deploys, ECS acts with the gateway's infrastructure role, which carries the AWS managed policy `AmazonECSInfrastructureRoleForGatewayHostSharedALB`.

5. **Creating the ingress**
   - For the first service that connects, ECS creates the load balancer, its HTTPS listener and its security group. For each service it creates a gateway route: a random hostname, an ACM certificate for it, a host-header listener rule and a target group with the connector's health check. The stack then reads each route's URL with `ecs:ListGatewayRoutes` and `ecs:DescribeGatewayRoute`.

## Application Details

- **CloudFormation resources, no L2 construct.** `aws-cdk-lib` has `CfnGateway` and `CfnGatewayClusterAssociations`, and `CfnService` takes gateway connectors, but there is no L2 support yet ([aws/aws-cdk#39445](https://github.com/aws/aws-cdk/issues/39445)). The services are `FargateService` constructs, and a `CfnServicePropsMixin` from `@aws-cdk/cfn-property-mixins` adds the gateway connector.
- **Deletion protection off.** A gateway has deletion protection on by default and passes it to its load balancers, so `cdk destroy` would fail on it.
- **IPv4 only.** A gateway's load balancers are dual-stack by default, which needs subnets with IPv6 ranges, and the default VPC has none.
- **An association before the services.** ECS rejects a gateway connector unless an association between the gateway and the cluster is already active, so each service depends on it.
- **The URL from custom resources.** ECS reports each service's hostname on the gateway route it creates, not on the service. Two `AwsCustomResource` calls find the route and read its URL. They install the latest AWS SDK, because the one in the Lambda runtime predates the gateway APIs.
- **One acknowledged validation.** CloudFormation accepts `DeregistrationDelay` on a gateway connector, but the schemas that `cdk synth --strict` validates against predate it, so the stack acknowledges `CloudFormation-Validate::F3002` on each service.
- **Images from ECR Public.** Both images come from the ECR Public mirror of Docker Hub's official images, so pulls need no credentials and Docker Hub's rate limit does not apply.

## Comparison

Measured on 2026-12-13 in `eu-central-1` by deploying both stacks with two services each, then reading back what each created.

|                            | ECS Gateway (`-c ingress=gateway`)      | One load balancer per service (`-c ingress=alb`) |
| -------------------------- | --------------------------------------- | ------------------------------------------------ |
| Application Load Balancers | 1, created and managed by ECS           | 2, one per service, in the stack                 |
| Public IPv4 addresses      | 3, one per Availability Zone            | 6, three per load balancer                       |
| Listener                   | HTTPS on 443 only, one rule per service | HTTP on 80, one per load balancer                |
| Certificate                | One per service, issued by ACM          | None; HTTPS needs a domain and a certificate     |
| Service URL                | `https://<id>.ecs.eu-central-1.on.aws`  | `http://<name>.eu-central-1.elb.amazonaws.com`   |
| First deployment           | 7.7 minutes                             | 4.0 minutes                                      |

### Cost

The gateway itself is free: you pay for the load balancers, logs and data transfer it uses, at the usual prices. With `eu-central-1` list prices as of 2026-12-13, each internet-facing load balancer in three Availability Zones costs $0.027 an hour, plus $0.005 an hour for each of its three public IPv4 addresses, or about $30.66 a month before load balancer capacity units (LCUs, $0.008 each per hour). Fargate costs the same both ways.

| Services | ECS Gateway | One load balancer per service |
| -------- | ----------- | ----------------------------- |
| 2        | $30.66      | $61.32                        |
| 10       | $30.66      | $306.60                       |
| 25       | $30.66      | $766.50                       |
| 26       | $61.32      | $797.16                       |

A shared load balancer bills LCUs on the combined traffic of its services. Its rule count grows with them too: the first 10 rules each request is evaluated against are free, and beyond that, 1,000 rule evaluations a second make one LCU.
