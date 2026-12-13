# cloud-examples

Examples live under `<provider>/<tool>/<example>/`, with the providers `aws/` and `cloudflare/`. For AWS CDK examples under `aws/cdk/`, use `aws/cdk/AGENTS.md`; for AWS CDKTN examples under `aws/cdktn/`, use `aws/cdktn/AGENTS.md`. An example's own `AGENTS.md`, where there is one, adds to these.

## Example READMEs

Example READMEs use this section order, leaving out any that don't apply: intro, Related Apps, Prerequisites, Configuration, Installation, Development, Deployment, Usage, Cleanup, Architecture Diagram, Application Details, Comparison.
The title is `#`, Related Apps is `###` because it belongs to the intro, every other section is `##`, and subsections under them start at `###`.

A README describes the app as it is now. Don't link upstream issues or PRs that would change it, or say what can go once they ship; track that in an issue on this repository, and update the example when the change is released.

Measured results such as timings, sizes, and costs go stale as services change, so open each set of them with "Measured on YYYY-MM-DD in `<region>`", date prices as "list prices as of YYYY-MM-DD", and update the date whenever the numbers are re-measured. Say how they were measured, such as versions, configuration, and sample size, once and where it reads best: in that sentence, a table header, the chart, or the text around it.

## Keep personal details out of the repository

Never write anything that identifies the author's machine or accounts into files, commit messages, PR titles or bodies, or PR comments: local paths such as home directories and WSL mounts, AWS profile or account names, account IDs, ARNs and resource IDs from a personal account, deployed URLs such as CloudFront, workers.dev or Modal endpoints, and tokens or secret names that are not part of the example's own documented setup. Say "a test AWS account" (or Cloudflare account) when describing where something was deployed. A squash merge copies the PR body into the commit on `main`, so check the body before opening the PR.
