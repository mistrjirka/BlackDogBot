/**
 * Return an exclusive UTF-16 end offset. If a display limit would split an
 * HTTP(S) link, leave the whole link for the next window. Never increase the
 * caller's budget. Look ahead just far enough to catch a cut in "https://".
 */
export function linkSafeEnd(text: string, start: number, limit: number): number {
  const end = start + limit;
  if (end >= text.length) return text.length;
  const window = text.slice(start, end + 8);
  for (const match of window.matchAll(/https?:\/\/[^\s<>"\\]*/gi)) {
    const pos = start + match.index;
    if (pos >= end) break;
    if (pos + match[0].length > end) return pos;
  }
  return end;
}
