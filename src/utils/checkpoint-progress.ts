import { z } from "zod";

const counter = z.number().int().nonnegative();
const sample = z.object({
  total: counter.positive(),
  cache: counter,
  processed: counter,
  time_ms: z.number().finite().nonnegative(),
});

// llama.cpp's processed count includes the cached prefix. Only the remaining
// tokens cost prompt evaluation time. Keep no response text or raw events.
export class CheckpointProgress {
  private latest?: z.infer<typeof sample>;
  private writing = false;

  reset(): void {
    this.latest = undefined;
    this.writing = false;
  }

  observe(raw: unknown): void {
    if (!raw || typeof raw !== "object" || !("prompt_progress" in raw)) return;
    const parsed = sample.safeParse(raw.prompt_progress);
    if (!parsed.success) return;
    const { cache, processed, total } = parsed.data;
    if (cache > total || processed > total) return;
    this.latest = parsed.data;
    this.writing = processed >= total;
  }

  generating(): void {
    this.writing = true;
  }

  render(): string {
    if (!this.latest) return this.writing ? "Compacting history · writing summary" : "Compacting history…";
    const { cache, processed, total, time_ms } = this.latest;
    const done = Math.max(cache, processed);
    const percent = Math.floor(100 * done / total);
    const speed = time_ms > 0 ? Math.round((done - cache) * 1000 / time_ms) : 0;
    const count = (n: number) => n.toLocaleString("en-US");
    return [
      this.writing ? "Compacting history · writing summary" : "Compacting history · reading " + percent + "%",
      ...(!this.writing ? [count(done) + " / " + count(total) + " tokens"] : []),
      ...(cache ? [count(cache) + " cached"] : []),
      ...(speed && !this.writing ? [count(speed) + " tok/s"] : []),
    ].join(" · ");
  }
}
