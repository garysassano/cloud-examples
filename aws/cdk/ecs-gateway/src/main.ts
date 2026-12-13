import { App, Aspects, RemovalPolicies } from "aws-cdk-lib/core";
import { DenyLogGroupCreation } from "./aspects/deny-log-group-creation.js";
import { AlbStack } from "./stacks/alb-stack.js";
import { GatewayStack } from "./stacks/gateway-stack.js";
import { getIngress } from "./utils/ingress.js";

// for development, use account/region from cdk cli
const devEnv = {
  account: process.env.CDK_DEFAULT_ACCOUNT,
  region: process.env.CDK_DEFAULT_REGION,
};

const app = new App();
const ingress = getIngress(app.node.tryGetContext("ingress"));

if (ingress === "gateway" || ingress === "all") {
  new GatewayStack(app, "cdk-ecs-gateway-dev", { env: devEnv });
}
if (ingress === "alb" || ingress === "all") {
  new AlbStack(app, "cdk-ecs-gateway-alb-dev", { env: devEnv });
}

// Delete log groups with their stacks, so nothing is left behind and a redeploy can recreate them.
RemovalPolicies.of(app).destroy({ applyToResourceTypes: ["AWS::Logs::LogGroup"] });
// Keep Lambda from recreating a deleted log group with logs it delivers late.
Aspects.of(app).add(new DenyLogGroupCreation());

app.synth();
