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
  if (path === "/password" && !res.ok)
    throw Error(
      res.status === 403
        ? "Check your current password."
        : res.status === 422
          ? "Choose a different password with at least 5 characters."
          : "Could not save. Please retry.",
    );
  if (!res.ok)
    throw Error(
      res.status === 409
        ? "Another run is active. Open it from Chats."
        : "Request failed (" + res.status + ")",
    );
  return res.json();
}
const optimistic = new Map();
let thought = null;
function activity() {
  if (group) return group;
  const root = el("details", $("feed"));
  root.className = "timeline";
  root.open = true;
  const top = el("summary", root);
  const label = el("span", top, "Working");
  const stats = el("small", top);
  const rail = el("div", root);
  rail.className = "rail";
  group = {
    root,
    label,
    stats,
    rail,
    steps: 0,
    errors: 0,
    begin: start || Date.now(),
  };
  return group;
}
function updateTrace(g, end) {
  const seconds = Math.max(0, ((end || Date.now()) - g.begin) / 1000);
  g.label.textContent = end ? "Activity" : "Working";
  g.stats.textContent = [
    g.steps ? g.steps + (g.steps === 1 ? " tool" : " tools") : "",
    g.errors ? g.errors + " failed" : "",
    seconds.toFixed(1) + " s",
  ]
    .filter(Boolean)
    .join(" · ");
}
function finish(time) {
  if (!group) return;
  updateTrace(group, time);
  group.root.open = false;
  group = null;
  thought = null;
}
function step(tag, cls) {
  const n = el(tag, activity().rail);
  n.className = "step " + cls;
  return n;
}
function reasoning(value, replace = false) {
  if (!thought) thought = step("div", "reasoning");
  if (replace) thought.textContent = value;
  else thought.append(value);
}
function detailsOf(text) {
  const space = text.indexOf(" "),
    name = text.slice(0, space).replace(/^mcp\.[^.]+\./, "");
  let args;
  try {
    args = JSON.parse(text.slice(space + 1));
  } catch {}
  const label =
    {
      run_cmd: "Terminal",
      run_code: "Run code",
      web_url_read: "Read page",
      searxng_web_search: "Search",
      browser_navigate: "Open page",
      browser_click: "Click",
      browser_read_text: "Read browser",
      browser_take_screenshot: "Screenshot",
    }[name] || name.replaceAll("_", " ");
  const hint =
    args?.command ||
    args?.query ||
    args?.url ||
    args?.selector ||
    args?.path ||
    args?.code ||
    "";
  return {
    name: label[0].toUpperCase() + label.slice(1),
    hint: String(hint),
    raw: text.slice(space + 1),
  };
}
function toolStep(key, text, time, live) {
  const { name, hint, raw } = detailsOf(text);
  let t = pending.get(key);
  if (!t) {
    const g = activity();
    g.steps++;
    const card = step("details", "action loading");
    const line = el("summary", card);
    const title = el("b", line, name),
      elapsed = el("small", line),
      info = el("span", line);
    info.className = "hint";
    el("small", card, "Input");
    t = { card, g, title, elapsed, info, name, time, input: el("pre", card) };
    updateTrace(g);
  }
  t.info.textContent = hint;
  t.input.textContent = raw;
  t.time = time;
  if (live) {
    pending.set(key, t);
    t.elapsed.textContent = "Preparing";
  } else {
    pending.delete(key);
    tools.set(key, t);
    t.elapsed.textContent = "Running";
  }
}
function completeTool(t, text, time, bad) {
  t.finished = true;
  t.elapsed.textContent = Math.max(0, (time - t.time) / 1000).toFixed(1) + " s";
  t.card.className = "step action " + (bad ? "failure" : "success");
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {}
  const value =
    obj?.content?.[0]?.text ||
    obj?.display ||
    obj?.stdout ||
    obj?.error ||
    obj?.message ||
    text;
  const result = typeof value === "string" ? value : text;
  if (bad) {
    t.g.errors++;
    t.info.textContent = result.slice(0, 180);
  }
  el("small", t.card, bad ? "Error" : "Output");
  el("pre", t.card, result);
  if (result !== text) {
    const raw = el("details", t.card);
    el("summary", raw, "Raw result");
    el("pre", raw, text);
  }
  updateTrace(t.g);
}
function clearPending() {
  for (const t of pending.values()) {
    t.card.remove();
    t.g.steps--;
    updateTrace(t.g);
  }
  pending.clear();
}
function render(row) {
  const { kind, text, key, time } = row,
    feed = $("feed");
  $("empty").hidden = true;
  if (kind === "file") {
    const { name, bytes, caption } = JSON.parse(text);
    const card = el("a", feed);
    card.className = "attachment";
    card.href = "/download?" + new URLSearchParams({ id, file: key });
    card.download = name;
    el("b", card, name);
    el("small", card, "Download · " + bytes.toLocaleString() + " bytes");
    if (caption) el("span", card, caption);
    return;
  }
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
    reasoning(text, true);
    thought = null;
    return;
  }
  if (kind === "user") {
    const bubble = optimistic.get(row.clientId);
    if (bubble) {
      bubble.classList.remove("sending");
      optimistic.delete(row.clientId);
      return;
    }
    finish(time);
    start = time;
    el("div", feed, text).className = "user";
    return;
  }
  if (kind === "answer" || kind === "message") {
    finish(time);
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
    finish(time);
    el("p", feed, text).className = "error";
    return;
  }
  if (kind === "tool") toolStep(key, text, time, false);
  else if (tools.has(key))
    completeTool(tools.get(key), text, time, kind === "failure");
  else if (kind === "image") {
    const a = step("a", "capture");
    a.href = text;
    a.target = "_blank";
    a.rel = "noopener";
    const img = el("img", a);
    img.loading = "lazy";
    img.alt = "Browser screenshot";
    img.src = text;
  } else if (kind === "note") step("div", "note").textContent = text;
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
  toolStep(key, text, Date.now(), true);
}
function tick() {
  if (!busy) return;
  const runningTools = [...tools.values()].filter((t) => !t.finished);
  const elapsed = (t) =>
    Math.max(0, Math.floor((Date.now() - t) / 1000)) + " s";
  for (const t of runningTools) t.elapsed.textContent = elapsed(t.time);
  if (group) updateTrace(group);
  const action = pending.size
    ? "Preparing tool"
    : runningTools.length
      ? "Running " + runningTools.map((t) => t.name).join(", ")
      : thought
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
      if (data.thought) reasoning(data.thought, true);
      clearPending();
      for (const [key, text] of data.pending) prepare(key, text);
      running(data.active);
    }
    if (data.row) {
      render(data.row);
      count++;
    }
    if (data.kind === "draft") {
      $("draft").textContent = "";
      clearPending();
    }
    if (data.kind === "textDelta") $("draft").append(data.text);
    if (data.kind === "thoughtDelta") reasoning(data.text);
    if (data.kind === "preparing") prepare(data.key, data.text + " ");
    if (data.kind === "argument") {
      const t = pending.get(data.key);
      if (t) {
        t.input.append(data.text);
        t.info.textContent = t.input.textContent.slice(0, 180);
      }
    }
    if (data.done || data.active === false) {
      stream.close();
      running(false);
      $("status").textContent = $("draft").textContent = "";
      clearPending();
      finish(Date.now());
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
  clearPending();
  thought = null;
  optimistic.clear();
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
    $("issue").textContent = "Check your password.";
  }
};
$("change").onclick = () => {
  $("drawer").close();
  $("passwordForm").reset();
  $("passwordError").textContent = "";
  $("role").textContent = account === "owner" ? "Owner" : "Guest";
  $("passwordDialog").showModal();
};
$("cancelPassword").onclick = () => $("passwordDialog").close();
$("passwordDialog").onclose = () => $("passwordForm").reset();
$("passwordForm").onsubmit = async (e) => {
  e.preventDefault();
  const current = $("current").value,
    next = $("next").value;
  if (next !== $("confirm").value) {
    $("passwordError").textContent = "Passwords do not match.";
    return;
  }
  $("save").disabled = true;
  try {
    await api("/password", { current, next });
    $("passwordDialog").close();
    $("status").textContent = "Password updated. Other sessions signed out.";
  } catch (err) {
    $("passwordError").textContent = err.message;
  } finally {
    $("save").disabled = false;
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
  const steering = busy;
  const oldId = id;
  const clientId = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
  $("send").disabled = true;
  $("empty").hidden = true;
  finish(Date.now());
  start = Date.now();
  const bubble = el("div", $("feed"), text);
  bubble.className = "user sending";
  optimistic.set(clientId, bubble);
  msg.value = "";
  msg.oninput();
  main.scrollTop = main.scrollHeight;
  try {
    await api((steering ? "/steer" : "/send") + "?id=" + target, {
      text,
      clientId,
      effort: $("effort").value,
    });
    if (id !== oldId || !bubble.isConnected) return;
    id = target;
    localStorage.setItem("chat-" + account, id);
    running(true);
    poll();
  } catch (e) {
    if (optimistic.delete(clientId) && bubble.isConnected) {
      bubble.className = "user unsent";
      el("small", bubble, "Delivery unconfirmed. " + e.message);
      if (!msg.value) {
        msg.value = text;
        msg.oninput();
      }
    }
  } finally {
    $("send").disabled = false;
  }
};
init().catch((e) => ($("status").textContent = e.message));
