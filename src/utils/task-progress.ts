import { AsyncLocalStorage } from "node:async_hooks";
import { CheckpointProgress } from "./checkpoint-progress.js";
import type { IToolCallTrace, ITraceCollector } from "../shared/types/cron.types.js";

// Each chat owns its list. Concurrent run_timed calls contribute independently.
// Telegram samples only the last step and tool name on its existing heartbeat.
export class TaskProgress {
  private static readonly scope = new AsyncLocalStorage<TaskProgress>();
  private readonly active = new Set<IToolCallTrace[]>();

  private readonly checkpoints = new Set<CheckpointProgress>();

  currentCheckpoint(): string | undefined {
    return this.checkpoints.values().next().value?.render();
  }

  static async compact<T>(work: (progress?: CheckpointProgress) => Promise<T>): Promise<T> {
    const active = TaskProgress.scope.getStore()?.checkpoints;
    if (!active) return work();
    const progress = new CheckpointProgress();
    active.add(progress);
    try {
      return await work(progress);
    } finally {
      active.delete(progress);
    }
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    return TaskProgress.scope.run(this, work);
  }

  latest(): Array<Pick<IToolCallTrace, "step" | "name"> | undefined> {
    return Array.from(this.active, traces => {
      const last = traces.at(-1);
      return last && { step: last.step, name: last.name };
    });
  }

  static async collect<T>(work: (collector: ITraceCollector) => Promise<T>) {
    const active = TaskProgress.scope.getStore()?.active;
    const traces: IToolCallTrace[] = [];
    active?.add(traces);
    try {
      const result = await work({ addTrace(trace) { traces.push(trace); } });
      return { result, traces };
    } finally {
      active?.delete(traces);
    }
  }
}
