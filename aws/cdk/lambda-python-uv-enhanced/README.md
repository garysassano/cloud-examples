# cdk-lambda-python-uv-enhanced

CDK app that deploys the same Python handler from the same [uv](https://docs.astral.sh/uv/) project twice: with `UvPythonFunction`, a construct in this example that follows uv's [AWS Lambda guide](https://docs.astral.sh/uv/guides/integration/aws-lambda/) and adds what the guide leaves out, and with the official [`PythonFunction`](https://github.com/aws/aws-cdk/tree/main/packages/%40aws-cdk/aws-lambda-python-alpha) from `@aws-cdk/aws-lambda-python-alpha`.

Both functions use the same runtime, architecture, memory, logging and uv version. Each returns a report of how its package was loaded: the interpreter, the CPU, where each module came from, and whether Python could use its shipped bytecode.

## Prerequisites

- **_AWS:_**
  - Must have authenticated with [Default Credentials](https://docs.aws.amazon.com/cdk/v2/guide/cli.html#cli-auth) in your local environment.
  - Must have completed the [CDK bootstrapping](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html) for the target AWS environment.
- **_mise:_**
  - [Install mise](https://mise.jdx.dev/installing-mise.html), which manages the required toolchain, including uv.
- **_Docker:_**
  - Must be [installed](https://docs.docker.com/get-docker/) in your system and running at deployment, for the official construct.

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

Invoke either function:

```sh
aws lambda invoke --function-name lambda-python-uv-enhanced \
  --cli-binary-format raw-in-base64-out --payload '{"name": "uv"}' response.json
aws lambda invoke --function-name lambda-python-uv-alpha \
  --cli-binary-format raw-in-base64-out --payload '{"name": "uv"}' response.json
```

## Cleanup

```sh
pnpm destroy
```

## Application Details

### What `UvPythonFunction` does

- **Builds on the host, without Docker.** `uv pip install --python-platform aarch64-manylinux_2_34` installs wheels for Lambda's CPU and Amazon Linux 2023's glibc, whatever the host runs. When uv is missing, the same commands run in the `ghcr.io/astral-sh/uv` image.
- **Installs the project from its current source.** Third-party packages (`uv export --no-emit-local`) and then the project with any workspace members (`--only-emit-local`) install into one zip, like the official construct's. uv reuses a local package's cached build until its `pyproject.toml` changes, so the project installs with `--refresh`; otherwise a handler-only change would deploy the previous code.
- **Ships bytecode Lambda can use.** The CDK CLI zips assets with every file's mtime reset to the same fixed date, so timestamp-based `.pyc` files never match their source on Lambda. They are ignored, and the read-only code directories mean Python compiles every module again on each cold start. The construct compiles with `PYC_INVALIDATION_MODE=UNCHECKED_HASH`, which Python trusts without checking the source.
- **Installs only what the lockfile pins.** `uv export --locked` fails when `uv.lock` no longer matches `pyproject.toml`, dependencies install as wheels only (`--no-build`) and with `--require-hashes`, and `--no-installer-metadata` leaves out the files that would differ between builds.

The bytecode mode is what makes the difference in init time without SnapStart. With `UvPythonFunction` and nothing else changed, the median init over 30 forced cold starts was 287 ms with hash-based `.pyc` files, 545 ms with none, and 574 ms with timestamp-based ones (measured with the setup of the [Comparison](#comparison) below), which the function's report shows as stale. Without bytecode, it initializes as slowly as the official construct.

Nearly all of the remaining init is the handler's own imports: an import profile put about 130 ms in pydantic and pydantic-core and 85 ms more in Powertools, against about 50 ms for the Lambda runtime itself. Setting `PYDANTIC_DISABLE_PLUGINS=__all__`, which skips pydantic's scan of every installed package for plugins, cut `UvPythonFunction`'s median init to 268 ms; the example leaves it unset so both constructs run the same app. Raising memory from 512 MB to 1024 MB left init unchanged, at 290 ms.

The Python project sets `exclude-newer = "3 days"`, uv's [dependency cooldown](https://docs.astral.sh/uv/concepts/resolution/#dependency-cooldowns), to match the workspace's pnpm `minimumReleaseAge`. It keeps its package at the project root, because the official construct copies the project directory as-is rather than installing the project.

## Comparison

Measured on 2026-12-13 in `eu-central-1` with the `python3.15` runtime (Python 3.15.2), arm64, 512 MB. Builds ran on an x86_64 host, timing a whole `cdk synth` with only that function in the stack, as the median of three runs. Each run starts from an empty `cdk.out`, except the handler-only change, which keeps the previous synth's.

### Lambda

| | `UvPythonFunction` | `PythonFunction` |
| --- | --- | --- |
| Init, median of 30 forced cold starts | 287 ms | 538 ms |
| Init, p90 of 30 forced cold starts | 304 ms | 566 ms |
| First invoke after a cold start, median | 3.0 ms | 2.9 ms |
| Warm invoke, median of 50 | 2.0 ms | 1.9 ms |
| Max memory used, median | 63 MB | 68 MB |
| Bytecode on Lambda | Precompiled, hash-based, used as shipped | None shipped, so each module is compiled in memory on every cold start |
| Wheels | `aarch64` | `aarch64` |

```mermaid
xychart-beta
  title "Init duration over 30 forced cold starts (ms)"
  x-axis ["UvPythonFunction p50", "UvPythonFunction p90", "PythonFunction p50", "PythonFunction p90"]
  y-axis "Init (ms)" 0 --> 600
  bar [287, 304, 538, 566]
```

Once a function is warm, both run the same code at the same speed; the difference is all in loading it. Lambda has billed the init phase of on-demand functions [since August 2025](https://aws.amazon.com/blogs/compute/aws-lambda-standardizes-billing-for-init-phase/), so a shorter init lowers the bill as well as the latency.

#### SnapStart

The example leaves [SnapStart](https://docs.aws.amazon.com/lambda/latest/dg/snapstart.html) off. These numbers come from the same functions with it turned on (`snapStart: SnapStartConf.ON_PUBLISHED_VERSIONS`), in three rounds per function: each round published a new version and invoked it 12 times at once, so every invocation landed on a freshly restored execution environment (36 restores each).

SnapStart runs the init phase once, when a version is published, and restores later cold starts from a snapshot of it. The official construct compiles its modules during that one init, so its missing bytecode no longer slows its cold starts, and both functions restore in about the same time.

| | `UvPythonFunction` | `PythonFunction` |
| --- | --- | --- |
| Restore, median | 377 ms | 414 ms |
| Restore, p90 | 428 ms | 458 ms |
| Billed restore, median | 72 ms | 78 ms |
| First invoke after a restore, median | 58 ms | 46 ms |
| Max memory used, median | 66 MB | 70 MB |

```mermaid
xychart-beta
  title "Init without SnapStart vs restore with it, median (ms)"
  x-axis ["UvPythonFunction init", "UvPythonFunction restore", "PythonFunction init", "PythonFunction restore"]
  y-axis "Duration (ms)" 0 --> 600
  bar [287, 377, 538, 414]
```

For a function this small, SnapStart does not beat a package that loads fast on its own: a restore of either function takes longer than `UvPythonFunction`'s plain init, and the first invocation after a restore is slower than one after a plain init. Lambda bills only part of a restore (72 ms of 377 ms here), but SnapStart adds a charge for caching each published version, for at least three hours, and one for each restore. It pays off when init is expensive, as with the official construct's 538 ms, or for functions that load much more code or data.

### Package

| | `UvPythonFunction` | `PythonFunction` |
| --- | --- | --- |
| Deployed, zipped | 5.9 MB | 3.7 MB |
| Unzipped | 16 MB, bytecode included | 11 MB |

Both constructs deploy one zip, so a handler-only change uploads the whole package for either.

### Build

The functions target arm64, and the build host is x86_64, so Docker runs the official construct's arm64 bundling image under QEMU emulation. The last column builds the same function for x86_64, the host's own architecture, to show how much of the time emulation costs. `UvPythonFunction` installs wheels for either target on the host, so its times do not change.

| | `UvPythonFunction` | `PythonFunction` (arm64) | `PythonFunction` (x86_64) |
| --- | --- | --- | --- |
| Needs | uv, with Docker only as a fallback | Docker | Docker |
| Bundling image | None | 3.8 GB, the construct's default, built on the `python3.15` SAM build image | 3.7 GB |
| First synth, empty uv cache or no bundling image | 2.4 s | 106 s | 29 s |
| Synth, caches warm | 1.5 s | 4.5 s | 3.2 s |
| Synth after a handler-only change | 1.5 s | 4.6 s | 2.9 s |

```mermaid
xychart-beta
  title "First synth with empty caches (s)"
  x-axis ["UvPythonFunction", "PythonFunction (arm64)", "PythonFunction (x86_64)"]
  y-axis "Synth (s)" 0 --> 120
  bar [2.4, 106, 29]
```

On an arm64 host, such as Apple silicon or Graviton, the emulation cost moves to the x86_64 target instead, so the official construct is fastest when the target matches the host. With a matching target here, its first synth still took more than ten times as long as `UvPythonFunction`'s, and every later one about twice as long. The first synth on a new machine also pulls the SAM build image, a 0.9 GB download that these times leave out.

The official construct's default image needs a SAM build image for the function's runtime, which AWS publishes some time after the runtime itself, so on a new or preview runtime it needs a stand-in image until then. `UvPythonFunction` needs no image and works on a new runtime from day one.
