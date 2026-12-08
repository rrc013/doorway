// Doorway — live data layer on Supabase.
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

export function createSupabaseBackend(cfg) {
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseAnonKey, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });
  const state = { me: null, people: [], statuses: {}, knocks: [], messages: [], online: new Set() };
  let onChange = () => {};
  const emit = () => onChange(state);

  const upsert = (list, row) => {
    const i = list.findIndex((x) => x.id === row.id);
    if (i >= 0) list[i] = row; else list.unshift(row);
  };
  const remove = (list, id) => {
    const i = list.findIndex((x) => x.id === id);
    if (i >= 0) list.splice(i, 1);
  };
  const must = ({ data, error }) => { if (error) throw error; return data; };

  async function loadAll() {
    const since = new Date(Date.now() - 24 * 3600e3).toISOString();
    const [p, s, k, m] = await Promise.all([
      sb.from("people").select("*").order("name"),
      sb.from("statuses").select("*"),
      sb.from("knocks").select("*").gte("created_at", since).order("created_at", { ascending: false }).limit(300),
      sb.from("messages").select("*").order("created_at", { ascending: false }).limit(300),
    ]);
    [p, s, k, m].forEach((r) => r.error && console.error(r.error));
    if (p.data) state.people = p.data;
    if (s.data) state.statuses = Object.fromEntries(s.data.map((r) => [r.person_id, r]));
    if (k.data) state.knocks = k.data;
    if (m.data) state.messages = m.data;
    state.me = state.people.find((x) => x.id === state.me.id) || state.me;
    emit();
  }

  function subscribe(device) {
    const table = (name, fn) => ({ event: "*", schema: "public", table: name, fn });
    const handlers = [
      table("statuses", ({ eventType, new: n }) => { if (eventType !== "DELETE" && n) state.statuses[n.person_id] = n; }),
      table("knocks", ({ eventType, new: n, old: o }) => eventType === "DELETE" ? remove(state.knocks, o.id) : upsert(state.knocks, n)),
      table("messages", ({ eventType, new: n, old: o }) => eventType === "DELETE" ? remove(state.messages, o.id) : upsert(state.messages, n)),
      table("people", ({ eventType, new: n, old: o }) => {
        if (eventType === "DELETE") return remove(state.people, o.id);
        upsert(state.people, n);
        if (n.id === state.me.id) state.me = n;
      }),
    ];
    let ch = sb.channel("doorway-db");
    for (const h of handlers) {
      ch = ch.on("postgres_changes", { event: h.event, schema: h.schema, table: h.table }, (payload) => { h.fn(payload); emit(); });
    }
    ch.subscribe((status) => { if (status === "SUBSCRIBED") loadAll(); });

    const presence = sb.channel("doorway-presence", { config: { presence: { key: `${state.me.id}:${device}` } } });
    presence
      .on("presence", { event: "sync" }, () => {
        const all = Object.values(presence.presenceState()).flat();
        state.online = new Set(all.map((x) => x.person_id));
        emit();
      })
      .subscribe(async (status) => {
        if (status === "SUBSCRIBED") await presence.track({ person_id: state.me.id, device });
      });
  }

  return {
    demo: false,
    state,

    async start(listener, device) {
      onChange = listener;
      const { data } = await sb.auth.getSession();
      if (!data.session) return { status: "signed-out" };
      const me = must(await sb.rpc("claim_person"));
      if (!me || !me.length) return { status: "not-authorized", email: data.session.user.email };
      state.me = me[0];
      await loadAll();
      subscribe(device);
      setInterval(loadAll, 60_000);
      document.addEventListener("visibilitychange", () => { if (!document.hidden) loadAll(); });
      return { status: "ready" };
    },

    async signIn() {
      const queryParams = { prompt: "select_account" };
      if (cfg.workspaceDomain) queryParams.hd = cfg.workspaceDomain;
      await sb.auth.signInWithOAuth({
        provider: "google",
        options: { redirectTo: location.origin + location.pathname, queryParams },
      });
    },
    async signOut() { await sb.auth.signOut(); location.reload(); },

    async setStatus(status, focusMinutes = null) {
      must(await sb.rpc("set_my_status", { p_status: status, p_focus_minutes: focusMinutes }));
    },

    async knock(toId, device) {
      const k = must(await sb.rpc("send_knock", { p_to: toId, p_device: device }));
      upsert(state.knocks, k); emit();
      return k;
    },
    async respond(knockId, action, device = null) {
      const k = must(await sb.rpc("respond_knock", { p_knock: knockId, p_action: action, p_device: device }));
      upsert(state.knocks, k); emit();
      return k;
    },

    async sendMessage({ toId, kind, blob, mime, body, loomUrl, loomEmbedUrl, duration, knockId }) {
      let storage_path = null;
      if (blob) {
        const type = (mime || blob.type || "audio/webm").split(";")[0];
        const ext = type.includes("mp4") ? "mp4" : type.includes("ogg") ? "ogg" : "webm";
        storage_path = `${toId}/${state.me.id}/${crypto.randomUUID()}.${ext}`;
        must(await sb.storage.from("messages").upload(storage_path, blob, { contentType: type }));
      }
      const row = must(await sb.from("messages").insert({
        from_id: state.me.id, to_id: toId, kind, storage_path,
        body: body ?? null, loom_url: loomUrl ?? null, loom_embed_url: loomEmbedUrl ?? null,
        duration_seconds: duration ?? null, knock_id: knockId ?? null,
      }).select().single());
      upsert(state.messages, row); emit();
      return row;
    },
    async mediaUrl(msg) {
      if (!msg.storage_path) return null;
      const d = must(await sb.storage.from("messages").createSignedUrl(msg.storage_path, 3600));
      return d.signedUrl;
    },
    async markPlayed(id) {
      must(await sb.rpc("mark_message_played", { p_message: id }));
      const m = state.messages.find((x) => x.id === id);
      if (m && !m.played_at) { m.played_at = new Date().toISOString(); emit(); }
    },
    async deleteMessage(msg) {
      if (msg.storage_path) await sb.storage.from("messages").remove([msg.storage_path]);
      must(await sb.from("messages").delete().eq("id", msg.id));
      remove(state.messages, msg.id); emit();
    },

    async updateSettings({ timezone, workStart, workEnd, workDays, focusTone }) {
      must(await sb.rpc("update_my_settings", {
        p_timezone: timezone, p_work_start: workStart, p_work_end: workEnd,
        p_work_days: workDays, p_focus_tone: focusTone,
      }));
      await loadAll();
    },

    // Admin
    async addPerson({ email, name, role }) {
      const row = must(await sb.from("people").insert({ email: email.trim().toLowerCase(), name: name.trim(), role }).select().single());
      upsert(state.people, row); emit();
    },
    async updatePerson(id, patch) {
      const row = must(await sb.from("people").update(patch).eq("id", id).select().single());
      upsert(state.people, row); emit();
    },
    async provisionRoom(personId) {
      const { data, error } = await sb.functions.invoke("provision-room", { body: { person_id: personId } });
      if (error) {
        let msg = error.message;
        try { msg = (await error.context.json()).error || msg; } catch { /* keep message */ }
        throw new Error(msg);
      }
      await loadAll();
      return data;
    },
  };
}
