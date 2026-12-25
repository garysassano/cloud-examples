import { Logger } from "@aws-lambda-powertools/logger";
import { parse } from "@aws-lambda-powertools/parser";
import { EventBridgeEnvelope } from "@aws-lambda-powertools/parser/envelopes/eventbridge";
import { EcsTaskStateChangeDetailSchema } from "@aws-lambda-powertools/parser/schemas/ecs";
import type { EcsTaskStateChangeDetail } from "@aws-lambda-powertools/parser/types";
import { DescribeTaskDefinitionCommand, ECSClient } from "@aws-sdk/client-ecs";
import type { Context } from "aws-lambda";

const ecs = new ECSClient();
const logger = new Logger();

// A failing service sends many events for the same task definition revision, whose
// tags this environment then reads only once.
const tagsByTaskDefinition = new Map<string, Record<string, string>>();

const getTags = async (taskDefinition: string) => {
  const cached = tagsByTaskDefinition.get(taskDefinition);
  if (cached) return cached;

  const response = await ecs.send(
    new DescribeTaskDefinitionCommand({ taskDefinition, include: ["TAGS"] }),
  );
  const tags: Record<string, string> = {};
  for (const { key, value } of response.tags ?? []) {
    if (key) tags[key] = value ?? "";
  }
  tagsByTaskDefinition.set(taskDefinition, tags);
  return tags;
};

/**
 * ECS names the error category before a colon. On Fargate it comes first, as in
 * `ResourceInitializationError: unable to pull secrets ...`, but the docs also show it
 * after context, as in `Fetching secret data ...: ResourceNotFoundException: ...`, so
 * the first category anywhere in the reason wins.
 */
const ERROR_CATEGORY = /\b([A-Z][A-Za-z]*(?:Error|Exception)):/;

const getErrorCode = ({ stopCode, stoppedReason = "" }: EcsTaskStateChangeDetail) =>
  ERROR_CATEGORY.exec(stoppedReason)?.[1] ?? stopCode;

export const handler = async (event: unknown, context: Context): Promise<void> => {
  logger.addContext(context);

  const detail = parse(event, EventBridgeEnvelope, EcsTaskStateChangeDetailSchema);
  const [groupType, groupName] = detail.group?.split(":", 2) ?? [];

  logger.info("ECS task stopped with an error", {
    ecs_cluster: detail.clusterArn.split("/").pop(),
    ecs_service: groupType === "service" ? groupName : undefined,
    ecs_task_id: detail.taskArn.split("/").pop(),
    ecs_task_definition: detail.taskDefinitionArn.split("/").pop(),
    error_code: getErrorCode(detail),
    error_message: detail.stoppedReason,
    exit_codes: Object.fromEntries(
      detail.containers
        .filter((container) => container.exitCode !== undefined)
        .map((container) => [container.name, container.exitCode]),
    ),
    tags: await getTags(detail.taskDefinitionArn),
  });
};
