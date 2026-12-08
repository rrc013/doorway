// Doorway — main app (tablet and computer share this code).
import { CONFIG } from "./config.js";
import { attachLoom } from "./loom.js";

const params = new URLSearchParams(location.search);
const DEMO = !CONFIG.supabaseUrl || params.has("demo");
const api = DEMO
  ? (await import("./demo.js")).createDemoBackend()
  : (await import("./backend.js")).createSupabaseBackend(CONFIG);

const KNOCK_TIMEOUT_MS = 30_000;
const MAX_RECORD_S = 180;
const STATUS = {
  available: { label: "Available", cls: "s-available" },
  focus: { label: "Focus", cls: "s-focus" },
  in_meeting: { label: "In a meeting", cls: "s-meeting" },
  away: { label: "Away", cls: "s-away" },
};

// ---------- small helpers ----------
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtTime = (v) => new Date(v).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
const fmtWhen = (v) => {
  const d = new Date(v), t = Date.now() - d.getTime();
  if (t < 60_000) return "just now";
  if (t < 3600_000) return `${Math.floor(t / 60_000)} min ago`;
  if (d.toDateString() === new Date().toDateString()) return fmtTime(v);
  return d.toLocaleDateString([], { month: "short", day: "numeric" }) + ", " + fmtTime(v);
};
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;
const firstName = (p) => (p?.name || "").split(" ")[0];
const initials = (p) => (p?.name || "?").split(" ").map((w) => w[0]).slice(0, 2).join("").toUpperCase();
const avatar = (p, size = "") =>
  p?.photo_url
    ? `<img class="avatar ${size}" src="${esc(p.photo_url)}" alt="" referrerpolicy="no-referrer">`
    : `<div class="avatar ${size}" aria-hidden="true">${esc(initials(p))}</div>`;
const ls = {
  get: (k, d) => { try { return JSON.parse(localStorage.getItem("doorway." + k)) ?? d; } catch { return d; } },
  set: (k, v) => { try { localStorage.setItem("doorway." + k, JSON.stringify(v)); } catch { /* storage off */ } },
};

// ---------- device ----------
let device = params.get("device") || ls.get("device", null);
if (device) ls.set("device", device);

// ---------- local UI state ----------
const ui = {
  started: {},                               // knockId -> local send time
  opened: new Set(),                         // knocks whose Meet room this device opened
  later: new Set(),                          // incoming knocks dismissed with "Later"
  chimed: new Set(),                         // incoming knocks we already sounded
  outcomeShown: new Set(),                   // declined/missed knocks we already prompted about
  after: null,                               // {toId, knockId, reason} "leave a message?" prompt
  seenMissed: new Set(ls.get("seenMissed", [])),
  seenMessages: new Set(),
  modalOpen: false,
  overlaySig: "",
  bannerSig: "",
};

// ---------- sound ----------
let actx;
function audio() {
  actx ||= new (window.AudioContext || window.webkitAudioContext)();
  if (actx.state === "suspended") actx.resume();
  return actx;
}
function tone(freqs, vol, dur) {
  try {
    const c = audio();
    let t = c.currentTime;
    for (const f of freqs) {
      const o = c.createOscillator(), g = c.createGain();
      o.type = "sine"; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(vol, t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(c.destination);
      o.start(t); o.stop(t + dur + 0.05);
      t += dur * 0.75;
    }
  } catch { /* audio unavailable */ }
}
const sound = {
  knock: () => tone([659, 880, 1047], 0.3, 0.32),
  soft: () => tone([523, 659], 0.06, 0.6),
  message: () => tone([784, 1047], 0.1, 0.25),
};

// ---------- wake lock (tablet stays on) ----------
let wakeLock = null;
async function keepAwake() {
  if (device !== "tablet" || !("wakeLock" in navigator)) return;
  try { wakeLock = await navigator.wakeLock.request("screen"); } catch { /* not allowed yet */ }
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) keepAwake(); });

// ---------- data shortcuts ----------
const S = () => api.state;
const meId = () => S().me?.id;
const personById = (id) => S().people.find((p) => p.id === id);
const statusOf = (id) => S().statuses[id] || { status: "away", source: "schedule" };
const myStatus = () => statusOf(meId()).status;
const ageMs = (k) => Date.now() - (ui.started[k.id] ?? Date.parse(k.created_at));
const myDeviceInCall = (k) => (k.from_id === meId() ? k.from_device : k.accepted_device);

function statusDetail(s) {
  if (!s) return "";
  if (s.status === "in_meeting" && s.source === "call") return "On a call";
  if (s.status === "in_meeting" && s.calendar_until) return `Until ${fmtTime(s.calendar_until)}`;
  if (s.status === "focus" && s.focus_until) return `Until ${fmtTime(s.focus_until)}`;
  if (s.status === "away" && s.source === "schedule") return "Outside working hours";
  return "";
}
function inboxItems() {
  const id = meId();
  const msgs = S().messages.filter((m) => m.to_id === id).map((m) => ({ type: "message", at: m.created_at, m }));
  const missed = S().knocks
    .filter((k) => k.to_id === id && k.state === "missed" && Date.now() - Date.parse(k.created_at) < 24 * 3600e3)
    .map((k) => ({ type: "missed", at: k.created_at, k }));
  return [...msgs, ...missed].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
const unreadCount = () => inboxItems().filter((i) => (i.type === "message" ? !i.m.played_at : !ui.seenMissed.has(i.k.id))).length;

// =====================================================================
// Rendering
// =====================================================================
function render() {
  if (!S().me) return;
  renderBoard();
  renderOverlay();
  renderBanner();
  detectEvents();
}

function renderBoard() {
  const s = S(), me = s.me, mine = statusOf(me.id);
  const others = s.people.filter((p) => p.active && p.id !== me.id);
  const unreadFrom = (pid) => s.messages.filter((m) => m.to_id === me.id && m.from_id === pid && !m.played_at).length;
  const unread = unreadCount();

  const tiles = others.map((p) => {
    const st = statusOf(p.id), info = STATUS[st.status] || STATUS.away;
    const online = s.online.has(p.id);
    const n = unreadFrom(p.id);
    const canKnock = st.status !== "away";
    return `
      <article class="tile ${info.cls}" data-person="${esc(p.id)}">
        <div class="tile-top">
          <div class="avatar-wrap">${avatar(p, "lg")}<span class="dot ${info.cls}"></span></div>
          ${n ? `<button class="badge" data-action="inbox" aria-label="${n} unread from ${esc(p.name)}">${n}</button>` : ""}
        </div>
        <h2 class="tile-name">${esc(p.name)}</h2>
        <p class="tile-status"><span class="pill ${info.cls}">${info.label}</span>
          <span class="muted">${esc(statusDetail(st))}${!online && st.status !== "away" ? " · device offline" : ""}</span></p>
        <div class="tile-actions">
          ${canKnock
            ? `<button class="btn primary" data-action="knock" data-id="${esc(p.id)}">Knock</button>`
            : `<button class="btn primary" disabled title="${esc(firstName(p))} is away">Knock</button>`}
          <button class="btn" data-action="message" data-id="${esc(p.id)}">Message</button>
        </div>
      </article>`;
  }).join("");

  const myInfo = STATUS[mine.status] || STATUS.away;
  $("#app").innerHTML = `
    <header class="top">
      <div class="brand">
        <svg class="logo" viewBox="0 0 32 32" aria-hidden="true"><rect x="7" y="4" width="18" height="25" rx="3" fill="none" stroke="currentColor" stroke-width="2.2"/><circle cx="20.5" cy="17" r="1.8" fill="currentColor"/></svg>
        <div><div class="brand-name">Doorway</div><div class="brand-sub">${esc(CONFIG.firmName)}${DEMO ? ' · <b class="demo-tag">Demo</b>' : ""}</div></div>
      </div>
      <div class="clock" id="clock">${fmtTime(Date.now())}</div>
      <div class="top-actions">
        <button class="mystatus ${myInfo.cls}" data-action="status" aria-label="Change your status">
          ${avatar(me, "sm")}<span><b>${myInfo.label}</b><small>${esc(statusDetail(mine) || "Tap to change")}</small></span>
        </button>
        <button class="icon-btn" data-action="inbox" aria-label="Messages">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 5h16v11H8l-4 4z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/></svg>
          ${unread ? `<span class="count">${unread}</span>` : ""}
        </button>
        <button class="icon-btn" data-action="settings" aria-label="Settings">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M12 2.8v2.6M12 18.6v2.6M2.8 12h2.6M18.6 12h2.6M5.5 5.5l1.8 1.8M16.7 16.7l1.8 1.8M5.5 18.5l1.8-1.8M16.7 7.3l1.8-1.8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
    </header>
    <main class="grid ${device}">
      ${tiles || `<p class="empty">No one else is set up yet. Add people in Settings.</p>`}
    </main>`;
}

// Full-screen layer: incoming knock, outgoing knock, call ready, on a call, leave-a-message prompt
function renderOverlay() {
  const s = S(), me = meId();
  let html = "", sig = "";

  const incoming = s.knocks.find((k) => k.to_id === me && k.state === "ringing" && ageMs(k) < 120_000 && !ui.later.has(k.id));
  const outgoing = s.knocks.find((k) => k.from_id === me && k.state === "ringing" && ui.started[k.id]);
  const ready = s.knocks.find((k) => k.from_id === me && k.state === "accepted" && !k.ended_at && k.from_device === device && !ui.opened.has(k.id));
  const call = s.knocks.find((k) => k.state === "accepted" && !k.ended_at && (k.from_id === me || k.to_id === me) && myDeviceInCall(k) === device);

  if (incoming && myStatus() === "available") {
    const p = personById(incoming.from_id);
    sig = "in:" + incoming.id;
    html = `
      <div class="screen incoming">
        <div class="pulse">${avatar(p, "xl")}</div>
        <h1>${esc(p?.name)} is knocking</h1>
        <p class="muted">Accept to open a video call with just the two of you.</p>
        <div class="big-actions">
          <button class="btn big accept" data-action="accept" data-id="${incoming.id}">Accept</button>
          <button class="btn big" data-action="decline" data-id="${incoming.id}">Not now</button>
        </div>
        <button class="link" data-action="decline-message" data-id="${incoming.id}">Not now, and send ${esc(firstName(p))} a message</button>
      </div>`;
  } else if (outgoing) {
    const p = personById(outgoing.to_id);
    const left = Math.max(0, Math.ceil((KNOCK_TIMEOUT_MS - ageMs(outgoing)) / 1000));
    const busy = outgoing.delivered_as === "banner";
    sig = "out:" + outgoing.id + ":" + left;
    html = `
      <div class="screen outgoing">
        <div class="pulse">${avatar(p, "xl")}</div>
        <h1>Knocking on ${esc(firstName(p))}'s door…</h1>
        <p class="muted">${busy
          ? `${esc(firstName(p))} is ${{ focus: "in Focus", in_meeting: "in a meeting" }[statusOf(p.id).status] || "busy"}. They see a quiet notice and can choose to join.`
          : `Waiting for ${esc(firstName(p))} to answer.`} <span class="countdown">${left}s</span></p>
        <div class="big-actions">
          <button class="btn big" data-action="cancel" data-id="${outgoing.id}">Cancel</button>
          <button class="btn big" data-action="cancel-message" data-id="${outgoing.id}">Leave a message instead</button>
        </div>
      </div>`;
  } else if (ready) {
    const p = personById(ready.to_id);
    sig = "ready:" + ready.id;
    html = `
      <div class="screen ready">
        ${avatar(p, "xl")}
        <h1>${esc(firstName(p))} is ready</h1>
        <p class="muted">Tap to open the call.</p>
        <div class="big-actions">
          <button class="btn big accept" data-action="join" data-id="${ready.id}">Join call</button>
          <button class="btn big" data-action="end" data-id="${ready.id}">Cancel</button>
        </div>
      </div>`;
  } else if (call) {
    const other = personById(call.from_id === me ? call.to_id : call.from_id);
    sig = "call:" + call.id;
    html = `
      <div class="screen oncall">
        ${avatar(other, "xl")}
        <h1>On a call with ${esc(firstName(other))}</h1>
        <p class="muted">The call is in Google Meet. When you hang up there, tap End call here.</p>
        <div class="big-actions">
          <button class="btn big danger" data-action="end" data-id="${call.id}">End call</button>
          <button class="btn big" data-action="join" data-id="${call.id}">Reopen call</button>
        </div>
        ${device === "tablet" ? `<p class="hint">To share your screen, open Doorway on your computer and choose Join on computer.</p>` : ""}
      </div>`;
  } else if (ui.after) {
    const p = personById(ui.after.toId);
    const why = {
      declined: `${esc(firstName(p))} can't talk right now.`,
      missed: `${esc(firstName(p))} didn't answer.`,
      away: `${esc(firstName(p))} is away.`,
    }[ui.after.reason] || "";
    sig = "after:" + ui.after.knockId;
    html = `
      <div class="screen after">
        ${avatar(p, "xl")}
        <h1>${why}</h1>
        <p class="muted">Leave a message and they'll see it right away.</p>
        <div class="big-actions">
          <button class="btn big primary" data-action="after-message">Leave a message</button>
          <button class="btn big" data-action="after-dismiss">Not now</button>
        </div>
      </div>`;
  }

  if (sig !== ui.overlaySig) {
    ui.overlaySig = sig;
    $("#overlay").innerHTML = html;
    $("#overlay").classList.toggle("show", !!html);
  }
}

// Top strip: busy notice for incoming knocks, and companion mode on the computer
function renderBanner() {
  const s = S(), me = meId();
  let html = "", sig = "";
  const incoming = s.knocks.find((k) => k.to_id === me && k.state === "ringing" && ageMs(k) < 120_000 && !ui.later.has(k.id));
  const otherDeviceCall = s.knocks.find((k) => k.state === "accepted" && !k.ended_at && (k.from_id === me || k.to_id === me)
    && myDeviceInCall(k) && myDeviceInCall(k) !== device);

  if (incoming && myStatus() !== "available") {
    const p = personById(incoming.from_id);
    const note = s.messages.find((m) => m.knock_id === incoming.id);
    sig = "busy:" + incoming.id + ":" + (note ? note.id : "");
    html = `
      <div class="banner busy">
        ${avatar(p, "sm")}
        <div class="banner-text"><b>${esc(p?.name)} is trying to reach you</b><small>You're ${{ focus: "in Focus", in_meeting: "in a meeting", away: "away" }[myStatus()] || "busy"}. Join only if you want to.</small></div>
        <div class="banner-actions">
          <button class="btn accept" data-action="accept" data-id="${incoming.id}">Join now</button>
          ${note ? `<button class="btn" data-action="open-msg" data-id="${note.id}">Listen to message</button>` : ""}
          <button class="btn" data-action="later" data-id="${incoming.id}">Later</button>
        </div>
      </div>`;
  } else if (otherDeviceCall && device === "computer") {
    const other = personById(otherDeviceCall.from_id === me ? otherDeviceCall.to_id : otherDeviceCall.from_id);
    sig = "companion:" + otherDeviceCall.id;
    html = `
      <div class="banner companion">
        <div class="banner-text"><b>You're on a call with ${esc(firstName(other))} on your tablet</b>
          <small>Join from this computer to share your screen. On Meet's join screen, turn off the microphone and camera to avoid echo.</small></div>
        <div class="banner-actions">
          <button class="btn primary" data-action="companion" data-id="${otherDeviceCall.id}">Join on computer</button>
          <button class="btn" data-action="end" data-id="${otherDeviceCall.id}">End call</button>
        </div>
      </div>`;
  }
  if (sig !== ui.bannerSig) {
    ui.bannerSig = sig;
    $("#banner").innerHTML = html;
    $("#banner").classList.toggle("show", !!html);
    document.body.classList.toggle("has-banner", !!html);
  }
}

// Sounds, timeouts and "leave a message?" prompts driven by data changes
function detectEvents() {
  const s = S(), me = meId();
  for (const k of s.knocks) {
    // incoming knock: sound once (full chime when available, soft tone in Focus, silent in a meeting)
    if (k.to_id === me && k.state === "ringing" && ageMs(k) < 120_000 && !ui.chimed.has(k.id)) {
      ui.chimed.add(k.id);
      const st = myStatus();
      if (st === "available") ringLoop(k.id);
      else if (st === "focus" && s.me.focus_tone) sound.soft();
    }
    // my knock went unanswered or was declined
    if (k.from_id === me && ui.started[k.id] && ["declined", "missed"].includes(k.state) && !ui.outcomeShown.has(k.id)) {
      ui.outcomeShown.add(k.id);
      ui.after = { toId: k.to_id, knockId: k.id, reason: k.delivered_as === "message" ? "away" : k.state };
      renderOverlay();
    }
  }
  // new message arrived
  for (const m of s.messages) {
    if (m.to_id !== me || ui.seenMessages.has(m.id)) continue;
    const fresh = ui.seenMessages.size > 0 || ui.primed;
    ui.seenMessages.add(m.id);
    if (fresh && !m.played_at && Date.now() - Date.parse(m.created_at) < 120_000) {
      if (myStatus() !== "in_meeting") sound.message();
      toast(`New message from ${personById(m.from_id)?.name ?? "a colleague"}`);
    }
  }
  ui.primed = true;
}

function ringLoop(knockId) {
  let n = 0;
  const ring = () => {
    const k = S().knocks.find((x) => x.id === knockId);
    if (!k || k.state !== "ringing" || n++ >= 10 || myStatus() !== "available") return;
    sound.knock();
    setTimeout(ring, 3000);
  };
  ring();
}

// Once a second: clock, countdowns, knock timeout
setInterval(() => {
  if (!S().me) return;
  const c = $("#clock");
  if (c) c.textContent = fmtTime(Date.now());
  for (const k of S().knocks) {
    if (k.from_id === meId() && k.state === "ringing" && ui.started[k.id] && ageMs(k) > KNOCK_TIMEOUT_MS && !k._timingOut) {
      k._timingOut = true;
      api.respond(k.id, "missed").catch(() => { k._timingOut = false; });
    }
  }
  renderOverlay();
  renderBanner();
}, 1000);

// =====================================================================
// Actions
// =====================================================================
function openMeet(url) {
  if (!url) { toast("No Google Meet room is set up yet. Ask Robert to create one in Settings."); return null; }
  if (DEMO) { toast("Demo: Google Meet would open now."); return null; }
  return window.open(url, "_blank", "noopener");
}

const actions = {
  async knock({ id }) {
    try {
      const k = await api.knock(id, device);
      ui.started[k.id] = Date.now();
      if (k.delivered_as === "message") {
        ui.outcomeShown.add(k.id);
        ui.after = { toId: id, knockId: k.id, reason: "away" };
      }
      render();
    } catch (e) { toast("Couldn't knock: " + e.message); }
  },
  message({ id }) { openRecorder(id); },
  async accept({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    if (!k) return;
    openMeet(k.meet_url);           // open first, inside the tap, so the browser allows it
    ui.opened.add(id);
    try { await api.respond(id, "accept", device); } catch (e) { toast("Couldn't accept: " + e.message); }
  },
  async decline({ id }) { try { await api.respond(id, "decline", device); } catch (e) { toast(e.message); } },
  async "decline-message"({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    await actions.decline({ id });
    if (k) openRecorder(k.from_id);
  },
  later({ id }) { ui.later.add(id); render(); },
  async cancel({ id }) { try { await api.respond(id, "cancel"); } catch (e) { toast(e.message); } },
  async "cancel-message"({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    await actions.cancel({ id });
    if (k) openRecorder(k.to_id, k.id);
  },
  join({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    if (!k) return;
    ui.opened.add(id);
    openMeet(k.meet_url);
    render();
  },
  companion({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    if (k) openMeet(k.meet_url);
  },
  async end({ id }) {
    const k = S().knocks.find((x) => x.id === id);
    try {
      if (k?.state === "ringing") await api.respond(id, "cancel");
      else await api.respond(id, "end");
    } catch (e) { toast(e.message); }
  },
  "after-message"() { const a = ui.after; ui.after = null; render(); if (a) openRecorder(a.toId, a.knockId); },
  "after-dismiss"() { ui.after = null; render(); },
  status() { openStatusPicker(); },
  inbox() { openInbox(); },
  settings() { openSettings(); },
  "open-msg"({ id }) { const m = S().messages.find((x) => x.id === id); if (m) openMessage(m); },
  "close-modal"() { closeModal(); },
};

document.addEventListener("click", (e) => {
  const el = e.target.closest("[data-action]");
  if (!el || el.disabled) return;
  const fn = actions[el.dataset.action];
  if (fn) { e.preventDefault(); fn(el.dataset, el, e); }
});

// =====================================================================
// Modals
// =====================================================================
let modalCleanup = null;
function showModal(html, { wide = false, onClose = null } = {}) {
  closeModal();
  ui.modalOpen = true;
  modalCleanup = onClose;
  $("#modal").innerHTML = `
    <div class="modal-backdrop" data-action="close-modal"></div>
    <div class="modal ${wide ? "wide" : ""}" role="dialog" aria-modal="true">
      <button class="modal-close" data-action="close-modal" aria-label="Close">×</button>
      ${html}
    </div>`;
  $("#modal").classList.add("show");
  return $("#modal .modal");
}
function closeModal() {
  if (modalCleanup) { try { modalCleanup(); } catch { /* ignore */ } modalCleanup = null; }
  $("#modal").classList.remove("show");
  $("#modal").innerHTML = "";
  ui.modalOpen = false;
}

// ---------- status picker ----------
function openStatusPicker() {
  const s = statusOf(meId());
  const auto = s.source === "calendar" || s.source === "call" || s.source === "schedule";
  const m = showModal(`
    <h2>Your status</h2>
    ${auto ? `<p class="note">Right now you show as <b>${esc(STATUS[s.status].label)}</b>${
      s.source === "calendar" ? ` from your calendar, until ${fmtTime(s.calendar_until)}`
      : s.source === "call" ? " because you're on a call" : " because it's outside your working hours"}.
      ${s.source === "schedule" ? "Choosing Available or Focus marks you as working for the next 3 hours." : "It switches back automatically."}</p>` : ""}
    <div class="choices">
      <button class="choice s-available" data-set="available"><span class="dot s-available"></span><b>Available</b><small>Knocks ring with a chime</small></button>
      <div class="choice s-focus static"><span class="dot s-focus"></span><b>Focus</b><small>Knocks show a quiet notice${S().me.focus_tone ? " with a soft tone" : ""}</small>
        <div class="chips">
          <button class="chip" data-set="focus" data-mins="30">30 min</button>
          <button class="chip" data-set="focus" data-mins="60">1 hour</button>
          <button class="chip" data-set="focus" data-mins="120">2 hours</button>
          <button class="chip" data-set="focus">Until I change it</button>
        </div></div>
      <button class="choice s-away" data-set="away"><span class="dot s-away"></span><b>Away</b><small>People can leave you messages only</small></button>
    </div>
    <p class="muted small">"In a meeting" is set automatically from your Google Calendar and from Doorway calls.</p>`);
  m.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-set]");
    if (!b) return;
    try {
      await api.setStatus(b.dataset.set, b.dataset.mins ? Number(b.dataset.mins) : null);
      closeModal();
    } catch (err) { toast("Couldn't change status: " + err.message); }
  });
}

// ---------- recorder ----------
function pickMime(kind) {
  const list = kind === "video"
    ? ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"]
    : ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg"];
  return list.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || "";
}

function openRecorder(toId, knockId = null) {
  const p = personById(toId);
  const loomOk = device === "computer" && (CONFIG.loomPublicAppId || DEMO);
  const kinds = [["voice", "Voice"], ["video", "Video"], ["text", "Note"], ...(loomOk ? [["loom", "Loom"]] : [])];
  let kind = loomOk ? "loom" : "voice";
  let stream = null, rec = null, chunks = [], blob = null, mime = "", startedAt = 0, tick = null, phase = "idle", previewUrl = null, lastDur = 0;

  const stopStream = () => { stream?.getTracks().forEach((t) => t.stop()); stream = null; };
  const cleanup = () => {
    clearInterval(tick);
    try { if (rec && rec.state !== "inactive") rec.stop(); } catch { /* ignore */ }
    stopStream();
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  };

  const m = showModal(`
    <h2>Message for ${esc(p?.name)}</h2>
    <div class="tabs" role="tablist">${kinds.map(([k, l]) => `<button class="tab" data-kind="${k}" role="tab">${l}</button>`).join("")}</div>
    <div id="rec-body"></div>`, { onClose: cleanup });

  async function getStream() {
    stopStream();
    stream = await navigator.mediaDevices.getUserMedia(kind === "video"
      ? { audio: { echoCancellation: true, noiseSuppression: true }, video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" } }
      : { audio: { echoCancellation: true, noiseSuppression: true } });
    return stream;
  }

  async function send(payload) {
    phase = "sending"; draw();
    try {
      await api.sendMessage({ toId, knockId, ...payload });
      cleanup(); closeModal();
      toast(`Message sent to ${firstName(p)}`);
    } catch (e) {
      phase = blob ? "review" : "idle"; draw();
      toast("Couldn't send: " + e.message);
    }
  }

  function draw() {
    m.querySelectorAll(".tab").forEach((t) => t.classList.toggle("on", t.dataset.kind === kind));
    const body = $("#rec-body", m);
    const elapsed = phase === "recording" ? (Date.now() - startedAt) / 1000 : 0;

    if (kind === "text") {
      body.innerHTML = `
        <textarea id="note" rows="5" maxlength="2000" placeholder="Type a short note for ${esc(firstName(p))}…"></textarea>
        <div class="row-end"><button class="btn primary" id="send-note" ${phase === "sending" ? "disabled" : ""}>${phase === "sending" ? "Sending…" : "Send note"}</button></div>`;
      $("#note", body).focus();
      $("#send-note", body).onclick = () => {
        const text = $("#note", body).value.trim();
        if (text) send({ kind: "text", body: text });
      };
      return;
    }

    if (kind === "loom") {
      body.innerHTML = `
        <p>Record your screen, camera or both with Loom. When you finish, choose <b>Send message</b> in Loom and it goes straight to ${esc(firstName(p))}.</p>
        <p class="muted small">Videos save to the firm's Loom workspace, so you can reuse walkthroughs later.</p>
        <div class="rec-stage"><button class="btn big primary" id="loom-btn">Record with Loom</button></div>`;
      const btn = $("#loom-btn", body);
      if (DEMO) {
        btn.onclick = () => send({ kind: "loom", loomUrl: "https://www.loom.com/share/demo", loomEmbedUrl: null, body: "Walkthrough (demo)" });
      } else {
        attachLoom(btn, CONFIG.loomPublicAppId, (video) =>
          send({ kind: "loom", loomUrl: video.sharedUrl, loomEmbedUrl: video.embedUrl, body: video.title || null, duration: video.duration ? Math.round(video.duration) : null })
        ).catch((e) => { body.insertAdjacentHTML("beforeend", `<p class="error">${esc(e.message)}</p>`); btn.disabled = true; });
      }
      return;
    }

    // voice or video
    const isVideo = kind === "video";
    if (phase === "review") {
      body.innerHTML = `
        <div class="rec-stage">${isVideo ? `<video class="preview" src="${previewUrl}" controls playsinline></video>` : `<audio src="${previewUrl}" controls></audio>`}</div>
        <div class="row-end">
          <button class="btn" id="redo">Record again</button>
          <button class="btn primary" id="send-rec">Send</button>
        </div>`;
      $("#redo", body).onclick = () => { blob = null; phase = "idle"; draw(); };
      $("#send-rec", body).onclick = () => send({ kind, blob, mime, duration: Math.round(lastDur) });
      return;
    }
    if (phase === "sending") { body.innerHTML = `<div class="rec-stage"><p>Sending…</p></div>`; return; }

    body.innerHTML = `
      <div class="rec-stage">
        ${isVideo ? `<video class="preview live" id="live" autoplay muted playsinline></video>` : `<div class="mic ${phase === "recording" ? "on" : ""}"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></div>`}
        <div class="timer">${phase === "recording" ? `● ${fmtDur(elapsed)} <span class="muted">/ ${fmtDur(MAX_RECORD_S)}</span>` : `Up to ${MAX_RECORD_S / 60} minutes`}</div>
        ${phase === "recording"
          ? `<button class="btn big danger" id="stop">Stop</button>`
          : `<button class="btn big primary" id="start">Start recording</button>`}
      </div>`;
    if (isVideo && stream) { const v = $("#live", body); v.srcObject = stream; }
    if (isVideo && !stream && phase === "idle") getStream().then(() => draw()).catch((e) => toast("Camera unavailable: " + e.message));

    const startBtn = $("#start", body), stopBtn = $("#stop", body);
    if (startBtn) startBtn.onclick = async () => {
      try {
        if (!stream) await getStream();
        mime = pickMime(kind);
        rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
        chunks = [];
        rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
        rec.onstop = () => {
          lastDur = (Date.now() - startedAt) / 1000;
          blob = new Blob(chunks, { type: mime || chunks[0]?.type || (isVideo ? "video/webm" : "audio/webm") });
          if (previewUrl) URL.revokeObjectURL(previewUrl);
          previewUrl = URL.createObjectURL(blob);
          clearInterval(tick);
          if (!isVideo) stopStream();
          phase = "review"; draw();
        };
        rec.start(1000);
        startedAt = Date.now();
        phase = "recording"; draw();
        tick = setInterval(() => {
          if ((Date.now() - startedAt) / 1000 >= MAX_RECORD_S) rec.stop();
          else { const t = $(".timer", body); if (t) t.innerHTML = `● ${fmtDur((Date.now() - startedAt) / 1000)} <span class="muted">/ ${fmtDur(MAX_RECORD_S)}</span>`; }
        }, 500);
      } catch (e) { toast("Microphone or camera unavailable: " + e.message); }
    };
    if (stopBtn) stopBtn.onclick = () => rec && rec.state !== "inactive" && rec.stop();
  }

  m.querySelector(".tabs").addEventListener("click", (e) => {
    const t = e.target.closest(".tab");
    if (!t || phase === "recording" || phase === "sending") return;
    kind = t.dataset.kind; blob = null; phase = "idle"; stopStream(); draw();
  });
  draw();
}

// ---------- inbox ----------
function openInbox() {
  const items = inboxItems();
  // opening the inbox counts missed knocks as seen
  items.filter((i) => i.type === "missed").forEach((i) => ui.seenMissed.add(i.k.id));
  ls.set("seenMissed", [...ui.seenMissed].slice(-200));
  const kindLabel = { voice: "Voice message", video: "Video message", loom: "Loom walkthrough", text: "Note" };
  const rows = items.map((i) => {
    if (i.type === "missed") {
      const p = personById(i.k.from_id);
      return `<li class="inbox-row missed">${avatar(p, "sm")}<div class="inbox-text"><b>${esc(p?.name)}</b><small>Knocked while you were busy · ${fmtWhen(i.at)}</small></div>
        <button class="btn small" data-act="callback" data-id="${esc(p?.id)}">Knock back</button></li>`;
    }
    const m = i.m, p = personById(m.from_id);
    return `<li class="inbox-row ${m.played_at ? "" : "unread"}" data-msg="${m.id}">${avatar(p, "sm")}
      <div class="inbox-text"><b>${esc(p?.name)}</b><small>${kindLabel[m.kind]}${m.duration_seconds ? " · " + fmtDur(m.duration_seconds) : ""} · ${fmtWhen(m.created_at)}</small>
      ${m.kind === "text" ? `<span class="snippet">${esc(m.body).slice(0, 90)}</span>` : ""}</div>
      <button class="btn small" data-act="open" data-id="${m.id}">${m.kind === "text" ? "Read" : "Play"}</button></li>`;
  }).join("");
  const el = showModal(`
    <h2>Messages</h2>
    ${items.length ? `<ul class="inbox">${rows}</ul>` : `<p class="empty">No messages. Messages are kept for 30 days.</p>`}`, { wide: true });
  el.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]") || e.target.closest("[data-msg]");
    if (!b) return;
    if (b.dataset.act === "callback") { closeModal(); actions.knock({ id: b.dataset.id }); return; }
    const m = S().messages.find((x) => x.id === (b.dataset.id || b.dataset.msg));
    if (m) openMessage(m);
  });
  render();
}

async function openMessage(m) {
  const p = personById(m.from_id);
  const fromMe = m.from_id === meId();
  let media = "";
  if (m.kind === "text") media = `<blockquote class="note-body">${esc(m.body).replace(/\n/g, "<br>")}</blockquote>`;
  else if (m.kind === "loom") {
    const embed = m.loom_embed_url || (m.loom_url ? m.loom_url.replace("/share/", "/embed/") : "");
    media = embed && !DEMO
      ? `<div class="loom-frame"><iframe src="${esc(embed)}" allowfullscreen allow="autoplay; fullscreen"></iframe></div>`
      : `<p class="note-body">Loom walkthrough${m.body ? `: ${esc(m.body)}` : ""}</p>`;
    if (m.loom_url) media += `<p><a href="${esc(m.loom_url)}" target="_blank" rel="noopener">Open in Loom</a></p>`;
  } else media = `<div class="rec-stage"><p class="muted">Loading…</p></div>`;

  const el = showModal(`
    <div class="msg-head">${avatar(p, "sm")}<div><b>${esc(fromMe ? "You" : p?.name)}</b><small>${fmtWhen(m.created_at)}</small></div></div>
    <div id="msg-media">${media}</div>
    <div class="row-end">
      <button class="btn danger-text" data-act="delete">Delete</button>
      ${fromMe ? "" : `<button class="btn" data-act="reply">Reply</button><button class="btn primary" data-act="knockback">Knock back</button>`}
    </div>`, { wide: m.kind === "video" || m.kind === "loom" });

  if (m.kind === "voice" || m.kind === "video") {
    try {
      const url = await api.mediaUrl(m);
      $("#msg-media", el).innerHTML = url
        ? (m.kind === "video" ? `<video class="preview" src="${esc(url)}" controls autoplay playsinline></video>` : `<audio src="${esc(url)}" controls autoplay></audio>`)
        : `<p class="muted">This clip is no longer available.</p>`;
    } catch (e) { $("#msg-media", el).innerHTML = `<p class="error">${esc(e.message)}</p>`; }
  }
  if (!fromMe && !m.played_at) api.markPlayed(m.id).catch(() => {});

  el.addEventListener("click", async (e) => {
    const b = e.target.closest("[data-act]");
    if (!b) return;
    if (b.dataset.act === "delete") {
      if (!confirmInline(b, "Tap again to delete")) return;
      try { await api.deleteMessage(m); closeModal(); } catch (err) { toast(err.message); }
    }
    if (b.dataset.act === "reply") openRecorder(m.from_id);
    if (b.dataset.act === "knockback") { closeModal(); actions.knock({ id: m.from_id }); }
  });
}

// two-tap confirm without browser dialogs
function confirmInline(btn, text) {
  if (btn.dataset.armed) return true;
  btn.dataset.armed = "1";
  const old = btn.textContent;
  btn.textContent = text;
  setTimeout(() => { delete btn.dataset.armed; btn.textContent = old; }, 3000);
  return false;
}

// ---------- settings ----------
function openSettings() {
  const me = S().me;
  const days = [[1, "Mon"], [2, "Tue"], [3, "Wed"], [4, "Thu"], [5, "Fri"], [6, "Sat"], [7, "Sun"]];
  const zones = ["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"];
  if (!zones.includes(me.timezone)) zones.unshift(me.timezone);
  const hhmm = (t) => String(t || "").slice(0, 5);

  const admin = me.role === "admin" ? `
    <section class="settings-section">
      <h3>People <span class="muted small">(admin)</span></h3>
      <table class="people-table">
        <thead><tr><th>Name</th><th>Meet room</th><th>Role</th><th>Active</th></tr></thead>
        <tbody>${S().people.map((p) => `
          <tr data-pid="${p.id}">
            <td><b>${esc(p.name)}</b><br><small class="muted">${esc(p.email)}</small></td>
            <td>${p.meet_url ? `<a href="${esc(p.meet_url)}" target="_blank" rel="noopener">${esc(p.meet_url.replace("https://", ""))}</a>` : `<span class="muted">None yet</span>`}
              <div class="room-actions">
                <button class="btn small" data-adm="room">${p.meet_url ? "New room" : "Create room"}</button>
                <button class="btn small" data-adm="paste">Paste link</button>
              </div></td>
            <td><select data-adm="role"><option value="member" ${p.role === "member" ? "selected" : ""}>Member</option><option value="admin" ${p.role === "admin" ? "selected" : ""}>Admin</option></select></td>
            <td><input type="checkbox" data-adm="active" ${p.active ? "checked" : ""} ${p.id === me.id ? "disabled" : ""} aria-label="Active"></td>
          </tr>`).join("")}</tbody>
      </table>
      <form id="add-person" class="add-person">
        <input name="name" placeholder="Full name" required>
        <input name="email" type="email" placeholder="Firm Google email" required>
        <button class="btn primary">Add person</button>
      </form>
      <p class="muted small">Unchecking Active removes someone's access immediately. They can no longer see the team or messages.</p>
    </section>` : "";

  const demoTools = DEMO ? `
    <section class="settings-section">
      <h3>Try it (demo only)</h3>
      <div class="chips">
        <button class="chip" data-demo="knock">Someone knocks on me</button>
        <button class="chip" data-demo="banner">Someone knocks while I'm in Focus</button>
        <button class="chip" data-demo="message">I get a message</button>
      </div>
      <p class="muted small">In the demo, Jane accepts knocks, Marcus says "not now", and Priya doesn't answer.</p>
    </section>` : "";

  const el = showModal(`
    <h2>Settings</h2>
    <section class="settings-section">
      <h3>This device</h3>
      <div class="segmented">
        <button data-dev="tablet" class="${device === "tablet" ? "on" : ""}">Desk tablet</button>
        <button data-dev="computer" class="${device === "computer" ? "on" : ""}">Computer</button>
      </div>
    </section>
    <section class="settings-section">
      <h3>My working hours</h3>
      <p class="muted small">Outside these hours you show as Away automatically.</p>
      <div class="hours">
        <label>Start <input type="time" id="ws" value="${hhmm(me.work_start)}"></label>
        <label>End <input type="time" id="we" value="${hhmm(me.work_end)}"></label>
        <label>Time zone <select id="tz">${zones.map((z) => `<option ${z === me.timezone ? "selected" : ""}>${z}</option>`).join("")}</select></label>
      </div>
      <div class="days">${days.map(([n, l]) => `<label class="day"><input type="checkbox" value="${n}" ${me.work_days?.includes(n) ? "checked" : ""}>${l}</label>`).join("")}</div>
      <label class="toggle"><input type="checkbox" id="ft" ${me.focus_tone ? "checked" : ""}> Play a soft tone for knocks while I'm in Focus</label>
      <div class="row-end"><button class="btn primary" id="save-hours">Save</button></div>
    </section>
    ${admin}
    ${demoTools}
    <section class="settings-section">
      <div class="row-between"><span class="muted small">Signed in as ${esc(me.email)}</span>
      ${DEMO ? "" : `<button class="btn" id="signout">Sign out</button>`}</div>
    </section>`, { wide: true });

  el.querySelectorAll("[data-dev]").forEach((b) => b.onclick = () => {
    device = b.dataset.dev; ls.set("device", device);
    location.replace(location.pathname + (DEMO && params.has("demo") ? "?demo" : ""));
  });
  $("#save-hours", el).onclick = async () => {
    const workDays = [...el.querySelectorAll(".day input:checked")].map((i) => Number(i.value));
    try {
      await api.updateSettings({ timezone: $("#tz", el).value, workStart: $("#ws", el).value, workEnd: $("#we", el).value, workDays, focusTone: $("#ft", el).checked });
      toast("Saved");
    } catch (e) { toast("Couldn't save: " + e.message); }
  };
  $("#signout", el)?.addEventListener("click", () => api.signOut());
  el.querySelectorAll("[data-demo]").forEach((b) => b.onclick = () => { closeModal(); api.simulate(b.dataset.demo); });

  if (me.role === "admin") {
    el.querySelector(".people-table").addEventListener("change", async (e) => {
      const row = e.target.closest("[data-pid]"), id = row?.dataset.pid;
      if (!id) return;
      try {
        if (e.target.dataset.adm === "role") await api.updatePerson(id, { role: e.target.value });
        if (e.target.dataset.adm === "active") await api.updatePerson(id, { active: e.target.checked });
        toast("Updated");
      } catch (err) { toast(err.message); }
    });
    el.querySelector(".people-table").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-adm]");
      const row = e.target.closest("[data-pid]");
      if (!b || !row || b.tagName === "SELECT" || b.tagName === "INPUT") return;
      const id = row.dataset.pid;
      if (b.dataset.adm === "room") {
        b.disabled = true; b.textContent = "Creating…";
        try { await api.provisionRoom(id); toast("Meet room created"); openSettings(); }
        catch (err) { toast("Couldn't create room: " + err.message); b.disabled = false; b.textContent = "Create room"; }
      }
      if (b.dataset.adm === "paste") {
        const cell = b.closest("td");
        cell.innerHTML = `<input class="paste" placeholder="https://meet.google.com/abc-defg-hij"><button class="btn small primary">Save</button>`;
        cell.querySelector("button").onclick = async () => {
          const v = cell.querySelector("input").value.trim();
          if (!/^https:\/\/meet\.google\.com\/[a-z0-9-]+$/i.test(v)) { toast("Paste a link like https://meet.google.com/abc-defg-hij"); return; }
          try { await api.updatePerson(id, { meet_url: v, meet_space: null }); toast("Saved"); openSettings(); } catch (err) { toast(err.message); }
        };
      }
    });
    $("#add-person", el).onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      try { await api.addPerson({ name: f.get("name"), email: f.get("email"), role: "member" }); toast("Added. They can sign in now."); openSettings(); }
      catch (err) { toast("Couldn't add: " + err.message); }
    };
  }
}

// ---------- toast ----------
let toastTimer;
function toast(text) {
  const t = $("#toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove("show"), 3500);
}

// =====================================================================
// Start-up screens
// =====================================================================
function screen(html) {
  $("#app").innerHTML = `<div class="center-screen">${html}</div>`;
}

function chooseDevice() {
  return new Promise((resolve) => {
    screen(`
      <h1>Welcome to Doorway</h1>
      <p class="muted">Is this the desk tablet or your computer?</p>
      <div class="device-pick">
        <button class="device-card" data-pick="tablet"><svg viewBox="0 0 48 48" aria-hidden="true"><rect x="6" y="9" width="36" height="26" rx="3" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M18 41l6-6 6 6" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round"/></svg><b>Desk tablet</b><small>Always on, rings for knocks</small></button>
        <button class="device-card" data-pick="computer"><svg viewBox="0 0 48 48" aria-hidden="true"><rect x="9" y="10" width="30" height="20" rx="2" fill="none" stroke="currentColor" stroke-width="2.4"/><path d="M4 36h40" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/></svg><b>Computer</b><small>Screen sharing and Loom</small></button>
      </div>`);
    $("#app").onclick = (e) => {
      const b = e.target.closest("[data-pick]");
      if (!b) return;
      $("#app").onclick = null;
      device = b.dataset.pick; ls.set("device", device);
      resolve();
    };
  });
}

// Tablets need one tap to allow sound and keep the screen awake
function tapToStart() {
  return new Promise((resolve) => {
    screen(`
      <button class="tap-start" id="tap">
        <svg viewBox="0 0 32 32" aria-hidden="true"><rect x="7" y="4" width="18" height="25" rx="3" fill="none" stroke="currentColor" stroke-width="2"/><circle cx="20.5" cy="17" r="1.8" fill="currentColor"/></svg>
        <b>Tap to start Doorway</b><small>This turns on sound for knocks and keeps the screen awake.</small>
      </button>`);
    $("#tap").onclick = async () => {
      audio();
      await keepAwake();
      try { await document.documentElement.requestFullscreen?.(); } catch { /* optional */ }
      resolve();
    };
  });
}

async function boot() {
  if ("serviceWorker" in navigator && !DEMO) navigator.serviceWorker.register("sw.js").catch(() => {});
  if (!device) await chooseDevice();
  document.body.dataset.device = device;
  if (device === "tablet") await tapToStart();

  let result;
  try { result = await api.start(render, device); }
  catch (e) { screen(`<h1>Can't connect</h1><p class="muted">${esc(e.message)}</p><button class="btn primary" onclick="location.reload()">Try again</button>`); return; }

  if (result.status === "signed-out") {
    screen(`
      <h1>Doorway</h1>
      <p class="muted">${esc(CONFIG.firmName)}</p>
      <button class="btn big primary" id="signin">Sign in with Google</button>
      <p class="muted small">Use your firm Google account.</p>`);
    $("#signin").onclick = () => api.signIn();
    return;
  }
  if (result.status === "not-authorized") {
    screen(`
      <h1>Not set up yet</h1>
      <p class="muted">${esc(result.email)} isn't on the Doorway team list. Ask Robert to add you in Settings, then try again.</p>
      <div class="row-center"><button class="btn primary" onclick="location.reload()">Try again</button><button class="btn" id="so">Use a different account</button></div>`);
    $("#so").onclick = () => api.signOut();
    return;
  }
  render();
}

if (DEMO) window.doorway = { api, ui };
boot();
