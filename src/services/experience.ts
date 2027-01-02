import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { getKnowledgeDir } from "../utils/paths.js";

// The task catalog and learned notes use the same language-independent ranking.
// Prefixes let short forms match longer terms. Never choose or run a tool here.
function terms(text: string): string[] {
  return [...new Set(text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [])].filter(word => word.length >= 3);
}

export function matchTerms(query: string, text: string): number {
  const tokens = terms(text);
  return terms(query).filter(term => tokens.some(token =>
    token === term || (term.length >= 4 && token.startsWith(term)))).length;
}

export function safeNote(value: string): boolean {
  return !/(?:password|passphrase|heslo|api[-_ ]?key|private[-_ ]?key|secret|bearer\s|authorization:|cookie:|access[-_ ]?token|-----BEGIN|:\/\/[^/\s]+@|[?&]\w+=|[a-z0-9_/+=-]{32,})/i.test(value);
}

export const noteSchema = z.object({
  kind: z.enum(["fact", "method", "experience"]),
  topic: z.string().trim().min(2).max(80),
  text: z.string().trim().min(4).max(320),
});
const suggestions = z.array(noteSchema).max(3);
const savedSchema = noteSchema.extend({ id: z.string(), at: z.number() });
const stateSchema = z.object({ enabled: z.boolean(), notes: z.array(savedSchema) });
type State = z.infer<typeof stateSchema>;
type Note = z.infer<typeof noteSchema>;

const day = 86_400_000;
const retention = { fact: Infinity, method: 180 * day, experience: 30 * day };
const key = (note: Note) => note.kind + ":" + note.topic.trim().toLowerCase().replace(/\s+/g, " ");

// One small atomic snapshot per private chat, outside the clearable session.
// Use synchronous read-modify-rename so a command cannot race a background save.
export class ExperienceStore {
  private readonly file: string;

  constructor(platform: string, chatId: string) {
    const id = createHash("sha256").update(JSON.stringify([platform, chatId])).digest("hex");
    this.file = path.join(getKnowledgeDir(), "experience", id + ".json");
  }

  read(): State {
    if (!existsSync(this.file)) return { enabled: true, notes: [] };
    const state = stateSchema.parse(JSON.parse(readFileSync(this.file, "utf8")));
    state.notes = state.notes.filter(note => Date.now() - note.at < retention[note.kind]);
    return state;
  }

  private write(state: State): void {
    mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + "." + randomUUID();
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600, flag: "wx" });
    renameSync(temp, this.file);
  }

  save(notes: Note[]): void {
    const state = this.read();
    if (!state.enabled || !notes.length) return;
    for (const note of suggestions.parse(notes)) {
      if (!safeNote(note.topic + " " + note.text)) continue;
      const previous = state.notes.find(item => key(item) === key(note));
      state.notes = state.notes.filter(item => item !== previous && item.text !== note.text);
      state.notes.unshift({ ...note, at: Date.now(), id: previous?.id ?? randomUUID().slice(0, 8) });
    }
    // A stream of tool activity must not evict personal preferences.
    const counts = { fact: 0, method: 0, experience: 0 };
    state.notes = state.notes.filter(note => ++counts[note.kind] <= 48);
    this.write(state);
  }

  recall(query: string): Note[] {
    const { enabled, notes } = this.read();
    if (!enabled) return [];
    const ranked = notes.map(note => ({ note, score: matchTerms(query, note.topic + " " + note.text) }))
      .filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
    // Keep a small profile available even for short follow-ups in another language.
    const profile = notes.filter(note => note.kind === "fact").slice(0, 3);
    return [...new Set([...ranked.slice(0, 4).map(x => x.note), ...profile])].slice(0, 6)
      .map(({ kind, topic, text }) => ({ kind, topic, text }));
  }

  command(arg: string): string {
    const state = this.read();
    if (arg === "on" || arg === "off") {
      state.enabled = arg === "on";
      this.write(state);
      return "Automatic learning and recall " + arg + ".";
    }
    if (arg === "clear") {
      this.write({ ...state, notes: [] });
      return "Learned notes deleted. Scheduled tasks and chat history are unchanged.";
    }
    if (arg.startsWith("forget ")) {
      const id = arg.slice(7).trim();
      if (!state.notes.some(note => note.id === id)) return "Unknown note ID.";
      this.write({ ...state, notes: state.notes.filter(note => note.id !== id) });
      return "Note deleted.";
    }
    const page = /^\d{1,3}$/.test(arg) ? Math.max(1, Number(arg)) : 1;
    const entries = state.notes.slice((page - 1) * 8, page * 8);
    return ["Automatic learning and recall " + (state.enabled ? "on" : "off") + ". " + state.notes.length + " notes.",
      ...entries.map(n => n.id + " • " + n.kind + " • " + n.topic + "\n" + n.text),
      "/memory [page] | /memory forget ID | /memory clear | /memory on | /memory off"].join("\n\n");
  }
}
