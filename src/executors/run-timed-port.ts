import type { IAgentResult } from "../agent/base-agent.js";
import type { IScheduledTask, ScheduledRunOptions } from "../shared/types/index.js";
import type { ScheduledSender } from "../utils/scheduler-notifications.js";

export type RunTimedTaskExecutor = (
  task: IScheduledTask,
  sender: ScheduledSender,
  options?: ScheduledRunOptions,
) => Promise<IAgentResult>;

let runTimedExecutor: RunTimedTaskExecutor | null = null;

export function registerRunTimedExecutor(executor: RunTimedTaskExecutor): void {
  runTimedExecutor = executor;
}

export function getRunTimedExecutor(): RunTimedTaskExecutor {
  if (!runTimedExecutor) {
    throw new Error("Run-timed task executor has not been registered");
  }
  return runTimedExecutor;
}
