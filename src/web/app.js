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
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {},
  );
  if (res.status === 401) {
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
    t.label.className = kind;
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
  $("send").textContent = on ? "Steer" : "Send";
  $("stop").hidden = !on;
  $("msg").placeholder = on ? "Add instructions" : "Message BlackDogBot";
}
async function poll() {
  clearTimeout(timer);
  const seq = ++epoch;
  if (!id) return;
  try {
    const data = await api("/state?id=" + id + "&from=" + count);
    if (seq !== epoch) return;
    const follow =
      !count || main.scrollHeight - main.clientHeight - main.scrollTop < 100;
    for (const row of data.rows) {
      render(row);
      count++;
    }
    $("draft").textContent = data.draft;
    running(data.active === id);
    $("status").textContent = busy
      ? "Working · " + Math.floor((Date.now() - start) / 1000) + " s"
      : "";
    if (follow) main.scrollTop = main.scrollHeight;
    if (busy) timer = setTimeout(poll, 420);
  } catch (e) {
    $("status").textContent = e.message;
    if (!$("login").open) timer = setTimeout(poll, 2500);
  }
}
function openChat(next = "") {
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
  localStorage.setItem("chat", id);
  if (id) poll();
}
async function init() {
  const { active, chats, model } = await api("/chats"),
    saved = localStorage.getItem("chat");
  $("model").textContent = model;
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
  if (!text || $("send").disabled) return;
  const target =
    id ||
    "web-" +
      Array.from(crypto.getRandomValues(new Uint8Array(18)), (n) =>
        n.toString(16).padStart(2, "0"),
      ).join("");
  $("send").disabled = true;
  try {
    await api((busy ? "/steer" : "/send") + "?id=" + target, { text });
    id = target;
    localStorage.setItem("chat", id);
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
