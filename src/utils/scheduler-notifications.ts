import type { MessageReceipt } from "../services/messaging.service.js";
import type { MessagePlatform } from "../shared/types/messaging.types.js";
import type { IRegisteredChannel } from "../shared/types/channel.types.js";
import { extractErrorMessage } from "./error.js";

export type ScheduledReceipt = { target: string } & MessageReceipt;
export type ScheduledSender = (message: string) => Promise<ScheduledReceipt[] | string | null>;

export interface ISchedulerNotificationLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ISchedulerNotificationDeps {
  hasAdapter: (platform: MessagePlatform) => boolean;
  sendToChannelAsync: (platform: MessagePlatform, channelId: string, message: string) => Promise<MessageReceipt>;
  logger: ISchedulerNotificationLogger;
}

export interface ISchedulerNotificationOptions {
  errorPrefix: string;
  taskId?: string;
}

function getDeliveryTargetKey(platform: MessagePlatform, channelId: string): string {
  return `${platform}:${channelId}`;
}

export async function notifySchedulerChannelsWithDedupAsync(
  channels: IRegisteredChannel[],
  message: string,
  options: ISchedulerNotificationOptions,
  deps: ISchedulerNotificationDeps,
): Promise<ScheduledReceipt[]> {
  // Knowing a Telegram chat does not mean it opted into scheduler alerts.
  const attempted = new Set<string>();
  const receipts: ScheduledReceipt[] = [];
  for (const channel of channels) {
    if (!channel.receiveNotifications) continue;
    const target = getDeliveryTargetKey(channel.platform, channel.channelId);
    if (attempted.has(target)) continue;
    attempted.add(target);
    try {
      if (!deps.hasAdapter(channel.platform)) throw new Error("Notification platform unavailable");
      const receipt = await deps.sendToChannelAsync(channel.platform, channel.channelId, message);
      if (receipt.status === "failed") throw new Error("Channel did not accept the notification");
      receipts.push({ target, ...receipt });
    } catch (error) {
      receipts.push({ target, status: "failed", id: null });
      deps.logger.error(`${options.errorPrefix} ${target}`, {
        error: extractErrorMessage(error), taskId: options.taskId,
      });
    }
  }
  return receipts;
}
