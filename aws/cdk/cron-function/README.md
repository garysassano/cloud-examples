# cdk-cron-function

CDK app that triggers a Lambda function at a specified regular interval.

### Related Apps

- [gcp-examples/cdktn/scheduled-function](https://github.com/garysassano/gcp-examples/tree/main/cdktn/scheduled-function) - Uses GCP instead of AWS; built with CDKTN instead of AWS CDK.

## Prerequisites

- **_AWS:_**
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain.

## Installation

```sh
mise install
pnpm install
```

## Deployment

```sh
pnpm run deploy
```

## Cleanup

```sh
pnpm destroy
```

## Architecture Diagram

![Architecture Diagram](./src/assets/arch-diagram.svg)
