// Doorway — demo mode. Same interface as backend.js, with sample people
// and simulated replies, so the app can be tried before setup.

export function createDemoBackend() {
  const min = 60_000;
  const iso = (ms) => new Date(ms).toISOString();
  const now = () => Date.now();
  const uid = () => crypto.randomUUID();

  const person = (id, name, email, extra = {}) => ({
    id, name, email, role: "member", active: true, photo_url: null,
    meet_url: `https://meet.google.com/demo-${id}`, timezone: "America/New_York",
    work_start: "09:00:00", work_end: "17:00:00", work_days: [1, 2, 3, 4, 5], focus_tone: true, ...extra,
  });
  const me = person("me", "Robert Colon", "robert@example.com", { role: "admin" });
  const people = [
    me,
    person("jane", "Jane Smith", "jane@example.com"),
    person("marcus", "Marcus Lee", "marcus@example.com"),
    person("priya", "Priya Patel", "priya@example.com"),
    person("dana", "Dana Brooks", "dana@example.com", { meet_url: null }),
  ];
  const st = (person_id, status, source, extra = {}) => ({
    person_id, status, source, manual_status: status === "in_meeting" ? "available" : status,
    focus_until: null, calendar_until: null, hours_override_until: null, updated_at: iso(now()), ...extra,
  });
  const state = {
    me,
    people,
    statuses: {
      me: st("me", "available", "manual"),
      jane: st("jane", "available", "manual"),
      marcus: st("marcus", "focus", "manual", { focus_until: iso(now() + 45 * min) }),
      priya: st("priya", "in_meeting", "calendar", { calendar_until: iso(now() + 25 * min) }),
      dana: st("dana", "away", "schedule"),
    },
    knocks: [
      { id: uid(), from_id: "marcus", to_id: "me", state: "missed", delivered_as: "banner", from_device: "tablet",
        accepted_device: null, meet_url: me.meet_url, created_at: iso(now() - 50 * min), responded_at: iso(now() - 49 * min), ended_at: null },
    ],
    messages: [
      { id: uid(), from_id: "jane", to_id: "me", kind: "text", storage_path: null, loom_url: null, loom_embed_url: null,
        body: "Uploaded the Wandelt K-1s to the client folder. No rush, can you look before Friday?",
        duration_seconds: null, knock_id: null, created_at: iso(now() - 20 * min), played_at: null, expires_at: iso(now() + 30 * 1440 * min) },
    ],
    online: new Set(["me", "jane", "marcus", "priya"]),
  };
  const blobs = new Map();
  let onChange = () => {};
  const emit = () => onChange(state);
  const later = (ms, fn) => setTimeout(() => { fn(); emit(); }, ms);

  function setKnock(id, patch) {
    const k = state.knocks.find((x) => x.id === id);
    if (k) Object.assign(k, patch);
    return k;
  }
  function refreshCallStatus() {
    const inCall = new Set();
    for (const k of state.knocks) if (k.state === "accepted" && !k.ended_at) { inCall.add(k.from_id); inCall.add(k.to_id); }
    for (const p of state.people) {
      const s = state.statuses[p.id];
      if (inCall.has(p.id)) Object.assign(s, { status: "in_meeting", source: "call" });
      else if (s.source === "call") Object.assign(s, { status: s.manual_status, source: "manual" });
    }
  }

  return {
    demo: true,
    state,
    async start(listener) { onChange = listener; emit(); return { status: "ready" }; },
    async signIn() {},
    async signOut() { location.reload(); },

    async setStatus(status, focusMinutes = null) {
      const s = state.statuses.me;
      Object.assign(s, {
        manual_status: status,
        focus_until: status === "focus" && focusMinutes ? iso(now() + focusMinutes * min) : null,
      });
      if (s.source !== "call") Object.assign(s, { status, source: "manual" });
      emit();
    },

    async knock(toId, device) {
      const target = state.statuses[toId];
      const how = target.status === "available" ? "knock" : target.status === "away" ? "message" : "banner";
      const k = {
        id: uid(), from_id: "me", to_id: toId, state: how === "message" ? "missed" : "ringing", delivered_as: how,
        from_device: device, accepted_device: null, meet_url: state.people.find((p) => p.id === toId).meet_url,
        created_at: iso(now()), responded_at: null, ended_at: null,
      };
      state.knocks.unshift(k);
      emit();
      // Simulated replies: Jane accepts, Marcus (in Focus) says not now, Priya never answers
      if (toId === "jane") later(2500, () => { if (k.state === "ringing") { setKnock(k.id, { state: "accepted", accepted_device: "tablet", responded_at: iso(now()) }); refreshCallStatus(); } });
      if (toId === "marcus") later(6000, () => { if (k.state === "ringing") setKnock(k.id, { state: "declined", responded_at: iso(now()) }); });
      return k;
    },
    async respond(knockId, action, device = null) {
      const map = { accept: "accepted", decline: "declined", cancel: "cancelled", missed: "missed", end: "ended" };
      const k = setKnock(knockId, {
        state: map[action],
        ...(action === "accept" ? { accepted_device: device } : {}),
        ...(action === "end" ? { ended_at: iso(now()) } : { responded_at: iso(now()) }),
      });
      refreshCallStatus();
      emit();
      return k;
    },

    async sendMessage({ toId, kind, blob, body, loomUrl, loomEmbedUrl, duration, knockId }) {
      const m = {
        id: uid(), from_id: "me", to_id: toId, kind, storage_path: blob ? `demo/${uid()}` : null,
        loom_url: loomUrl ?? null, loom_embed_url: loomEmbedUrl ?? null, body: body ?? null,
        duration_seconds: duration ?? null, knock_id: knockId ?? null,
        created_at: iso(now()), played_at: null, expires_at: iso(now() + 30 * 1440 * min),
      };
      if (blob) blobs.set(m.storage_path, URL.createObjectURL(blob));
      state.messages.unshift(m);
      emit();
      return m;
    },
    async mediaUrl(msg) { return blobs.get(msg.storage_path) ?? null; },
    async markPlayed(id) { const m = state.messages.find((x) => x.id === id); if (m && !m.played_at) { m.played_at = iso(now()); emit(); } },
    async deleteMessage(msg) { state.messages = state.messages.filter((x) => x.id !== msg.id); emit(); },

    async updateSettings({ timezone, workStart, workEnd, workDays, focusTone }) {
      Object.assign(me, { timezone, work_start: workStart, work_end: workEnd, work_days: workDays, focus_tone: focusTone });
      emit();
    },
    async addPerson({ email, name, role }) {
      const p = person(uid(), name, email, { role, meet_url: null });
      state.people.push(p);
      state.statuses[p.id] = st(p.id, "away", "schedule");
      emit();
    },
    async updatePerson(id, patch) { Object.assign(state.people.find((p) => p.id === id), patch); emit(); },
    async provisionRoom(personId) {
      const p = state.people.find((x) => x.id === personId);
      p.meet_url = `https://meet.google.com/demo-${Math.random().toString(36).slice(2, 5)}-${Math.random().toString(36).slice(2, 6)}`;
      emit();
      return { meet_url: p.meet_url };
    },

    // Demo-only: make something arrive on this device
    simulate(what) {
      if (what === "message") {
        state.messages.unshift({
          id: uid(), from_id: "priya", to_id: "me", kind: "text", storage_path: null, loom_url: null, loom_embed_url: null,
          body: "Client called about the CP2000 letter. Can you call them back today?", duration_seconds: null,
          knock_id: null, created_at: iso(now()), played_at: null, expires_at: iso(now() + 30 * 1440 * min),
        });
      } else {
        const from = what === "banner" ? "marcus" : "jane";
        if (what === "banner") Object.assign(state.statuses.me, { manual_status: "focus", status: "focus", source: "manual" });
        state.knocks.unshift({
          id: uid(), from_id: from, to_id: "me", state: "ringing", delivered_as: what === "banner" ? "banner" : "knock",
          from_device: "tablet", accepted_device: null, meet_url: me.meet_url, created_at: iso(now()), responded_at: null, ended_at: null,
        });
      }
      emit();
    },
  };
}
