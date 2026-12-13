import { ContainerImage } from "aws-cdk-lib/aws-ecs";

export interface App {
  /** Used in construct IDs, log stream prefixes and output names. */
  readonly name: string;
  readonly image: ContainerImage;
  readonly containerPort: number;
}

// Two different web servers, so each hostname visibly reaches its own service. Both
// images come from the ECR Public mirror of Docker Hub's official images, so pulls need
// no credentials and no Docker Hub rate limit applies.
export const APPS: readonly App[] = [
  {
    name: "Nginx",
    image: ContainerImage.fromRegistry("public.ecr.aws/docker/library/nginx:stable-alpine"),
    containerPort: 80,
  },
  {
    name: "Httpd",
    image: ContainerImage.fromRegistry("public.ecr.aws/docker/library/httpd:alpine"),
    containerPort: 80,
  },
];
