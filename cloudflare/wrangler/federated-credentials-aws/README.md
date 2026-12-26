# wrangler-federated-credentials-aws

Zero-dependency Wrangler app that reads a private Amazon S3 object through Cloudflare Workers [Federated Credential Bindings](https://developers.cloudflare.com/workers/configuration/federated-credentials/) (`federated_credentials`), without storing static AWS access keys, writing OIDC exchange code, or bundling an AWS SDK.

### Related Apps

- [aws/cdk/iam-gha-oidc](../../../aws/cdk/iam-gha-oidc) - OIDC federation into AWS IAM from GitHub Actions instead of Cloudflare Workers.

## Prerequisites

- **_Cloudflare:_**
  - Must have set the `CLOUDFLARE_API_TOKEN` variable in your local environment, with `Workers Scripts:Edit` and `Account Settings:Read` permissions.
- **_AWS:_**
  - Must have the [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html) authenticated to an AWS account with permissions to create an IAM OIDC provider, an IAM role, and an S3 bucket.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages Node and pnpm.

## Configuration

Update `wrangler.jsonc` with your target AWS Region, private S3 bucket name, default object key, and IAM role ARN before the final deployment. Because AWS IAM trusts the Worker's permanent script tag (`worker:<WORKER_ID>`), deploy once first so Cloudflare creates the Worker and prints its exact issuer and subject:

1. Deploy once to obtain your Worker's federated issuer and subject (printed directly by `wrangler deploy`):

   ```sh
   pnpm run deploy
   ```

   Look for the `Federated credentials for this Worker` block in the output:

   ```text
   Issuer:  https://oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated
   Subject: worker:<WORKER_ID>
   ```

2. Register Cloudflare's federated OIDC issuer in AWS IAM (once per AWS account):

   ```sh
   aws iam create-open-id-connect-provider \
     --url "https://oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated" \
     --client-id-list sts.amazonaws.com
   ```

3. Create an IAM role whose trust policy restricts `sts:AssumeRoleWithWebIdentity` to this Worker's exact subject, audience, and `sts:RoleAuthorizedByIdp`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": {
           "Federated": "arn:aws:iam::<AWS_ACCOUNT_ID>:oidc-provider/oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated"
         },
         "Action": "sts:AssumeRoleWithWebIdentity",
         "Condition": {
           "StringEquals": {
             "oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated:aud": "sts.amazonaws.com",
             "oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated:sub": "worker:<WORKER_ID>"
           },
           "Bool": {
             "sts:RoleAuthorizedByIdp": "true"
           }
         }
       }
     ]
   }
   ```

   Attach an inline policy granting `s3:GetObject` on `arn:aws:s3:::<S3_BUCKET>/*`.

4. Create a private S3 bucket with Block Public Access enabled and upload a sample object (`hello.json`):

   ```sh
   aws s3api create-bucket --bucket <S3_BUCKET> --region <AWS_REGION> \
     --create-bucket-configuration LocationConstraint=<AWS_REGION>
   aws s3api put-public-access-block --bucket <S3_BUCKET> \
     --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
   printf '{"message":"Hello from private S3"}\n' | \
     aws s3api put-object --bucket <S3_BUCKET> --key hello.json --content-type application/json --body /dev/stdin
   ```

5. Set `AWS_REGION`, `S3_BUCKET`, `S3_KEY`, and `federated_credentials[0].role_arn` / `region` in `wrangler.jsonc`, then redeploy.

## Installation

```sh
mise install
pnpm install
```

## Deployment

```sh
pnpm run deploy
```

## Usage

Request the default object (`S3_KEY`) or pass an explicit `?key=`:

```sh
# Read the default private S3 object (hello.json)
curl -sS -i https://<worker>.workers.dev/

# Read a different key in the same bucket
curl -sS -i "https://<worker>.workers.dev/?key=dir/report.txt"
```

The Worker preserves S3's `Content-Type` and `ETag` and adds `X-S3-Bucket` and `X-S3-Key`. A missing or unauthorized object returns S3's `404` or `403`, and an OIDC/STS exchange failure returns `502` with `{ "error": ... }`.

## Cleanup

Delete the Worker and the AWS resources:

```sh
pnpm wrangler delete
aws s3api delete-object --bucket <S3_BUCKET> --key hello.json
aws s3api delete-bucket --bucket <S3_BUCKET> --region <AWS_REGION>
aws iam delete-role-policy --role-name <ROLE_NAME> --policy-name <POLICY_NAME>
aws iam delete-role --role-name <ROLE_NAME>
aws iam delete-open-id-connect-provider \
  --open-id-connect-provider-arn "arn:aws:iam::<AWS_ACCOUNT_ID>:oidc-provider/oidc.cloudflare.com/accounts/<CLOUDFLARE_ACCOUNT_ID>/federated"
```

## Architecture Diagram

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./src/assets/arch-diagram-dark.svg">
  <img alt="Architecture Diagram" src="./src/assets/arch-diagram.svg">
</picture>

## Application Details

- **No AWS credentials or SDK in Worker memory.** Declaring a `federated_credentials` binding with `provider: "aws"` exposes an `AwsCredentialBinding` (`env.AWS`). When `src/index.ts` calls `env.AWS.fetch(s3Url)`, the Workers runtime signs a short-lived Worker OIDC token, exchanges it with AWS STS outside Worker memory, and signs the outbound HTTPS request with AWS SigV4. Total upload size is `2.49 KiB` (`1.05 KiB` gzipped) with zero runtime dependencies.
- **Issuer segregation and host allowlisting.** Federated bindings mint OIDC tokens from `/accounts/<account_id>/federated`, separate from raw `oidc_tokens` bindings, so application code cannot extract raw tokens intended for federated AWS roles. The AWS binding also restricts which AWS hosts the Worker may call directly — for example, calling `sts.<region>.amazonaws.com` fails with `aws_host_not_allowed`, preventing credential chaining from inside the Worker.
- **AWS SDK v3 compatibility.** For AWS APIs where raw HTTP requests are verbose, `AwsCredentialBinding` also exposes `env.AWS.handle({ ...request })` as a drop-in AWS SDK v3 request handler.
- **Measured on 2026-12-26 in `eu-central-1`** against a test Cloudflare account and a private S3 bucket (Block Public Access enabled; direct unauthenticated S3 `GET` returned `403`): cold `GET /` returned `200` in `0.98s`, subsequent warm reads returned `200` in `0.60s–0.83s`, and an unauthorized missing key returned `403`.
