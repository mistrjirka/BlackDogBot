import { parseFragment, type DefaultTreeAdapterTypes as Html } from "parse5";

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

// Render the small HTML subset supported by Telegram. Never copy source
// attributes verbatim. Keep whitespace inside code, including indentation.
function render(node: Html.ChildNode, literal = false, depth = 0): string {
  if ("value" in node) {
    if (literal) return escape(node.value);
    if (!node.value.trim() && node.value.includes("\n")) return "";
    return escape(node.value.replace(/\s+/g, " "));
  }
  if (!("tagName" in node) || ["script", "style", "template"].includes(node.tagName)) return "";
  if (depth > 128) throw new RangeError("HTML nesting too deep");
  const tag = node.tagName;
  const attr = (name: string) => node.attrs.find(a => a.name === name)?.value;
  const children = node.childNodes.map(child =>
    render(child, literal || tag === "pre" || tag === "code", depth + 1));
  const body = children.join("");
  const text = body.trim();
  switch (tag) {
    case "br": return "\n";
    case "hr": return "";
    case "h1": return "<b><u>" + text + "</u></b>\n\n";
    case "h2": case "h3": case "h4": case "h5": case "h6":
      return "<b>" + text + "</b>\n\n";
    case "ul": case "ol":
      return (node.parentNode && "tagName" in node.parentNode && node.parentNode.tagName === "li" ? "\n" : "") +
        children.filter(item => item.trim()).join("\n") + "\n\n";
    case "li": return "• " + text;
    case "p": case "div": case "article": case "section": case "header": case "footer":
      return text + "\n\n";
    case "b": case "strong": case "i": case "em": case "u": case "ins":
    case "s": case "strike": case "del": case "tg-spoiler": case "pre":
      return "<" + tag + ">" + body + "</" + tag + ">";
    case "code": {
      const language = attr("class") ?? "";
      const spec = /^language-[\w.+#-]+$/.test(language) ? ' class="' + language + '"' : "";
      return "<code" + spec + ">" + body + "</code>";
    }
    case "blockquote":
      return (attr("expandable") === undefined ? "<blockquote>" : "<blockquote expandable>") + text + "</blockquote>\n";
    case "a": {
      let href = attr("href")?.trim();
      if (!href) return body;
      if (/^[\w.-]+\.[a-z]{2,}(?:[/?#]|$)/i.test(href)) href = "https://" + href;
      if (!/^(?:https?|tg):\/\//i.test(href)) return body;
      return '<a href="' + escape(href) + '">' + body + "</a>";
    }
    case "tg-emoji": {
      const id = attr("emoji-id") ?? "";
      return /^\d+$/.test(id) ? '<tg-emoji emoji-id="' + id + '">' + body + "</tg-emoji>" : body;
    }
    case "span": case "spoiler":
      return tag === "spoiler" || attr("class") === "tg-spoiler" ? "<tg-spoiler>" + body + "</tg-spoiler>" : body;
    case "img": return escape(attr("alt") ?? "");
    default: return body;
  }
}

export function telegramHtml(html: string): string {
  try {
    return parseFragment(html).childNodes.map(node => render(node)).join("").trim();
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return escape(html);
  }
}
