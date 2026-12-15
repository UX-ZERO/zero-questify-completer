// Mock Sunbird `phoenix` runtime + fake Discord quest server + fake activity
// backend + fake clock. Usage: node test/harness.js questify-completer.js
"use strict";
const vm = require("vm");
const fs = require("fs");
const assert = require("assert");

const PLUGIN = fs.readFileSync(process.argv[2], "utf8");
const T0 = Date.parse("2026-12-11T12:00:00Z");
const iso = ms => new Date(ms).toISOString();

function makeWorld({ settings = {}, platform = "linux", quests, blockedUntil = null, inject = {}, grants = [], ageGated = [], acfCountsIt = true, dms = [{ id: "555", type: 1 }], premium = 0, ignoreHeartbeats = false, others = {} }) {
  let now = T0;
  const timers = [];
  const log = [];
  const requests = [];
  const fetches = [];
  const notes = [];
  const storage = new Map();
  const buttons = { serverList: [], header: [], panels: [] };
  let page = null;
  let responseHook = null, unload = null, accountSwitch = null, command = null, schema = null;
  const overrides = { ...settings };
  let currentUser = "1000";
  const failOnce = { ...inject };
  let grantSeq = 0;
  const grantList = grants.map(g => ({ ...g }));

  // Each signed-in account has its own quest state; 1000 is in front at start.
  const servers = new Map([["1000", quests], ...Object.entries(others)].map(([u, qs]) => [u, new Map(qs.map(q => [q.id, q]))]));
  const server = servers.get("1000");
  const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, text: () => JSON.stringify(body), json: () => body });
  const taskOf = q => Object.keys(q.config.task_config_v2.tasks)[0];

  function handle(method, path, body, user = currentUser) {
    requests.push({ at: now, method, path, body, user });
    const mine = servers.get(user) ?? new Map();
    if (method === "GET" && path === "/quests/@me") {
      return reply(200, { quests: [...mine.values()].map(q => JSON.parse(JSON.stringify(q))), quest_enrollment_blocked_until: user === "1000" ? blockedUntil : null });
    }
    if (method === "GET" && path === "/users/@me/channels") return reply(200, dms);
    if (method === "GET" && path === "/oauth2/tokens") return reply(200, grantList.map(g => ({ ...g })));
    if (method === "DELETE" && path.startsWith("/oauth2/tokens/")) {
      const id = path.split("/").pop();
      const i = grantList.findIndex(g => g.id === id);
      if (i < 0) return reply(404, {});
      grantList.splice(i, 1);
      return reply(204, null);
    }
    if (method === "POST" && path.startsWith("/oauth2/authorize?")) {
      const app = /client_id=(\d+)/.exec(path)?.[1];
      if (!app || body?.authorize !== true) return reply(400, {});
      if (!grantList.some(g => g.application.id === app)) grantList.push({ id: `g${++grantSeq}`, application: { id: app } });
      return reply(200, { location: `https://discord.com/oauth2/authorized?code=CODE${app}` });
    }
    const pt = /^\/applications\/(\d+)\/proxy-tickets$/.exec(path);
    if (method === "POST" && pt) {
      if (ageGated.includes(pt[1])) return reply(403, { code: 50165, message: "age verification required" });
      return reply(200, { ticket: "abc=.def=" });
    }
    const m = path.match(/^\/quests\/(\w+)\/([\w-]+)$/);
    if (!m) return reply(404, {});
    const [, id, action] = m;
    const q = mine.get(id);
    if (!q) return reply(404, {});
    if (failOnce[action]) { const f = failOnce[action]; delete failOnce[action]; return reply(f.status, f.body); }
    const s = (q.user_status ??= {});
    s.user_id ??= user;
    const task = taskOf(q);
    const t = q.config.task_config_v2.tasks[task];
    s.progress ??= {};
    switch (action) {
      case "enroll":
        s.enrolled_at = iso(now);
        return reply(200, s);
      case "video-progress": {
        if (!s.enrolled_at) return reply(400, { message: "not enrolled" });
        const allowed = (now - Date.parse(s.enrolled_at)) / 1000 + 15; // simulated anti-cheat
        if (body.timestamp > allowed) { s.flagged = true; return reply(400, { message: "too fast" }); }
        const v = Math.max(s.progress[task]?.value ?? 0, body.timestamp);
        s.progress[task] = { value: v };
        if (v >= t.target && !s.completed_at) s.completed_at = iso(now);
        return reply(200, s);
      }
      case "heartbeat": {
        if (!s.enrolled_at) return reply(400, { message: "not enrolled" });
        if (task === "PLAY_ACTIVITY" && body.stream_key !== `call:${dms[0]?.id}:1`) return reply(400, { message: "bad stream key" });
        if (task.startsWith("PLAY_ON_") && body.application_id !== t.applications?.[0]?.id) return reply(400, { message: "wrong application" });
        if (task === "ACHIEVEMENT_IN_ACTIVITY") return reply(403, { message: "validated by the activity" });
        if (s._last && !ignoreHeartbeats) {
          const v = Math.min(t.target, (s.progress[task]?.value ?? 0) + Math.min((now - s._last) / 1000, 30));
          s.progress[task] = { value: v };
          if (v >= t.target && !s.completed_at) s.completed_at = iso(now);
        }
        s._last = now;
        return reply(200, s);
      }
      case "claim-reward":
        if (!s.completed_at) return reply(400, { message: "not complete" });
        s.claimed_at = iso(now);
        return reply(200, s);
    }
    return reply(404, {});
  }

  // The activity's own backend at <app>.discordsays.com.
  function activity(url, init) {
    // Sunbird's Windows transport adds headers with WinHTTP's ADD|REPLACE flags,
    // where an empty value means "remove", which fails for a header that isn't there.
    if (platform === "windows" && Object.values(init.headers ?? {}).some(v => v === "")) {
      throw new Error("WinHttpAddRequestHeaders: The requested header could not be located (os error 12150)");
    }
    fetches.push({ at: now, url, init });
    const u = /^https:\/\/(\d+)\.discordsays\.com(\/[^?#]*)$/.exec(url);
    if (!u) throw new Error(`plugin fetched an unexpected URL: ${url}`);
    const [, app, path] = u;
    const h = init.headers ?? {};
    const body = JSON.parse(init.body ?? "{}");
    if (path === "/.proxy/acf/authorize") {
      if (body.code !== `CODE${app}` || !h["X-Discord-Quest-ID"]) return reply(401, { message: "bad code" });
      if (!grantList.some(g => g.application.id === app)) return reply(401, { message: "app not authorized" });
      return reply(200, { token: `aa.bb.${app}` });
    }
    if (path === "/.proxy/acf/quest/progress") {
      if (h["X-Auth-Token"] !== `aa.bb.${app}`) return reply(401, { message: "bad token" });
      if (h["X-Discord-Quest-ID"] !== body.quest_id) return reply(400, { message: "quest id mismatch" });
      const q = server.get(body.quest_id);
      const task = taskOf(q);
      if (acfCountsIt && body.progress >= q.config.task_config_v2.tasks[task].target) {
        q.user_status.progress ??= {};
        q.user_status.progress[task] = { value: body.progress };
        q.user_status.completed_at = iso(now);
      }
      return reply(200, { status: "ok" });
    }
    return reply(404, {});
  }

  const button = kind => opts => {
    const b = { ...opts, removed: false };
    buttons[kind].push(b);
    const remover = () => { b.removed = true; };
    remover.update = patch => Object.assign(b, patch, { updates: (b.updates ?? 0) + 1 });
    return remover;
  };

  const phoenix = {
    platform,
    log: Object.fromEntries(["debug", "info", "warn", "error"].map(l => [l, (...a) => log.push([l, a.join(" ")])])),
    settings: {
      define(s) {
        schema = s;
        const o = {};
        for (const k of Object.keys(s)) {
          Object.defineProperty(o, k, { get: () => (k in overrides ? overrides[k] : s[k].default), set: v => { overrides[k] = v; }, enumerable: true });
        }
        return o;
      },
    },
    storage: {
      get: k => (storage.has(k) ? JSON.parse(storage.get(k)) : undefined),
      set: (k, v) => storage.set(k, JSON.stringify(v)),
      delete: k => storage.delete(k),
      keys: () => [...storage.keys()],
    },
    ui: {
      toast: t => notes.push({ at: now, toast: t }),
      notify: o => { notes.push({ at: now, ...o }); return () => {}; },
      addServerListButton: button("serverList"),
      addHeaderButton: button("header"),
      addUserPanel: panel => {
        const h = { history: [panel], current: panel, removed: false };
        buttons.panels.push(h);
        const handle = () => { h.removed = true; h.current = null; };
        handle.update = p => { h.current = p; h.history.push(p); };
        return handle;
      },
      openPage: o => { page = { ...o, open: true }; const p = page; return { close: () => { p.open = false; } }; },
      showSheet: async () => -1,
    },
    commands: { register: c => { command = c; return () => {}; }, list: () => [] },
    sleep: ms => new Promise(resolve => timers.push({ at: now + ms, resolve })),
    onUnload: f => { unload = f; },
    onAccountSwitch: f => { accountSwitch = f; },
    fetch: async (url, init) => activity(url, init),
    discord: {
      me: async () => ({ id: currentUser, premium_type: premium }),
      get: async path => handle("GET", path),
      delete: async path => handle("DELETE", path),
      post: async (path, body) => handle("POST", path, body),
      onResponse: (filter, h) => { responseHook = { filter, h }; return () => {}; },
    },
  };

  const ctx = vm.createContext({ phoenix, console, Date: class extends Date { static now() { return now; } } });
  vm.runInContext(PLUGIN, ctx, { filename: "questify-completer.js" });
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(r => setImmediate(r)); };

  return {
    phoenix, server, requests, fetches, log, notes, storage, overrides, buttons, grantList,
    get now() { return now; },
    get page() { return page; },
    async advanceUntil(pred, maxMs) {
      const end = now + maxMs;
      await flush();
      while (!pred() && now < end) {
        timers.sort((a, b) => a.at - b.at);
        const t = timers.shift();
        if (!t) break;
        now = Math.max(now, t.at);
        t.resolve();
        await flush();
      }
      await flush();
    },
    async advance(ms) { await this.advanceUntil(() => false, ms); },
    /** Discord's own client loads a quest list: the front account's, or a background one's. */
    async clientFetchesQuests(user = currentUser) {
      const r = handle("GET", "/quests/@me", undefined, user);
      await responseHook.h({ method: "GET", path: "/quests/@me", status: r.status, body: r.text(), json: r.json });
      await flush();
    },
    async cmd(sub, options = {}) {
      let out = null;
      await command.execute(sub, { subcommand: [sub], options, channelId: "1", currentUserId: currentUser, reply: t => { out = t; return "x"; } });
      await flush();
      return out;
    },
    /** Presses a button on the open board: under the card titled with `quest`, or anywhere. */
    async pressPage(label, quest) {
      assert.ok(page?.open, "board is open");
      const s = page.sections;
      let b;
      if (quest) {
        const i = s.findIndex(x => x.type === "text" && x.title?.includes(quest));
        assert.ok(i >= 0, `card for ${quest} on the board`);
        const sec = s.slice(i + 1).find(x => x.type === "buttons");
        b = sec?.buttons.find(x => x.label === label);
        assert.ok(b, `button ${label} for ${quest}; have ${JSON.stringify(sec?.buttons.map(x => x.label))}`);
      } else {
        b = s.filter(x => x.type === "buttons").flatMap(x => x.buttons).find(x => x.label === label);
        assert.ok(b, `button ${label}; have ${JSON.stringify(s.filter(x => x.type === "buttons").flatMap(x => x.buttons.map(y => y.label)))}`);
      }
      b.onPress();
      await flush();
    },
    /** The board as plain text, top to bottom. */
    boardText() { return (page?.sections ?? []).map(x => x.type === "buttons" ? `[${x.buttons.map(b => b.label).join("] [")}]` : `${x.title ?? ""}\n${x.text ?? ""}`).join("\n"); },
    setting(k, v) { overrides[k] = v; schema[k].onChange?.(v); },
    pressSetting(k) { schema[k].onPress(); },
    async switchAccount(id) { currentUser = id; accountSwitch(id); await flush(); },
    /** Another account comes to the front, before Sunbird has told plugins (its ~1s settle). */
    frontChangesTo(id) { currentUser = id; },
    servers,
    async unload() { unload(); await flush(); },
  };
}

function quest(id, { task = "WATCH_VIDEO", target = 60, enrolledAgo = null, expiresIn = 86400e3, completed = false, claimed = false, reward = 4, name, app, orbs = 700, user = "1000" } = {}) {
  const user_status = enrolledAgo == null ? null : { user_id: user, quest_id: id, enrolled_at: iso(T0 - enrolledAgo * 1000), progress: {} };
  if (completed) { user_status.completed_at = iso(T0 - 1000); user_status.progress[task] = { value: target }; }
  if (claimed) user_status.claimed_at = iso(T0 - 500);
  const taskConf = { type: task, target, ...(app ? { applications: [{ id: app }] } : {}) };
  return {
    id,
    config: {
      expires_at: iso(T0 + expiresIn),
      application: { id: "legacy" + id, name: "App " + id },
      messages: { quest_name: name ?? `Quest ${id}` },
      rewards_config: { platforms: [0], rewards: [reward === 4 ? { type: 4, orb_quantity: orbs, premium_orb_quantity: Math.round(orbs * 1.2), messages: { name: `${orbs} Orbs` } } : { type: reward, messages: { name: `Reward ${id}` } }] },
      task_config_v2: { tasks: { [task]: taskConf } },
    },
    user_status,
  };
}

let failures = 0;
async function test(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); }
  catch (e) { failures++; console.log(`FAIL  ${name}\n      ${e.stack.split("\n").slice(0, 4).join("\n      ")}`); }
}
const posts = (w, re) => w.requests.filter(r => r.method === "POST" && re.test(r.path));
const st = (w, id) => w.server.get(id).user_status ?? {};
const ON = { unlocked: true };

// Sunbird's own header reader (crates/runtime/src/lib.rs `banner` and
// permissions.rs): `// @key value` lines up to the first line of code, with
// @permissions split on whitespace and @platform on commas.
function sunbirdHeader(source) {
  const out = {};
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith("//")) break;
    const tag = line.slice(2).trim();
    if (!tag.startsWith("@")) continue;
    const body = tag.slice(1);
    const i = body.indexOf(" ");
    out[i < 0 ? body : body.slice(0, i)] = i < 0 ? "" : body.slice(i + 1).trim();
  }
  return out;
}
const SUNBIRD_PERMISSIONS = ["gateway", "rewrite", "gateway-send", "discord", "discord-read", "discord-write", "http", "messages", "hooks", "native"];

(async () => {
  await test("header parses the way Sunbird reads it", async () => {
    const h = sunbirdHeader(PLUGIN);
    const perms = (h.permissions ?? "").split(/\s+/).filter(Boolean);
    for (const p of perms) assert.ok(SUNBIRD_PERMISSIONS.includes(p), `@permissions: ${p} is not one Sunbird knows`);
    for (const needed of ["discord", "http"]) assert.ok(perms.includes(needed), `uses phoenix.${needed === "http" ? "fetch" : needed} but doesn't declare ${needed}`);
    assert.ok(/^\d+\.\d+\.\d+$/.test(h.version ?? ""), `@version ${h.version}`);
    assert.ok(PLUGIN.includes(`const VERSION = "${h.version}";`), "VERSION constant matches @version");
    const pkg = JSON.parse(fs.readFileSync(require("path").join(__dirname, "..", "package.json"), "utf8"));
    assert.strictEqual(pkg.version, h.version, "package.json version matches @version");
    assert.ok(h.description && h.author, "description and author present");
    assert.strictEqual(h.enabled, "false", "ships turned off");
  });

  await test("locked by default: watches, sends nothing", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0 })] });
    await w.clientFetchesQuests();
    await w.advance(10 * 60e3);
    assert.strictEqual(posts(w, /./).length, 0);
  });

  await test("full run: queue order, pacing, games, claim, filters", async () => {
    const w = makeWorld({
      quests: [
        quest("1", { enrolledAgo: 0, target: 60, expiresIn: 2 * 86400e3, name: "Video late" }),
        quest("2", { target: 30, expiresIn: 86400e3, name: "Video soon" }),
        quest("3", { task: "PLAY_ON_DESKTOP", target: 120, enrolledAgo: 0, expiresIn: 3 * 86400e3, name: "Game", app: "90003" }),
        quest("4", { task: "STREAM_ON_DESKTOP", target: 60, enrolledAgo: 0, name: "Stream" }),
        quest("5", { completed: true, enrolledAgo: 300, name: "Done unclaimed" }),
        quest("6", { enrolledAgo: 0, expiresIn: -1000, name: "Expired" }),
        quest("7", { enrolledAgo: 0, reward: 2, name: "In-game reward" }),
      ],
      settings: { ...ON, autoEnroll: true, types: ["video", "play"], claim: true, rewards: ["4"] },
      inject: { "video-progress": { status: 429, body: { retry_after: 3 } } },
    });
    await w.clientFetchesQuests();
    await w.advance(20e3);
    const mid = await w.cmd("status");
    await w.advanceUntil(() => ["1", "2", "3"].every(id => st(w, id).claimed_at), 3 * 3600e3);
    console.log("\n--- /quests status after 20s ---\n" + mid + "\n");

    for (const id of ["1", "2", "3", "5"]) assert.ok(st(w, id).claimed_at, `quest ${id} claimed`);
    assert.strictEqual(posts(w, /\/quests\/(4|6|7)\//).length, 0, "stream/expired/filtered untouched");
    assert.ok(/Go Live with someone watching/.test(mid), "stream quest explains itself");
    assert.ok(!["1", "2", "3"].some(id => st(w, id).flagged), "never tripped the too-fast check");
    const work = posts(w, /video-progress|heartbeat/).map(r => r.path.split("/")[2]);
    assert.deepStrictEqual(work.filter((id, i) => id !== work[i - 1]), ["2", "1", "3"], "soonest expiry first, no interleaving");
    assert.ok(w.log.some(([, m]) => /rate-limited/.test(m)), "429 retried");
    assert.ok(posts(w, /\/quests\/3\/heartbeat/).every(r => r.body.application_id === "90003"), "task-level app id, not the legacy one");
    assert.ok(posts(w, /\/quests\/3\/heartbeat/).some(r => r.body.terminal === true), "terminal heartbeat");
  });

  await test("catch-up pacing finishes old acceptances fast, still under the cap", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 3600, target: 900 })], settings: { ...ON, videoPace: "catchup" } });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at && !st(w, "1").flagged);
    assert.ok(w.now - T0 < 120e3, `took ${(w.now - T0) / 1000}s`);
  });

  await test("real-time pacing on a fresh 300s video takes about 300s", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 300 })], settings: ON });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    const took = (w.now - T0) / 1000;
    assert.ok(!st(w, "1").flagged && took >= 280 && took <= 420, `took ${took}s`);
  });

  await test("activity achievement: OAuth → discordsays → grant removed", async () => {
    const w = makeWorld({
      quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })],
      settings: { ...ON, types: ["activity"] },
      grants: [{ id: "keep", application: { id: "123456" } }],
    });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 600e3);
    await w.advance(10e3);
    assert.ok(st(w, "1").completed_at, "completed");
    assert.deepStrictEqual(w.grantList.map(g => g.id), ["keep"], "only our temporary grant removed");
    assert.ok(w.fetches.every(f => /^https:\/\/70001\.discordsays\.com\/\.proxy\/acf\//.test(f.url)));
    const progress = w.fetches.find(f => /progress/.test(f.url));
    assert.ok(/discord_proxy_ticket=/.test(progress.init.headers.Referer), "proxy ticket in referer");
    assert.ok(w.notes.some(n => n.title === "Quest completed"));
  });

  await test("activity achievement: an authorization you already had is left alone", async () => {
    const w = makeWorld({
      quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })],
      settings: { ...ON, types: ["activity"] },
      grants: [{ id: "yours", application: { id: "70001" } }],
    });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 600e3);
    await w.advance(10e3);
    assert.ok(st(w, "1").completed_at);
    assert.deepStrictEqual(w.grantList.map(g => g.id), ["yours"]);
    assert.strictEqual(w.requests.filter(r => r.method === "DELETE").length, 0);
  });

  await test("activity achievement: age-gated activity fails clearly and cleans up", async () => {
    const w = makeWorld({
      quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })],
      settings: { ...ON, types: ["activity"] },
      ageGated: ["70001"],
    });
    await w.clientFetchesQuests();
    await w.advance(60e3);
    assert.ok(!st(w, "1").completed_at);
    assert.strictEqual(w.grantList.length, 0, "temporary grant removed after failure");
    assert.strictEqual(w.fetches.length, 0, "never contacted the activity");
    assert.ok(/age-gated/.test(await w.cmd("status")));
  });

  await test("activity achievement: refuses a non-numeric app id (no fetch)", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "evil.example.com/x" })], settings: { ...ON, types: ["activity"] } });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    assert.strictEqual(w.fetches.length, 0);
    assert.strictEqual(posts(w, /oauth2/).length, 0);
  });

  await test("activities are off by default: no OAuth, a clear reason", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(60e3);
    assert.strictEqual(w.requests.filter(r => /oauth2/.test(r.path)).length, 0);
    assert.ok(/turn on Activities in Quest types/.test(await w.cmd("status")));
  });

  await test("PLAY_ACTIVITY heartbeats anchor to a real DM", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "PLAY_ACTIVITY", target: 90, enrolledAgo: 0, app: "70002" })], settings: { ...ON, types: ["activity"] } });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at);
    assert.ok(posts(w, /heartbeat/).every(r => r.body.stream_key === "call:555:1"));
  });

  await test("Discord not counting a 'done' quest is reported, not looped", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })], settings: { ...ON, types: ["activity"] }, acfCountsIt: false });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    await w.advance(90e3);
    await w.clientFetchesQuests();
    const n = w.fetches.length;
    await w.clientFetchesQuests();
    await w.advance(120e3);
    assert.strictEqual(w.fetches.length, n, "not re-run");
    assert.ok(/didn't count it/.test(await w.cmd("status")));
  });

  await test("board: Ready to claim → Queue → Needs you, with Orbs and ETA in the header", async () => {
    const w = makeWorld({
      quests: [
        quest("1", { task: "STREAM_ON_DESKTOP", target: 60, enrolledAgo: 0, name: "Stream it" }),
        quest("2", { enrolledAgo: 0, target: 120, orbs: 500, name: "Video A" }),
        quest("3", { completed: true, enrolledAgo: 100, orbs: 300, name: "Finished one" }),
        quest("4", { enrolledAgo: 0, target: 60, orbs: 200, name: "Video B", expiresIn: 2 * 86400e3 }),
        quest("5", { enrolledAgo: 0, expiresIn: -1000, name: "Old expired" }),
      ],
      settings: ON,
    });
    await w.clientFetchesQuests();
    await w.advance(5e3);
    w.pressSetting("board");
    const t = w.boardText();
    const claimAt = t.indexOf("READY TO CLAIM"), queueAt = t.indexOf("QUEUE"), needsAt = t.indexOf("NEEDS YOU");
    assert.ok(claimAt >= 0 && claimAt < queueAt && queueAt < needsAt, `column order:\n${t}`);
    assert.ok(/🔮 1,000 Orbs up for grabs/.test(t), `header orbs (300 + 500 + 200):\n${t}`);
    assert.ok(/1 to claim/.test(t) && /2 in the queue/.test(t) && /1 needs you/.test(t), t);
    assert.ok(/Everything queued is done in about \d/.test(t), "total ETA");
    assert.ok(/Up next/.test(t), "queue position shown");
    assert.ok(/Stream it\s+—\s+stream quest: Go Live/.test(t), "needs-you reason");
    assert.ok(!/Old expired/.test(t), "expired quests hidden");
    assert.ok(/▰/.test(t), "progress bar on the running card");
    console.log("\n--- the board ---\n" + t + "\n");
  });

  await test("board: Nitro accounts see the boosted Orb payout", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 60, orbs: 700 })], settings: ON, premium: 2 });
    await w.clientFetchesQuests();
    await w.advance(1e3);
    w.pressSetting("board");
    assert.ok(/🔮 840 Orbs up for grabs/.test(w.boardText()), w.boardText());
  });

  await test("board: manual mode, Start, Stop, and the header button tooltip", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 120, name: "Manual video" })], settings: { ...ON, autoComplete: false } });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    assert.strictEqual(posts(w, /./).length, 0, "manual mode waits");
    w.pressSetting("board");
    assert.ok(/Ready to start/.test(w.boardText()) && /Manual mode/.test(w.boardText()));
    await w.pressPage("Start", "Manual video");
    await w.advance(40e3);
    const hb = w.buttons.header[0];
    assert.ok(/^Quests · \d+%$/.test(hb.label), `tooltip while running: ${hb.label}`);
    assert.strictEqual(hb.tint, 0xff23a55a, "green while running");
    assert.ok(w.page.open, "board redrawn and still open");
    await w.pressPage("Stop", "Manual video");
    const n = posts(w, /./).length;
    await w.advance(60e3);
    assert.strictEqual(posts(w, /./).length, n, "Stop from the board works");
    await w.pressPage("Start", "Manual video");
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    await w.advance(5e3);
    assert.strictEqual(hb.label, "Quests · 1 to claim");
    assert.strictEqual(hb.tint, 0xfff0b232, "gold when there's something to claim");
    assert.strictEqual(w.buttons.serverList.length, 0, "no server-list pill any more");
  });

  await test("board: Claim closes the board, claims, and reopens it", async () => {
    const w = makeWorld({ quests: [quest("1", { completed: true, enrolledAgo: 100, orbs: 700, name: "Claim me" })], settings: ON });
    await w.clientFetchesQuests();
    w.pressSetting("board");
    await w.pressPage("Claim", "Claim me");
    await w.advance(5e3);
    assert.ok(st(w, "1").claimed_at, "claimed");
    assert.ok(w.notes.some(n => n.toast === "Claimed 700 Orbs"));
    assert.ok(w.page.open, "board back after a successful claim");
    assert.ok(!/READY TO CLAIM/.test(w.boardText()), "claimed quest left the board");
    assert.ok(/700 Orbs claimed with this plugin/.test(w.boardText()));
  });

  await test("board: a captcha leaves the board closed and says where to claim", async () => {
    const w = makeWorld({
      quests: [quest("1", { completed: true, enrolledAgo: 100, name: "Captcha one" })],
      settings: ON,
      inject: { "claim-reward": { status: 400, body: { captcha_key: ["captcha-required"], captcha_sitekey: "site", captcha_service: "hcaptcha" } } },
    });
    await w.clientFetchesQuests();
    w.pressSetting("board");
    await w.pressPage("Claim", "Captcha one");
    await w.advance(5e3);
    assert.ok(!st(w, "1").claimed_at);
    assert.ok(!w.page.open, "board stays closed so nothing covers Discord's captcha");
    assert.ok(w.notes.some(n => /Claim on Discord's Quests page/.test(n.title ?? "")), JSON.stringify(w.notes));
    assert.strictEqual(posts(w, /claim-reward/).length, 1, "no retry loop against a captcha");
    w.pressSetting("board");
    assert.ok(/Discord asked for a captcha/.test(w.boardText()), "reason stays on the card");
    await w.clientFetchesQuests();
    w.pressSetting("board");
    assert.ok(/Discord asked for a captcha/.test(w.boardText()), "reason survives a refresh");
    await w.pressPage("Try again", "Captcha one");
    await w.advance(5e3);
    assert.ok(st(w, "1").claimed_at, "a later try can go through");
  });

  await test("board: Claim all claims every finished quest", async () => {
    const w = makeWorld({ quests: [quest("1", { completed: true, enrolledAgo: 100, orbs: 100 }), quest("2", { completed: true, enrolledAgo: 100, orbs: 250 })], settings: ON });
    await w.clientFetchesQuests();
    w.pressSetting("board");
    await w.pressPage("Claim all (2)");
    await w.advance(10e3);
    assert.ok(st(w, "1").claimed_at && st(w, "2").claimed_at);
    assert.ok(w.notes.some(n => n.toast === "Claimed 350 Orbs"));
  });

  await test("board: Skip moves a quest to Needs you, Unskip brings it back", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 600, name: "Skip me" })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(10e3);
    w.pressSetting("board");
    await w.pressPage("Skip", "Skip me");
    const n = posts(w, /video-progress/).length;
    await w.advance(60e3);
    assert.strictEqual(posts(w, /video-progress/).length, n);
    assert.ok(/NEEDS YOU[\s\S]*Skip me\s+—\s+skipped by you/.test(w.boardText()), w.boardText());
    await w.pressPage("Unskip Skip me");
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at);
  });

  await test("now-playing panel: shows the running quest with progress, then goes away", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 120, orbs: 700, name: "Playing now" }), quest("2", { enrolledAgo: 0, target: 60, expiresIn: 9 * 86400e3 })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(45e3);
    const p = w.buttons.panels[0];
    assert.ok(p && p.current, "panel shown while running");
    assert.strictEqual(p.current.title, "Playing now");
    assert.ok(/700 Orbs/.test(p.current.subtitle) && /\+1 queued/.test(p.current.subtitle), p.current.subtitle);
    assert.ok(p.current.progress.value > 0 && p.current.progress.value < 1);
    assert.ok(/^\d+:\d\d$/.test(p.current.progress.start) && /^-\d+:\d\d$/.test(p.current.progress.end), JSON.stringify(p.current.progress));
    await w.advanceUntil(() => st(w, "1").completed_at && st(w, "2").completed_at, 3600e3);
    await w.advance(5e3);
    assert.strictEqual(p.current, null, "hidden once nothing runs");
  });

  await test("now-playing panel and header button can both be turned off", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 120 })], settings: { ...ON, nowPlaying: false, headerButton: false } });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    assert.ok(w.buttons.panels.every(p => !p.current), "no panel");
    assert.strictEqual(w.buttons.header.filter(b => !b.removed).length, 0, "no header button");
    w.setting("headerButton", true);
    assert.strictEqual(w.buttons.header.filter(b => !b.removed).length, 1, "button comes back when turned on");
  });

  await test("Windows: activity achievements send no empty headers (os error 12150)", async () => {
    const w = makeWorld({ platform: "windows", quests: [quest("1", { task: "ACHIEVEMENT_IN_ACTIVITY", target: 1, enrolledAgo: 0, app: "70001" })], settings: { ...ON, types: ["activity"] } });
    await w.clientFetchesQuests();
    await w.advanceUntil(() => st(w, "1").completed_at, 600e3);
    assert.ok(st(w, "1").completed_at, "completed on Windows: " + (await w.cmd("status")));
    assert.ok(w.fetches.every(f => Object.values(f.init.headers).every(v => v !== "")), "no empty header values");
    assert.ok(!("X-Auth-Token" in w.fetches[0].init.headers), "no auth token header before there's a token");
    assert.ok(w.fetches[1].init.headers["X-Auth-Token"], "token sent once we have one");
  });

  await test("uncounted game heartbeats stop after ~3 minutes with a clear reason", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "PLAY_ON_DESKTOP", target: 900, enrolledAgo: 0, app: "90001", name: "Uncounted game" })], settings: { ...ON, types: ["play"] }, ignoreHeartbeats: true });
    await w.clientFetchesQuests();
    await w.advance(60 * 60e3);
    const hb = posts(w, /heartbeat/);
    assert.ok(hb.length >= 8 && hb.length <= 14, `stopped after ~3 min, sent ${hb.length}`);
    assert.strictEqual(hb[hb.length - 1].body.terminal, true, "session closed with a terminal heartbeat");
    const n = hb.length;
    await w.clientFetchesQuests();
    await w.advance(2 * 3600e3);
    assert.strictEqual(posts(w, /heartbeat/).length, n, "not retried on later refreshes");
    const s = await w.cmd("status");
    assert.ok(/Needs you/.test(s) && /only count on Discord for Windows/.test(s), s);
    assert.ok(w.notes.some(x => x.title === "Quest failed"));
  });

  await test("uncounted heartbeats on Windows get the Windows wording", async () => {
    const w = makeWorld({ platform: "windows", quests: [quest("1", { task: "PLAY_ON_DESKTOP", target: 900, enrolledAgo: 0, app: "90001" })], settings: { ...ON, types: ["play"] }, ignoreHeartbeats: true });
    await w.clientFetchesQuests();
    await w.advance(30 * 60e3);
    const s = await w.cmd("status");
    assert.ok(/game actually running/.test(s) && !/only count on Discord for Windows/.test(s), s);
  });

  await test("a 401 halts all automation until you press Refresh", async () => {
    const w = makeWorld({
      quests: [
        quest("1", { task: "PLAY_ON_DESKTOP", target: 120, enrolledAgo: 0, app: "90001", name: "Game", expiresIn: 3600e3 }),
        quest("2", { enrolledAgo: 0, target: 60, name: "Video after", expiresIn: 2 * 86400e3 }),
      ],
      settings: { ...ON, types: ["video", "play"], scanEvery: 5 },
      inject: { heartbeat: { status: 401, body: { message: "401: Unauthorized" } } },
    });
    await w.clientFetchesQuests();
    await w.advance(5e3);
    const n = w.requests.length;
    await w.advance(60 * 60e3);
    assert.strictEqual(w.requests.length, n, `nothing at all sent after the 401 (got ${w.requests.slice(n).map(r => r.method + " " + r.path).join(", ")})`);
    assert.ok(w.notes.some(x => x.title === "Quest automation stopped"));
    w.pressSetting("board");
    assert.ok(/⛔ Stopped after Discord answered 401/.test(w.boardText()), w.boardText());
    await w.pressPage("Refresh");
    await w.advanceUntil(() => st(w, "2").completed_at, 3600e3);
    assert.ok(st(w, "2").completed_at, "Refresh resumes the queue");
  });

  await test("mobile: header button with running tint, mobile task and location", async () => {
    const q = quest("1", { target: 30 });
    q.config.task_config_v2.tasks.WATCH_VIDEO_ON_MOBILE = { type: "WATCH_VIDEO_ON_MOBILE", target: 30 };
    const w = makeWorld({ platform: "android", quests: [q], settings: { ...ON, autoEnroll: true } });
    assert.strictEqual(w.buttons.serverList.length, 0);
    assert.strictEqual(w.buttons.header.length, 1);
    await w.clientFetchesQuests();
    await w.advance(5e3);
    assert.strictEqual(posts(w, /enroll/)[0].body.location, 12);
    assert.strictEqual(w.buttons.header[0].tint, 0xff23a55a);
  });

  await test("/quests stop halts within a few seconds", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 600 })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(60e3);
    await w.cmd("stop");
    const n = posts(w, /./).length;
    await w.advance(5 * 60e3);
    assert.strictEqual(posts(w, /./).length, n);
  });

  await test("account switch: nothing more goes out for the old account", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 600 })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    await w.switchAccount("2000");
    const before = w.requests.length;
    await w.advance(120e3);
    const after = w.requests.slice(before);
    assert.strictEqual(after.filter(r => r.method === "POST").length, 0, JSON.stringify(after.map(r => r.path)));
    assert.ok(after.some(r => r.method === "GET"), "rescanned as the new account");
  });

  await test("account switch: the other account's quests never land on the board", async () => {
    // Desktop keeps every signed-in account connected, and onResponse sees all of their requests.
    const w = makeWorld({
      quests: [quest("1", { completed: true, enrolledAgo: 100, name: "Done by A" })],
      others: { "2000": [quest("1", { name: "Done by A" })] },
      settings: ON,
    });
    await w.clientFetchesQuests();
    await w.advance(5e3);
    await w.switchAccount("2000");
    await w.advance(5e3);
    await w.clientFetchesQuests("1000"); // A's client, still signed in behind B
    await w.advance(5e3);
    w.pressSetting("board");
    assert.ok(!/READY TO CLAIM/.test(w.boardText()), w.boardText());
    assert.ok(/not accepted/i.test(w.boardText()), "B sees B's own state");
    assert.strictEqual(w.requests.filter(r => r.user === "2000" && r.method === "POST").length, 0);
  });

  await test("account switch: a reply for another account stops the quest before the switch is told", async () => {
    // Sunbird waits ~1s for a new front account to settle; requests in that gap go out as it.
    const w = makeWorld({
      quests: [quest("1", { enrolledAgo: 0, target: 600 })],
      others: { "2000": [quest("1", { enrolledAgo: 0, target: 600, user: "2000" })] },
      settings: ON,
    });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    w.frontChangesTo("2000");
    await w.advance(120e3);
    const asB = w.requests.filter(r => r.user === "2000" && r.method === "POST");
    assert.ok(asB.length <= 1, `stopped after the first reply for B, sent ${asB.length}`);
  });

  await test("a quest list that can't be traced to an account is re-fetched, not trusted", async () => {
    const w = makeWorld({
      quests: [quest("1", { completed: true, enrolledAgo: 100, name: "Mine to claim" })],
      others: { "3000": [quest("1", { name: "Mine to claim" })] }, // never accepted: no user_id to go by
      settings: ON,
    });
    await w.clientFetchesQuests();
    await w.advance(60e3);
    const gets = () => w.requests.filter(r => r.user === "1000" && r.method === "GET" && r.path === "/quests/@me").length;
    const before = gets();
    await w.clientFetchesQuests("3000");
    await w.advance(5e3);
    assert.ok(gets() > before, "fetched its own list as the account in front");
    w.pressSetting("board");
    assert.ok(/READY TO CLAIM/.test(w.boardText()), w.boardText());
  });

  await test("unload stops everything and removes buttons", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 600 })], settings: { ...ON, scanEvery: 1 } });
    await w.clientFetchesQuests();
    await w.advance(30e3);
    await w.unload();
    const n = w.requests.length;
    await w.advance(30 * 60e3);
    assert.strictEqual(w.requests.length, n);
    assert.ok(w.buttons.header.every(b => b.removed), "header button removed");
  });

  await test("background check picks up quests without opening the page", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 30 })], settings: { ...ON, scanEvery: 5 } });
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at);
  });

  await test("accept lockout from Discord is respected and remembered", async () => {
    const w = makeWorld({ quests: [quest("1", { target: 30 })], settings: { ...ON, autoEnroll: true }, blockedUntil: iso(T0 + 45 * 60e3) });
    await w.clientFetchesQuests();
    await w.advance(60e3);
    assert.strictEqual(posts(w, /enroll/).length, 0);
    assert.ok(/locked for/.test(await w.cmd("status")));
    assert.ok([...w.storage.keys()].some(k => k.startsWith("blockedUntil")));
  });

  await test("/quests skip, unskip and start by name", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 600, name: "Fortnite Video" })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(20e3);
    assert.ok(/Skipping/.test(await w.cmd("skip", { quest: "fortnite" })));
    const n = posts(w, /./).length;
    await w.clientFetchesQuests();
    await w.advance(120e3);
    assert.strictEqual(posts(w, /./).length, n);
    assert.ok(/can run again/.test(await w.cmd("unskip", { quest: "1" })));
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at);
  });

  await test("a hard failure is reported, not hammered", async () => {
    const w = makeWorld({ quests: [quest("1", { enrolledAgo: 0, target: 60 })], settings: ON, inject: { "video-progress": { status: 403, body: { message: "nope" } } } });
    await w.clientFetchesQuests();
    await w.advance(10e3);
    await w.clientFetchesQuests();
    await w.advance(10e3);
    assert.strictEqual(posts(w, /./).length, 1);
    assert.ok(w.notes.some(x => x.title === "Quest failed"));
  });

  await test("turning a type on picks up quests already seen", async () => {
    const w = makeWorld({ quests: [quest("1", { task: "PLAY_ON_DESKTOP", target: 60, enrolledAgo: 0, app: "90001" })], settings: ON });
    await w.clientFetchesQuests();
    await w.advance(10e3);
    assert.strictEqual(posts(w, /./).length, 0);
    w.setting("types", ["video", "play"]);
    await w.advanceUntil(() => st(w, "1").completed_at, 3600e3);
    assert.ok(st(w, "1").completed_at);
  });

  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
})();
