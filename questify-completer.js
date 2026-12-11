// @description Completes Discord quests on desktop and mobile (video, games, activities) with a Quests panel, live button and /quests command
// @version 3.0.1
// @author port of Equicord's Questify by Etorix, adapted and extended for Sunbird
// @permissions discord http
// @enabled false

// ---------------------------------------------------------------------------
// Questify Completer for Sunbird
//
// Sunbird's bundled `questify` notifies you about quests and hides them. This
// plugin finishes them, the way Equicord's Questify does, and runs on phones
// too. It reports progress to Discord's quest API as your account.
//
// Permissions:
//   discord  quest API calls, made through the client's own session.
//   http     only for activity-achievement quests, whose progress goes to the
//            activity's own server at <app id>.discordsays.com. Nothing else
//            is fetched, and the host is checked before every request.
//
// RISK: Discord has warned and actioned accounts that complete quests with
// plugins or scripts. Nothing runs until you turn on "I understand the risk".
// ---------------------------------------------------------------------------

"use strict";

const VERSION = "3.0.1";
const TAG = "[questify-completer]";
const log = phoenix.log;
const ui = phoenix.ui;
const MOBILE = phoenix.platform === "android" || phoenix.platform === "ios";
const LOCATION = MOBILE ? 12 /* QUEST_HOME_MOBILE */ : 11 /* QUEST_HOME_DESKTOP */;
const ICON = "res://ic_mana_quests_missions";
const RUNNING_TINT = 0xff23a55a; // Discord green

const S = phoenix.settings.define({
  risk: {
    type: "notice",
    variant: "danger",
    title: "Account risk",
    description:
      "Completing quests with a plugin can get your account warned or actioned. " +
      "Nothing runs until you turn on the switch below, and it is at your own risk.",
  },
  unlocked: {
    type: "switch",
    title: "I understand the risk",
    description: "While this is off the plugin only watches.",
    default: false,
    onChange(on) { if (on) scan("settings"); else stopAll("locked"); },
  },
  autoComplete: {
    type: "switch",
    title: "Auto-complete",
    description: "Start quests as soon as they're seen. Off: only when you press Start in the Quests panel.",
    default: true,
    onChange() { reingest(); },
  },
  autoEnroll: {
    type: "switch",
    title: "Auto-accept quests",
    description: "Also accept quests you haven't. Discord locks accepting for a while after a few; the plugin waits it out.",
    default: false,
    onChange() { reingest(); },
  },
  types: {
    type: "multiselect",
    title: "Quest types",
    description:
      "Video is the reliable one. Games send heartbeats Discord may reject from a modded client. " +
      "Activity achievements briefly authorize the activity's app on your account and remove that again afterwards. " +
      "Stream quests need a real Go Live with a viewer, so they are left to you.",
    options: [
      { value: "video", label: "Video" },
      { value: "play", label: "Games (desktop and console)" },
      { value: "activity", label: "Activities" },
    ],
    default: ["video"],
    onChange() { reingest(); },
  },
  rewards: {
    type: "multiselect",
    title: "Rewards",
    description: "Only touch quests that give one of these. Pick none to allow all.",
    options: [
      { value: "4", label: "Orbs" },
      { value: "3", label: "Collectibles" },
      { value: "2", label: "In-game items" },
      { value: "1", label: "Codes" },
      { value: "5", label: "Nitro trials" },
    ],
    default: ["4", "3", "2", "1", "5"],
    onChange() { reingest(); },
  },
  videoPace: {
    type: "select",
    title: "Video pace",
    description: "Progress never passes the real time since you accepted. Catch up only speeds up quests you accepted a while ago.",
    options: [
      { value: "real", label: "Real-time" },
      { value: "catchup", label: "Catch up" },
    ],
    default: "real",
  },
  claim: {
    type: "switch",
    title: "Claim rewards",
    description: "Claim when a quest completes. If Discord wants a captcha you're told to claim it yourself.",
    default: false,
  },
  scanEvery: {
    type: "number",
    title: "Check for new quests every (minutes)",
    description: "0 only checks when you open the Quests page.",
    default: 30,
  },
  buttons: {
    type: "multiselect",
    title: "Quests button",
    description: "Where to put the button that opens the Quests panel and shows progress.",
    options: [
      { value: "serverList", label: "Server list (desktop)" },
      { value: "header", label: "Chat header" },
    ],
    default: MOBILE ? ["header"] : ["serverList"],
    onChange() { mountButtons(); },
  },
  notifications: {
    type: "switch",
    title: "Notifications",
    description: "When a quest finishes or fails.",
    default: true,
  },
  panel: { type: "button", title: "Open Quests panel", onPress() { openPanel(); } },
});

// --- Task types -----------------------------------------------------------

const KINDS = {
  WATCH_VIDEO: "video",
  WATCH_VIDEO_ON_MOBILE: "video",
  PLAY_ACTIVITY: "activity",
  ACHIEVEMENT_IN_ACTIVITY: "activity",
  PLAY_ON_DESKTOP: "play",
  PLAY_ON_XBOX: "play",
  PLAY_ON_PLAYSTATION: "play",
  STREAM_ON_DESKTOP: "stream",
};
const ORDER = [
  ...(MOBILE ? ["WATCH_VIDEO_ON_MOBILE", "WATCH_VIDEO"] : ["WATCH_VIDEO", "WATCH_VIDEO_ON_MOBILE"]),
  "PLAY_ACTIVITY", "ACHIEVEMENT_IN_ACTIVITY", "PLAY_ON_DESKTOP", "PLAY_ON_XBOX", "PLAY_ON_PLAYSTATION", "STREAM_ON_DESKTOP",
];
const KIND_LABEL = { video: "video", play: "game", activity: "activity", stream: "stream", unsupported: "?" };

// --- State ----------------------------------------------------------------

let generation = 0;   // bumped on unload / account switch; old loops see it and stop
let uid = null;       // the account requests go out as
let blockedUntil = 0; // quest-accept lockout, ms since epoch
const entries = new Map(); // quest id -> what we know and are doing
const latest = new Map();  // quest id -> newest quest object from Discord
let queue = [];
let busy = false;          // one quest at a time

// --- Helpers --------------------------------------------------------------

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const nameOf = q => q?.config?.messages?.quest_name || q?.id || "quest";
const tasksOf = q => q?.config?.task_config_v2?.tasks ?? {};
const status = q => q?.user_status ?? null;
const expiry = q => Date.parse(q?.config?.expires_at ?? "") || Infinity;
const rewardList = q => q?.config?.rewards_config?.rewards ?? [];
const rewardText = q => rewardList(q).map(r => r?.messages?.name).filter(Boolean).join(", ");
const key = k => `${k}:${uid ?? "anon"}`;
const enabled = kind => (S.types ?? []).includes(kind);
const isActive = e => e?.state === "running" || e?.state === "queued";

/** The task to drive: the first one we're allowed to, else the first one at all (for the reason). */
function pickTask(q) {
  const tasks = tasksOf(q);
  const present = ORDER.filter(n => tasks[n] && typeof tasks[n].target === "number");
  const name = present.find(n => enabled(KINDS[n])) ?? present[0];
  if (name) return { name, kind: KINDS[name], target: tasks[name].target };
  const any = Object.keys(tasks)[0];
  return any ? { name: any, kind: "unsupported", target: tasks[any]?.target ?? 0 } : null;
}

/** Discord moved app ids from config.application to each task. Read the task first. */
function appIdFor(q, taskName) {
  const id = tasksOf(q)[taskName]?.applications?.[0]?.id ?? q?.config?.application?.id;
  return id != null ? String(id) : null;
}

function progressOf(us, taskName) {
  const v = us?.progress?.[taskName]?.value;
  return typeof v === "number" ? v : 0;
}

function fmt(sec) {
  sec = Math.max(0, Math.round(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), s = sec % 60;
  if (m < 60) return s ? `${m}m ${s}s` : `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

const pct = e => (e.target > 0 ? Math.min(100, Math.floor((e.done / e.target) * 100)) : 0);

function bar(e, width = 10) {
  const n = Math.round((pct(e) / 100) * width);
  return "█".repeat(n) + "░".repeat(width - n) + ` ${pct(e)}%`;
}

function ignored() { return phoenix.storage.get(key("ignored")) ?? []; }
function setIgnored(list) { phoenix.storage.set(key("ignored"), list); }
function stats() { return phoenix.storage.get(key("stats")) ?? { completed: 0, claimed: 0 }; }
function bump(field) { const s = stats(); s[field] = (s[field] ?? 0) + 1; phoenix.storage.set(key("stats"), s); }

function say(title, body) {
  if (!S.notifications) return;
  try { ui.notify({ title, body, durationMs: 6000, onPress: openPanel }); }
  catch { ui.toast(body ? `${title}: ${body}` : title); }
}

// --- Cancellation-aware sleep and requests ----------------------------------

class Stopped extends Error {}

function live(e) {
  return !e.cancelled && e.gen === generation && e.uid === uid && S.unlocked;
}

async function nap(ms, e) {
  while (ms > 0) {
    if (e && !live(e)) throw new Stopped();
    const slice = Math.min(ms, 2000);
    await phoenix.sleep(slice);
    ms -= slice;
  }
  if (e && !live(e)) throw new Stopped();
}

class HttpError extends Error {
  constructor(status, body, where) {
    super(body?.message ? `${body.message} (HTTP ${status})` : `HTTP ${status}${where ? ` from ${where}` : ""}`);
    this.status = status;
    this.body = body;
  }
}

/**
 * A Discord API call with retries. 429s wait out `retry_after`; 5xx and network
 * errors back off; other 4xx fail at once (retrying a 400 only looks worse).
 */
async function api(method, path, body, e, { attempts = 5, onRateLimit } = {}) {
  let delay = 2000;
  for (let i = 1; ; i++) {
    if (e && !live(e)) throw new Stopped();
    let res;
    try {
      res = method === "GET" ? await phoenix.discord.get(path)
        : method === "DELETE" ? await phoenix.discord.delete(path)
        : await phoenix.discord.post(path, body ?? {});
    } catch (err) {
      if (i >= attempts) throw err;
      log.warn(TAG, `network error on ${path}, retry ${i}/${attempts - 1}`, String(err));
      await nap(delay + rand(0, 1000), e);
      delay = Math.min(delay * 2, 60000);
      continue;
    }
    let json = null;
    try { json = res.json(); } catch { /* empty body */ }
    if (res.ok) return json ?? {};
    if (res.status === 429) {
      const wait = Math.max(1, Number(json?.retry_after) || 5);
      onRateLimit?.(wait);
      if (i >= attempts || wait > 600) throw new HttpError(429, json);
      log.warn(TAG, `rate-limited on ${path}, waiting ${fmt(wait)}`);
      await nap(wait * 1000 + rand(250, 1500), e);
      continue;
    }
    if (res.status >= 500 && i < attempts) {
      await nap(delay + rand(0, 1000), e);
      delay = Math.min(delay * 2, 60000);
      continue;
    }
    throw new HttpError(res.status, json);
  }
}
const post = (path, body, e, opts) => api("POST", path, body, e, opts);

// --- Quest endpoints --------------------------------------------------------

const traffic = q => ({
  traffic_metadata_raw: q.traffic_metadata_raw ?? null,
  traffic_metadata_sealed: q.traffic_metadata_sealed ?? null,
});

async function enroll(q, e) {
  const us = await post(`/quests/${q.id}/enroll`, { location: LOCATION, is_targeted: false, metadata_sealed: null, ...traffic(q) }, e, {
    attempts: 1,
    onRateLimit: wait => setBlocked(Date.now() + wait * 1000),
  });
  return us?.enrolled_at ? us : (us?.user_status ?? us);
}

async function claim(q, e) {
  const platform = q?.config?.rewards_config?.platforms?.[0] ?? 0;
  try {
    const body = { platform, location: LOCATION, is_targeted: false, metadata_raw: null, metadata_sealed: null, ...traffic(q) };
    const us = await post(`/quests/${q.id}/claim-reward`, body, e, { attempts: 2 });
    latest.set(q.id, { ...q, user_status: { ...(status(q) ?? {}), ...(us?.claimed_at ? us : {}), claimed_at: us?.claimed_at ?? new Date(Date.now()).toISOString() } });
    bump("claimed");
    log.info(TAG, `claimed "${nameOf(q)}"`);
    return true;
  } catch (err) {
    if (err instanceof Stopped) throw err;
    const captcha = err?.body?.captcha_key || err?.body?.captcha_sitekey;
    log.warn(TAG, `couldn't claim "${nameOf(q)}"`, captcha ? "(captcha)" : err?.message);
    say("Claim it yourself", `${nameOf(q)}${captcha ? " needs a captcha" : ""}`);
    return false;
  } finally {
    refreshButtons();
  }
}

function setBlocked(at) {
  blockedUntil = Math.max(blockedUntil, at);
  phoenix.storage.set(key("blockedUntil"), blockedUntil);
  log.warn(TAG, `quest accepting locked for ${fmt((blockedUntil - Date.now()) / 1000)}`);
}

// --- Runners ----------------------------------------------------------------

// Video: the reported position never passes the real time since you accepted,
// plus a few seconds, which is what Discord can check.
async function runVideo(q, e) {
  const enrolledAt = Date.parse(status(q)?.enrolled_at ?? "") || Date.now();
  const LOOKAHEAD = 8;
  let done = e.done;
  let completed = false;

  while (!completed && done < e.target) {
    const cap = (Date.now() - enrolledAt) / 1000 + LOOKAHEAD;
    const catchup = S.videoPace === "catchup";
    const step = catchup ? Math.min(45, Math.max(7, cap - done)) : 7;
    const next = Math.min(e.target, done + step, cap);
    if (next - done >= 1 || next >= e.target) {
      const us = await post(`/quests/${q.id}/video-progress`, { timestamp: next + (next < e.target ? Math.random() : 0) }, e);
      done = next;
      e.done = done;
      completed = !!us?.completed_at;
      refreshButtons();
      if (completed) break;
    }
    const pause = catchup && cap - done > 7 ? rand(2500, 4500) : rand(6000, 8500);
    e.eta = catchup && cap - done > 7 ? (e.target - done) / 10 : e.target - done;
    await nap(pause, e);
  }
  if (!completed) await post(`/quests/${q.id}/video-progress`, { timestamp: e.target }, e);
  e.done = e.target;
}

// Games and PLAY_ACTIVITY: Discord adds up the time between heartbeats, so keep
// a steady ~20s rhythm, then send a terminal heartbeat.
async function runHeartbeat(q, e, extra) {
  let us = status(q);
  while (!us?.completed_at) {
    const r = await post(`/quests/${q.id}/heartbeat`, { ...extra, terminal: false }, e);
    us = r?.user_status ?? r ?? us;
    e.done = Math.max(e.done, progressOf(us, e.task));
    e.eta = Math.max(0, e.target - e.done);
    refreshButtons();
    if (us?.completed_at || e.done >= e.target) break;
    await nap(rand(18000, 24000), e);
  }
  await post(`/quests/${q.id}/heartbeat`, { ...extra, terminal: true }, e);
  e.done = e.target;
}

// PLAY_ACTIVITY heartbeats are anchored to a channel you're really in: one of
// your DMs, the way the widely used console script does it.
async function activityStreamKey(e) {
  const channels = await api("GET", "/users/@me/channels", null, e, { attempts: 3 });
  const dm = Array.isArray(channels) ? channels.find(c => c?.id && (c.type === 1 || c.type === 3)) : null;
  if (!dm) throw new Error("needs at least one DM to anchor the activity");
  return `call:${dm.id}:1`;
}

const SNOWFLAKE = /^[1-9]\d{4,19}$/;

/** POST to the activity's own server. Only <numeric id>.discordsays.com/.proxy/acf/*. */
async function discordSays(appId, path, body, headers) {
  if (!SNOWFLAKE.test(appId) || !/^\/\.proxy\/acf\/[a-z/]+$/.test(path)) throw new Error("refusing an unexpected activity URL");
  const url = `https://${appId}.discordsays.com${path}`;
  const res = await phoenix.fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });
  let json = null;
  try { json = res.json(); } catch { /* not json */ }
  if (res.status >= 300) throw new HttpError(res.status, json, "the activity");
  return json ?? {};
}

async function listGrants() {
  const grants = await api("GET", "/oauth2/tokens", null, null, { attempts: 3 });
  if (!Array.isArray(grants)) throw new Error("couldn't read your authorized apps");
  return grants;
}

// ACHIEVEMENT_IN_ACTIVITY: Discord lets the activity's own server report the
// progress, so authorize as the activity would, report the target there, then
// remove the authorization again unless you'd already authorized that app.
async function runAchievement(q, e) {
  const appId = appIdFor(q, e.task);
  if (!appId || !SNOWFLAKE.test(appId)) throw new Error("quest has no activity app id");

  // Snapshot first: without it we couldn't tell our grant from yours, so don't start.
  const before = new Set((await listGrants()).filter(g => String(g?.application?.id) === appId).map(g => g.id));
  if (!live(e)) throw new Stopped();
  const owner = uid;

  try {
    const scope = encodeURIComponent("identify applications.entitlements");
    const auth = await post(`/oauth2/authorize?client_id=${appId}&response_type=code&scope=${scope}&state=`, { authorize: true }, e, { attempts: 2 });
    const code = /[?&]code=([^&#]+)/.exec(String(auth?.location ?? ""))?.[1];
    if (!code) throw new Error("Discord didn't hand out an authorization code");
    e.done = Math.max(e.done, e.target * 0.25);
    refreshButtons();

    let ticket = null;
    try {
      const t = await post(`/applications/${appId}/proxy-tickets`, {}, e, { attempts: 2 });
      ticket = typeof t?.ticket === "string" ? t.ticket : null;
    } catch (err) {
      if (err instanceof Stopped) throw err;
      if (err?.status === 403 && err?.body?.code === 50165) throw new Error("the activity is age-gated or delisted");
      log.warn(TAG, `no proxy ticket for ${appId}, trying without`, err?.message);
    }

    const referer = ticket
      ? `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=${MOBILE ? "mobile" : "desktop"}&discord_proxy_ticket=${encodeURIComponent(ticket)}`
      : null;
    const headers = token => ({ "X-Auth-Token": token, "X-Discord-Quest-ID": q.id, ...(referer ? { Referer: referer } : {}) });

    if (!live(e)) throw new Stopped();
    const session = await discordSays(appId, "/.proxy/acf/authorize", { code: decodeURIComponent(code) }, headers(""));
    if (typeof session?.token !== "string") throw new Error("the activity didn't accept the authorization");
    e.done = Math.max(e.done, e.target * 0.6);
    refreshButtons();

    if (!live(e)) throw new Stopped();
    const result = await discordSays(appId, "/.proxy/acf/quest/progress", { progress: e.target, quest_id: q.id }, headers(session.token));
    if (result?.status !== "ok") throw new Error(`the activity said ${JSON.stringify(result).slice(0, 80)}`);
    e.done = e.target;
  } finally {
    // Still runs after Stop, but never once another account is in front.
    if (uid === owner) {
      try {
        const ours = (await listGrants()).filter(g => String(g?.application?.id) === appId && !before.has(g.id));
        for (const g of ours) {
          if (uid !== owner) break;
          await api("DELETE", `/oauth2/tokens/${g.id}`, null, null, { attempts: 3 });
          log.info(TAG, `removed the temporary authorization for app ${appId}`);
        }
      } catch (err) {
        log.error(TAG, `couldn't remove the authorization for app ${appId}; remove it in Settings → Authorized Apps`, err?.message);
        say("Remove an authorized app", `Couldn't clean up after ${nameOf(q)}. Check Settings → Authorized Apps.`);
      }
    }
  }
}

async function run(e) {
  let q = latest.get(e.id);
  busy = true;
  e.state = "running";
  e.error = null;
  e.startedAt = Date.now();
  refreshButtons();
  try {
    if (!status(q)?.enrolled_at) {
      if (Date.now() < blockedUntil) {
        e.state = "waiting";
        e.error = `accepting quests is locked for ${fmt((blockedUntil - Date.now()) / 1000)}`;
        return;
      }
      log.info(TAG, `accepting "${e.name}"`);
      const us = await enroll(q, e);
      if (!us?.enrolled_at) throw new Error("accepting didn't stick");
      q = { ...q, user_status: us };
      latest.set(q.id, q);
    }

    log.info(TAG, `starting "${e.name}" via ${e.task}, ${e.done}/${e.target}`);
    if (e.kind === "video") await runVideo(q, e);
    else if (e.kind === "play") {
      const appId = appIdFor(q, e.task);
      await runHeartbeat(q, e, appId ? { application_id: appId } : {});
    } else if (e.task === "ACHIEVEMENT_IN_ACTIVITY") await runAchievement(q, e);
    else await runHeartbeat(q, e, { stream_key: await activityStreamKey(e) });

    e.state = "done";
    e.finishedAt = Date.now();
    latest.set(q.id, { ...q, user_status: { ...(status(q) ?? {}), completed_at: new Date(Date.now()).toISOString() } });
    bump("completed");
    log.info(TAG, `finished "${e.name}"`);
    const reward = rewardText(q);
    say("Quest completed", reward ? `${e.name} → ${reward}` : e.name);
    if (S.claim) await claim(latest.get(q.id), e);
  } catch (err) {
    if (err instanceof Stopped) {
      if (e.state === "running") e.state = "stopped";
    } else {
      e.state = "failed";
      e.failedAt = Date.now();
      e.error = err?.message ?? String(err);
      log.error(TAG, `"${e.name}" failed:`, e.error);
      say("Quest failed", `${e.name}: ${e.error}`);
    }
  } finally {
    busy = false;
    refreshButtons(true);
    pump();
  }
}

// --- Queue ------------------------------------------------------------------

function pump() {
  if (!S.unlocked || busy) return;
  queue = queue.filter(id => entries.get(id)?.state === "queued");
  queue.sort((a, b) => expiry(latest.get(a)) - expiry(latest.get(b)));
  const id = queue.shift();
  if (id) run(entries.get(id));
}

function rewardAllowed(q) {
  const allow = S.rewards;
  if (!allow?.length) return true;
  const types = rewardList(q).map(r => String(r?.type));
  return types.length === 0 || types.some(t => allow.includes(t));
}

/** Why a quest won't run, or null. `manual` is a Start press: it may accept the quest. */
function skipReason(q, picked, manual) {
  const us = status(q);
  if (us?.claimed_at) return "claimed";
  if (us?.completed_at) return "completed";
  if (expiry(q) < Date.now()) return "expired";
  if (ignored().includes(q.id)) return "skipped";
  if (!picked || picked.kind === "unsupported") return `not supported (${picked?.name ?? "no task"})`;
  if (picked.kind === "stream") return "needs a real Go Live with a viewer";
  if (!enabled(picked.kind)) return `${KIND_LABEL[picked.kind]} quests are off`;
  if (!manual && !rewardAllowed(q)) return "reward filtered";
  if (!us?.enrolled_at && !S.autoEnroll && !manual) return "not accepted";
  return null;
}

const RETRY_FAILED_AFTER = 60 * 60 * 1000;

/** Takes quests from Discord and queues what should run. */
function ingest(quests, { manual = false } = {}) {
  if (!Array.isArray(quests)) return;
  for (const q of quests) {
    if (!q?.id) continue;
    latest.set(q.id, q);
    const prev = entries.get(q.id);
    if (isActive(prev)) continue;

    // We finished it but Discord still doesn't count it: say so instead of looping.
    if (prev?.state === "done" && !status(q)?.completed_at && !manual) {
      if (Date.now() - (prev.finishedAt ?? 0) > 60000) { prev.state = "failed"; prev.failedAt = Date.now(); prev.error = "Discord didn't count it"; }
      continue;
    }
    if (prev?.state === "failed" && !manual && Date.now() - (prev.failedAt ?? 0) < RETRY_FAILED_AFTER) {
      prev.done = Math.max(prev.done, progressOf(status(q), prev.task));
      continue;
    }

    const picked = pickTask(q);
    const reason = skipReason(q, picked, manual);
    const finished = reason === "completed" || reason === "claimed";
    const e = {
      id: q.id,
      name: nameOf(q),
      kind: picked?.kind ?? "unsupported",
      task: picked?.name ?? "?",
      target: picked?.target ?? 0,
      done: finished ? picked?.target ?? 0 : progressOf(status(q), picked?.name),
      eta: null,
      gen: generation,
      uid,
      cancelled: false,
      state: finished ? "completed" : reason ? "skipped" : "queued",
      error: finished ? null : reason,
      claimTried: prev?.claimTried ?? false,
    };
    entries.set(q.id, e);

    if (reason === "completed" && S.unlocked && S.claim && !e.claimTried) {
      e.claimTried = true;
      claim(q, e).catch(() => {});
      continue;
    }
    if (!reason && S.unlocked && (S.autoComplete || manual)) queue.push(q.id);
    else if (!reason) { e.state = "skipped"; e.error = S.unlocked ? "waiting for Start" : "locked"; }
  }
  pump();
  refreshButtons(true);
}

function reingest() { if (latest.size) ingest([...latest.values()]); }

async function scan(source, manual = false) {
  if (!S.unlocked) return false;
  try {
    const res = await phoenix.discord.get("/quests/@me");
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = res.json();
    readBlock(data);
    ingest(data?.quests, { manual });
    log.info(TAG, `scan (${source}): ${data?.quests?.length ?? 0} quests`);
    return true;
  } catch (err) {
    log.warn(TAG, `scan (${source}) failed:`, err?.message ?? String(err));
    return false;
  }
}

function readBlock(data) {
  const until = Date.parse(data?.quest_enrollment_blocked_until ?? "");
  if (until && until > Date.now()) setBlocked(until);
}

/** Marks it stopped right away (so the panel shows it); its loop exits at the next check. */
function stop(e, why) {
  if (!isActive(e)) return;
  e.cancelled = true;
  e.state = "stopped";
  if (why) e.error = why;
}

function stopAll(why) {
  for (const e of entries.values()) stop(e);
  queue = [];
  log.info(TAG, `stopped everything (${why})`);
  refreshButtons(true);
}

/** A Start press: run this quest now even with auto-complete off. */
function start(id) {
  if (!S.unlocked) { ui.toast("Turn on “I understand the risk” first"); return; }
  const q = latest.get(id);
  if (!q) return;
  if (ignored().includes(id)) setIgnored(ignored().filter(x => x !== id));
  ingest([q], { manual: true });
  const e = entries.get(id);
  if (e?.state === "skipped") ui.toast(`${e.name}: ${e.error}`);
}

function skip(id) {
  const list = ignored();
  if (!list.includes(id)) setIgnored([...list, id]);
  const e = entries.get(id);
  if (e) { stop(e); e.state = "skipped"; e.error = "skipped"; }
  refreshButtons(true);
}

function unskip(id) {
  setIgnored(ignored().filter(x => x !== id));
  if (latest.has(id)) ingest([latest.get(id)]);
}

// --- Buttons ----------------------------------------------------------------

let mounted = { serverList: null, header: null };
let lastLabel = "";
let lastPaint = 0;

function current() { return [...entries.values()].find(e => e.state === "running"); }

function buttonLabel() {
  if (!S.unlocked) return "Quests";
  const r = current();
  const queued = [...entries.values()].filter(e => e.state === "queued").length;
  if (r) return `Quests · ${pct(r)}%${queued ? ` +${queued}` : ""}`;
  const unclaimed = [...latest.values()].filter(q => status(q)?.completed_at && !status(q)?.claimed_at).length;
  if (unclaimed) return `Quests · ${unclaimed} to claim`;
  return "Quests";
}

/** Repaints labels and tint, at most every 2s unless forced. */
function refreshButtons(force = false) {
  const now = Date.now();
  if (!force && now - lastPaint < 2000) return;
  lastPaint = now;
  const label = buttonLabel();
  const running = !!current();
  try {
    if (label !== lastLabel) mounted.serverList?.update({ label });
    mounted.header?.update({ label, tint: running ? RUNNING_TINT : null });
  } catch { /* button gone */ }
  lastLabel = label;
}

function mountButtons() {
  for (const k of Object.keys(mounted)) { try { mounted[k]?.(); } catch {} mounted[k] = null; }
  lastLabel = "";
  const want = S.buttons ?? [];
  try {
    if (want.includes("serverList") && ui.addServerListButton) {
      mounted.serverList = ui.addServerListButton({ label: buttonLabel(), onPress: openPanel }) ?? null;
    }
  } catch (err) { log.warn(TAG, "no server list button on this build", String(err)); }
  try {
    if (want.includes("header")) {
      mounted.header = ui.addHeaderButton({ icon: ICON, label: buttonLabel(), onPress: () => openPanel() });
    }
  } catch (err) { log.warn(TAG, "no header button on this build", String(err)); }
  refreshButtons(true);
}

// --- Quests panel -----------------------------------------------------------

const STATE_ICON = { running: "▶️", queued: "⏳", waiting: "⏸️", done: "✅", completed: "✅", failed: "❌", stopped: "⏹️", skipped: "➖" };
const STATE_RANK = { running: 0, queued: 1, waiting: 2, failed: 3, stopped: 4, skipped: 5, done: 6, completed: 7 };

function headline() {
  const st = stats();
  const mode = !S.unlocked ? "Locked: turn on “I understand the risk” in the plugin's settings"
    : S.autoComplete ? "Auto-complete on" : "Manual: press Start on a quest";
  const lines = [mode, `${st.completed ?? 0} completed, ${st.claimed ?? 0} claimed`];
  if (Date.now() < blockedUntil) lines.push(`Accepting quests is locked for ${fmt((blockedUntil - Date.now()) / 1000)}`);
  return lines.join("\n");
}

function detail(e) {
  const q = latest.get(e.id);
  const parts = [KIND_LABEL[e.kind] ?? e.kind];
  if (e.state === "running") parts.push(bar(e), e.eta != null ? `~${fmt(e.eta)} left` : "");
  else if (e.state === "queued") parts.push("queued");
  else if (e.state === "completed" || e.state === "done") parts.push(status(q)?.claimed_at ? "claimed" : "ready to claim");
  else if (e.target) parts.push(`${pct(e)}%`);
  if (e.error && !["done", "completed"].includes(e.state)) parts.push(e.error);
  const reward = rewardText(q);
  return parts.filter(Boolean).join(" · ") + (reward ? `\n${reward}` : "");
}

function questButtons(e) {
  const q = latest.get(e.id);
  const act = fn => () => { fn(); reopen(); };
  const b = [];
  if (isActive(e)) b.push({ label: "Stop", onPress: act(() => { stop(e, "stopped"); refreshButtons(true); }) });
  else if (e.state === "completed" || e.state === "done") {
    if (!status(q)?.claimed_at) b.push({ label: "Claim", onPress: act(() => claim(q, { gen: generation, uid, cancelled: false }).then(reopenIfOpen)) });
  } else if (e.error !== "skipped") {
    b.push({ label: e.state === "failed" ? "Retry" : "Start", onPress: act(() => start(e.id)) });
  }
  if (!["completed", "done"].includes(e.state)) {
    if (ignored().includes(e.id)) b.push({ label: "Unskip", onPress: act(() => unskip(e.id)) });
    else b.push({ label: "Skip", danger: true, onPress: act(() => skip(e.id)) });
  }
  return b;
}

let page = null;

function sections() {
  const list = [...entries.values()].sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9) || expiry(latest.get(a.id)) - expiry(latest.get(b.id)));
  const out = [{ type: "text", title: "Questify Completer", text: headline() }];
  out.push({
    type: "buttons",
    buttons: [
      { label: "Check for quests", onPress: () => scan("panel", false).then(reopen) },
      ...(list.some(isActive) ? [{ label: "Stop all", danger: true, onPress: () => { stopAll("panel"); reopen(); } }] : []),
    ],
  });
  if (!list.length) out.push({ type: "text", text: "No quests seen yet. Open Discord's Quests page or press Check for quests." });
  const finished = [];
  for (const e of list) {
    const buttons = questButtons(e);
    if (!buttons.length) { finished.push(e.name); continue; }
    out.push({ type: "text", title: `${STATE_ICON[e.state] ?? ""} ${e.name}`, text: detail(e) });
    out.push({ type: "buttons", buttons });
  }
  if (finished.length) out.push({ type: "text", title: "Done", text: finished.join("\n") });
  return out;
}

function openPanel() {
  try { page?.close(); } catch {}
  try {
    page = ui.openPage({ title: "Quests", sections: sections() });
  } catch (err) {
    log.warn(TAG, "openPage unavailable, showing a sheet", String(err));
    ui.showSheet({ title: "Quests", text: statusText() });
  }
}
function reopen() { openPanel(); }
function reopenIfOpen() { if (page) openPanel(); }

// --- /quests ----------------------------------------------------------------

function statusText() {
  const list = [...entries.values()].sort((a, b) => (STATE_RANK[a.state] ?? 9) - (STATE_RANK[b.state] ?? 9));
  const lines = [`**Questify Completer**\n-# ${headline().replace(/\n/g, " · ")}`];
  if (!list.length) lines.push("No quests seen yet. Open the Quests page or run `/quests run`.");
  for (const e of list) {
    let line = `${STATE_ICON[e.state] ?? "•"} **${e.name}**`;
    if (isActive(e) || e.state === "stopped" || e.state === "failed") {
      line += `  \`${bar(e)}\``;
      if (e.state === "running" && e.eta != null) line += ` ~${fmt(e.eta)} left`;
    }
    if (e.error && !["done", "completed"].includes(e.state)) line += `\n-# ${e.error}`;
    lines.push(line);
  }
  return lines.join("\n");
}

function findQuest(text, pool) {
  const t = String(text ?? "").trim().toLowerCase();
  if (!t) return null;
  return pool.find(q => q.id === t) ?? pool.find(q => nameOf(q).toLowerCase() === t) ?? pool.find(q => nameOf(q).toLowerCase().includes(t)) ?? null;
}

const suggest = pool => typed => {
  const t = String(typed ?? "").toLowerCase();
  return pool().filter(q => nameOf(q).toLowerCase().includes(t)).slice(0, 25).map(q => ({ name: nameOf(q).slice(0, 100), value: q.id }));
};
const questOption = pool => [{ name: "quest", description: "Quest name", required: true, autocomplete: suggest(pool) }];

phoenix.commands.register({
  name: "quests",
  description: "Questify Completer",
  icon: ICON,
  subcommands: [
    { name: "panel", description: "Open the Quests panel" },
    { name: "status", description: "Show quests and their progress here" },
    { name: "run", description: "Check for quests and start now" },
    { name: "stop", description: "Stop everything" },
    { name: "start", description: "Start one quest now", options: questOption(() => [...latest.values()]) },
    { name: "skip", description: "Never auto-complete this quest", options: questOption(() => [...latest.values()]) },
    { name: "unskip", description: "Allow a skipped quest again", options: questOption(() => ignored().map(id => latest.get(id) ?? { id })) },
  ],
  async execute(args, ctx) {
    const words = String(args ?? "").trim().split(/\s+/);
    const sub = ctx.subcommand?.[0] ?? words[0] ?? "status";
    const arg = ctx.options?.quest ?? words.slice(1).join(" ");
    const all = [...latest.values()];
    switch (sub) {
      case "panel": openPanel(); return;
      case "run": {
        if (!S.unlocked) return void ctx.reply("Locked. Turn on “I understand the risk” in the plugin's settings first.");
        const ok = await scan("command", true);
        return void ctx.reply(ok ? statusText() : "Couldn't reach Discord's quest list. Open the Quests page once, then try again.");
      }
      case "stop": stopAll("command"); return void ctx.reply("Stopped. `/quests run` starts again.");
      case "start": {
        const q = findQuest(arg, all);
        if (!q) return void ctx.reply(`No quest matches “${arg}”.`);
        start(q.id);
        const e = entries.get(q.id);
        return void ctx.reply(isActive(e) ? `Starting **${nameOf(q)}**.` : `**${nameOf(q)}**: ${e?.error ?? "can't start"}`);
      }
      case "skip": {
        const q = findQuest(arg, all);
        if (!q) return void ctx.reply(`No quest matches “${arg}”.`);
        skip(q.id);
        return void ctx.reply(`Skipping **${nameOf(q)}**.`);
      }
      case "unskip": {
        const q = findQuest(arg, ignored().map(id => latest.get(id) ?? { id }));
        if (!q) return void ctx.reply(`No skipped quest matches “${arg}”.`);
        unskip(q.id);
        return void ctx.reply(`**${nameOf(q)}** can run again.`);
      }
      default: return void ctx.reply(statusText());
    }
  },
});

// --- Wiring -----------------------------------------------------------------

phoenix.discord.onResponse({ method: "GET", pathPrefix: "/quests/@me" }, res => {
  if (res.status < 200 || res.status >= 300) return;
  const data = res.json();
  if (!data) return;
  readBlock(data);
  if (Array.isArray(data.quests)) ingest(data.quests);
});

function resetForAccount(newUid) {
  generation++;
  stopAll("account switch");
  entries.clear();
  latest.clear();
  busy = false;
  uid = newUid;
  blockedUntil = Number(phoenix.storage.get(key("blockedUntil"))) || 0;
  refreshButtons(true);
}

try {
  phoenix.onAccountSwitch(id => {
    if (String(id) === uid) return;
    resetForAccount(String(id));
    background(generation);
    scan("account switch");
  });
} catch { /* mobile: one account at a time */ }

phoenix.onUnload(() => {
  generation++;
  stopAll("unload");
  for (const k of Object.keys(mounted)) { try { mounted[k]?.(); } catch {} }
  try { page?.close(); } catch {}
});

async function background(gen) {
  await phoenix.sleep(20000); // let the client make its own first request
  while (gen === generation) {
    const mins = Number(S.scanEvery) || 0;
    if (mins > 0 && S.unlocked) await scan("background");
    let wait = Math.max(1, mins > 0 ? mins : 5) * 60000;
    while (wait > 0 && gen === generation) {
      const slice = Math.min(wait, 60000);
      await phoenix.sleep(slice);
      wait -= slice;
    }
  }
}

mountButtons();

(async () => {
  try {
    const me = await phoenix.discord.me();
    const id = me?.id ? String(me.id) : null;
    if (id && uid === null) {
      uid = id;
      for (const e of entries.values()) e.uid = id;
    } else if (id && id !== uid) {
      resetForAccount(id);
    }
  } catch { /* not signed in yet */ }
  blockedUntil = Math.max(blockedUntil, Number(phoenix.storage.get(key("blockedUntil"))) || 0);
  log.info(TAG, `loaded v${VERSION} on ${phoenix.platform}`);
  background(generation);
})();
