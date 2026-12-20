import { marked } from "/marked.js";
import clean from "/purify.js";
const $ = (id) => document.getElementById(id),
  main = document.querySelector("main");
const el = (tag, parent, text = "") => {
  const n = document.createElement(tag);
  n.textContent = text;
  parent.append(n);
  return n;
};
let account = "";
let id = "",
  count = 0,
  busy = false,
  timer,
  epoch = 0,
  group,
  tools = new Map(),
  start;
async function api(path, body) {
  const res = await fetch(
    path,
    body
      ? {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Chat-Account": account,
          },
          body: JSON.stringify(body),
        }
      : { headers: { "X-Chat-Account": account } },
  );
  if (res.status === 401) {
    if (!$("login").open && id) {
      location.reload();
      throw Error("Session expired");
    }
    if (!$("login").open) $("login").showModal();
    throw Error("Sign in required");
  }
  if (!res.ok)
    throw Error(
      res.status === 409
        ? "Another run is active. Open it from Chats."
        : "Request failed (" + res.status + ")",
    );
  return res.json();
}
function render(row) {
  const { kind, text, key, time } = row,
    feed = $("feed");
  $("empty").hidden = true;
  if (kind === "context") {
    const c = JSON.parse(text),
      limit = c.limit || c.window;
    const fmt = (n) => n.toLocaleString("en-US");
    $("meter").textContent =
      "≈ " +
      fmt(Math.max(0, limit - c.used)) +
      (c.limit ? " until compaction" : " tokens left");
    $("meter").title =
      fmt(c.used) +
      " used · " +
      fmt(limit) +
      " threshold · " +
      fmt(c.window) +
      " context";
    return;
  }
  if (kind === "thinking") {
    const d = el("details", feed);
    d.open = !$("thinking").hidden && $("thinking").open;
    el("summary", d, "Thinking");
    el("pre", d, text);
    $("thinking").hidden = true;
    $("thought").textContent = "";
    return;
  }
  if (kind === "user") {
    if (group) group.open = false;
    group = null;
    start = time;
    el("div", feed, text).className = "user";
    return;
  }
  if (kind === "answer" || kind === "message") {
    if (group) group.open = false;
    group = null;
    const box = el("section", feed);
    box.innerHTML = clean.sanitize(marked.parse(text), {
      USE_PROFILES: { html: true },
      FORBID_TAGS: [
        "img",
        "form",
        "input",
        "button",
        "style",
        "video",
        "audio",
        "textarea",
      ],
      FORBID_ATTR: ["style", "id", "name"],
    });
    for (const a of box.querySelectorAll("a")) {
      if (!/^https?:\/\//i.test(a.href)) a.removeAttribute("href");
      a.target = "_blank";
      a.rel = "noopener noreferrer";
    }
    if (start)
      el(
        "small",
        box,
        "BlackDogBot  ·  " + ((time - start) / 1000).toFixed(1) + " s",
      );
    return;
  }
  if (kind === "error") {
    el("p", feed, text).className = "error";
    return;
  }
  if (!group && !tools.has(key)) {
    group = el("details", feed);
    group.open = true;
    el("summary", group, "Activity");
  }
  if (kind === "tool") {
    pending.get(key)?.remove();
    pending.delete(key);
    const card = el("details", group),
      name = text
        .split(" ")[0]
        .replace(/^mcp\.[^.]+\./, "")
        .replaceAll("_", " ");
    const label = el("summary", card, "◌ " + name);
    const url = text.match(/"url":\s*"(https?:[^"]+)"/i)?.[1];
    if (url) {
      const a = el("a", card, url);
      a.href = url;
      a.rel = "noopener noreferrer";
      a.target = "_blank";
    }
    card.open = true;
    el("pre", card, text);
    tools.set(key, { label, card, time, name });
  } else if (tools.has(key)) {
    const t = tools.get(key),
      bad = kind === "failure";
    t.label.textContent =
      (bad ? "× " : "✓ ") +
      t.name +
      " · " +
      ((time - t.time) / 1000).toFixed(1) +
      " s";
    t.card.open = false;
    t.label.className = kind;
    t.finished = true;
    el("pre", t.card, text);
  } else if (kind === "image") {
    const a = el("a", group);
    a.href = text;
    a.target = "_blank";
    a.rel = "noopener";
    const img = el("img", a);
    img.src = text;
    img.alt = "Firefox screenshot";
  } else el("div", group, text).className = "note";
  if (!group) return;
  const failures = group.querySelectorAll(".failure").length;
  const num = group.querySelectorAll("details").length;
  group.firstChild.textContent =
    (num ? num + (num === 1 ? " tool call" : " tool calls") : "Activity") +
    (failures ? " · " + failures + " failed" : "");
}
function running(on) {
  busy = on;
  $("effort").disabled = on;
  $("send").hidden = on && account === "guest";
  $("msg").disabled = on && account === "guest";
  $("send").textContent = on ? "Steer" : "Send";
  $("stop").hidden = !on;
  $("msg").placeholder = on
    ? account === "guest"
      ? "Waiting for response"
      : "Add instructions"
    : "Message BlackDogBot";
}
let stream;
const pending = new Map();
function prepare(key, text) {
  const pre = el("pre", $("pending"), text);
  pending.set(key, pre);
}
function tick() {
  if (!busy) return;
  const runningTools = [...tools.values()].filter((t) => !t.finished);
  const elapsed = (t) =>
    Math.max(0, Math.floor((Date.now() - t) / 1000)) + " s";
  for (const t of runningTools)
    t.label.textContent = "◌ " + t.name + " · " + elapsed(t.time);
  const action = pending.size
    ? "Preparing tool"
    : runningTools.length
      ? "Running " + runningTools.map((t) => t.name).join(", ")
      : !$("thinking").hidden
        ? "Thinking"
        : $("draft").textContent
          ? "Writing"
          : "Waiting for model";
  $("status").textContent = action + " · " + elapsed(start);
}
setInterval(tick, 1000);
function poll() {
  stream?.close();
  clearTimeout(timer);
  const seq = ++epoch;
  if (!id) return;
  stream = new EventSource(
    "/events?id=" + id + "&from=" + count + "&account=" + account,
  );
  stream.onmessage = (e) => {
    if (seq !== epoch) return;
    const data = JSON.parse(e.data);
    const follow =
      !count || main.scrollHeight - main.clientHeight - main.scrollTop < 120;
    if (data.rows) {
      for (const row of data.rows) {
        render(row);
        count++;
      }
      $("draft").textContent = data.draft;
      $("thought").textContent = data.thought;
      $("thinking").hidden = !data.thought;
      pending.clear();
      $("pending").replaceChildren();
      for (const [key, text] of data.pending) prepare(key, text);
      running(data.active);
    }
    if (data.row) {
      render(data.row);
      count++;
    }
    if (data.kind === "draft") {
      $("draft").textContent = "";
      pending.clear();
      $("pending").replaceChildren();
    }
    if (data.kind === "textDelta") $("draft").append(data.text);
    if (data.kind === "thoughtDelta") {
      $("thinking").hidden = false;
      $("thought").append(data.text);
      $("thought").scrollTop = $("thought").scrollHeight;
    }
    if (data.kind === "preparing") prepare(data.key, data.text + " ");
    if (data.kind === "argument") pending.get(data.key)?.append(data.text);
    if (data.done || data.active === false) {
      stream.close();
      running(false);
      $("status").textContent = $("draft").textContent = "";
      $("pending").replaceChildren();
      $("thinking").hidden = true;
    }
    tick();
    if (follow) main.scrollTop = main.scrollHeight;
  };
  stream.onerror = async () => {
    if (seq !== epoch) return;
    stream.close();
    $("status").textContent = "Reconnecting…";
    try {
      await api("/chats");
    } catch {
      if ($("login").open) return;
    }
    if (seq === epoch) timer = setTimeout(poll, 1200);
  };
}
function openChat(next = "") {
  stream?.close();
  $("meter").textContent = "";
  $("thinking").hidden = true;
  $("pending").replaceChildren();
  epoch++;
  clearTimeout(timer);
  id = next;
  count = 0;
  group = null;
  tools.clear();
  running(false);
  $("feed").replaceChildren();
  $("draft").textContent = $("status").textContent = "";
  $("drawer").close();
  $("empty").hidden = !!id;
  localStorage.setItem("chat-" + account, id);
  if (id) poll();
}
async function init() {
  const {
      active,
      chats,
      model,
      levels,
      account: current,
    } = await api("/chats"),
    saved = localStorage.getItem("chat-" + current);
  account = current;
  $("choice").hidden = !levels.length;
  $("effort").replaceChildren();
  for (const name of levels)
    el(
      "option",
      $("effort"),
      { off: "Off", low: "Low", high: "High", xhigh: "Extra high" }[name],
    ).value = name;
  $("effort").value = localStorage.getItem("effort-" + account) || "high";
  $("effort").onchange = () =>
    localStorage.setItem("effort-" + account, $("effort").value);
  $("model").textContent =
    model + " · " + (account === "guest" ? "Guest · Chat only" : "Owner");
  $("hint").textContent =
    account === "guest"
      ? "Chat only. Tools are disabled."
      : "Ask a question or start a task";
  openChat(active || (chats.some((c) => c.id === saved) ? saved : ""));
}
$("unlock").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await api("/login", { password: $("pass").value });
    $("pass").value = "";
    $("login").close();
    await init();
  } catch {
    $("issue").textContent = "Check your access key.";
  }
};
$("logout").onclick = async () => {
  await api("/logout", {});
  location.reload();
};
$("historyBtn").onclick = async () => {
  const data = await api("/chats");
  $("chats").replaceChildren();
  for (const c of data.chats)
    el(
      "button",
      $("chats"),
      (c.id === data.active ? "● " : "") + c.title,
    ).onclick = () => openChat(c.id);
  if (!data.chats.length) el("p", $("chats"), "No chats yet");
  $("drawer").showModal();
};
$("close").onclick = () => $("drawer").close();
$("create").onclick = () => openChat();
$("stop").onclick = () =>
  api("/stop?id=" + id, {})
    .then(poll)
    .catch((e) => ($("status").textContent = e.message));
const msg = $("msg");
msg.oninput = () => {
  msg.style.height = "auto";
  msg.style.height = msg.scrollHeight + "px";
};
msg.onkeydown = (e) => {
  if (
    e.key === "Enter" &&
    !e.shiftKey &&
    !e.isComposing &&
    !matchMedia("(pointer:coarse)").matches
  ) {
    e.preventDefault();
    $("compose").requestSubmit();
  }
};
$("compose").onsubmit = async (e) => {
  e.preventDefault();
  const text = msg.value.trim();
  if (!text || $("send").disabled || (busy && account === "guest")) return;
  const target =
    id ||
    "web-" +
      Array.from(crypto.getRandomValues(new Uint8Array(18)), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
  $("send").disabled = true;
  try {
    await api((busy ? "/steer" : "/send") + "?id=" + target, {
      text,
      effort: $("effort").value,
    });
    id = target;
    localStorage.setItem("chat-" + account, id);
    msg.value = "";
    msg.oninput();
    running(true);
    await poll();
  } catch (e) {
    $("status").textContent = e.message;
  } finally {
    $("send").disabled = false;
  }
};
init().catch((e) => ($("status").textContent = e.message));
