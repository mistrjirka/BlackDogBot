import type { IScheduledTask } from "../shared/types/index.js";
import type { ScheduledReceipt, ScheduledSender } from "../utils/scheduler-notifications.js";
import { getSafeTimestamp } from "../utils/time.js";

/**
 * Result returned by the cron agent after executing a task.
 */
export interface ICronAgentResult {
  text: string;
  stepsCount: number;
}

/**
 * Dependencies injected into the cron task executor.
 * This allows the executor to be tested with mocks.
 */
export interface ICronTaskExecutorDeps {
  /** Broadcast a message to all channels that have receiveNotifications=true */
  broadcastToNotificationChannelsAsync: (message: string) => Promise<ScheduledReceipt[]>;
  broadcastCronMessage: (taskName: string, message: string) => void;
  logInfo: (message: string, meta?: Record<string, unknown>) => void;
  executeTaskAsync: (
    task: IScheduledTask,
    sender: ScheduledSender,
  ) => Promise<ICronAgentResult>;
  openJobLogAsync: (key: string, path: string) => Promise<void>;
  closeJobLog: (key: string) => void;
  getJobLogPath: (taskName: string, timestamp: string) => string;
}

/** Only finish_task may send. Keep the summary private for every schedule. */
export async function executeCronTaskAsync(
  task: IScheduledTask,
  deps: ICronTaskExecutorDeps,
): Promise<void> {
  const toolMessageSender: ScheduledSender = async (message: string) => {
    deps.logInfo(`[Cron:${task.name}] ${message}`, { taskId: task.taskId });
    deps.broadcastCronMessage(task.name, message);
    return deps.broadcastToNotificationChannelsAsync(message);
  };

  const safeTimestamp: string = getSafeTimestamp();
  const jobLogPath: string = deps.getJobLogPath(task.name, safeTimestamp);
  const jobLogKey: string = task.taskId;

  await deps.openJobLogAsync(jobLogKey, jobLogPath);

  try {
    const result: ICronAgentResult = await deps.executeTaskAsync(task, toolMessageSender);

    if (result.text) {
      deps.logInfo(`[Cron:${task.name}] Result: ${result.text}`, { taskId: task.taskId });
    }
  } finally {
    deps.closeJobLog(jobLogKey);
  }
}
