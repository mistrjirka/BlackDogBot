// A reading aid for padded Markdown tables. Never replace the saved source:
// citations, offsets and any cells omitted here still refer to the original.
export function tablePreview(text: string, budget: number): string | undefined {
  if (!text.includes("|")) return;
  const lines = text.split(/\r?\n/);
  const output: string[] = [];
  let remaining = budget;
  const cells = (line: string): string[] | undefined => {
    const row = line.trim();
    if (!row.startsWith("|") || !row.endsWith("|") || row.includes("\\|")) return;
    return row.slice(1, -1).split("|").map(cell => cell.trim());
  };

  for (let i = 1; i < lines.length - 1; i++) {
    if (!lines[i].includes("-")) continue;
    const divider = cells(lines[i]);
    if (!divider || divider.length < 2 || !divider.every(cell => /^:?-+:?$/.test(cell))) continue;
    const header = cells(lines[i - 1]);
    if (header?.length !== divider.length || cells(lines[i + 1])?.length !== header.length) continue;

    const start = i - 1;
    // Nearby text often carries the title, units, location or date.
    let caption = "";
    for (let j = start - 1; j >= 0 && j >= start - 12; j--) {
      const line = lines[j].trim();
      if (line.startsWith("|") || line.length + caption.length + 1 > 600) break;
      if (line) caption = line + "\n" + caption;
    }
    const rows: string[] = [];
    for (let j = start; j < lines.length; j++) {
      if (j === start + 1) continue;
      const row = cells(lines[j]);
      if (row?.length !== header.length) break;
      const compact = row.map(cell => cell.length > 100 ? "…" : cell).join("|");
      if (compact.length + 1 > remaining) break;
      rows.push(compact);
      remaining -= compact.length + 1;
    }
    if (rows.length < 2) break;
    if (caption.length > remaining) caption = "";
    output.push(caption + rows.join("\n"));
    remaining -= caption.length;
    i = start + rows.length;
    remaining--;
  }
  return output.length ? output.join("\n\n") : undefined;
}
