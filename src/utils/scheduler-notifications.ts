import type { MessagePlatform } from "../shared/types/messaging.types.js";
import type { IRegisteredChannel } from "../shared/types/channel.types.js";
import { extractErrorMessage } from "./error.js";

export interface ISchedulerNotificationLogger {
  info: (message: string, meta?: Record<string, unknown>) => void;
  warn: (message: string, meta?: Record<string, unknown>) => void;
  error: (message: string, meta?: Record<string, unknown>) => void;
}

export interface ISchedulerNotificationDeps {
  hasAdapter: (platform: MessagePlatform) => boolean;
  sendToChannelAsync: (platform: MessagePlatform, channelId: string, message: string) => Promise<void>;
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
): Promise<number> {
  // Knowing a Telegram chat does not mean it opted into scheduler alerts.
  const attempted = new Set<string>();
  let delivered = 0;
  for (const channel of channels) {
    if (!channel.receiveNotifications || !deps.hasAdapter(channel.platform)) continue;
    const target = getDeliveryTargetKey(channel.platform, channel.channelId);
    if (attempted.has(target)) continue;
    attempted.add(target);
    try {
      await deps.sendToChannelAsync(channel.platform, channel.channelId, message);
      delivered++;
    } catch (error) {
      deps.logger.error(`${options.errorPrefix} ${target}`, {
        error: extractErrorMessage(error), taskId: options.taskId,
      });
    }
  }
  return delivered;
}
