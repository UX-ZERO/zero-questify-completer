// @description Completes Discord quests on desktop and mobile (video, games, activities) with a Quests board, Orb totals and ETAs
// @version 3.1.2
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

const VERSION = "3.1.2";
const TAG = "[questify-completer]";
const log = phoenix.log;
const ui = phoenix.ui;
const MOBILE = phoenix.platform === "android" || phoenix.platform === "ios";
const LOCATION = MOBILE ? 12 /* QUEST_HOME_MOBILE */ : 11 /* QUEST_HOME_DESKTOP */;
const ICON = "res://ic_mana_quests_missions";
const TINT_RUNNING = 0xff23a55a; // green
const TINT_CLAIM = 0xfff0b232;   // gold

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
    onChange(on) { if (on) { resume(); scan("settings"); } else stopAll("locked"); },
  },
  autoComplete: {
    type: "switch",
    title: "Auto-complete",
    description: "Start quests as soon as they're seen. Off: only when you press Start on the Quests board.",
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
      "Video is the reliable one. Games usually only count on Discord for Windows; elsewhere Discord ignores the heartbeats, and the plugin stops after 3 minutes and tells you. " +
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
    description: "Only auto-complete quests that give one of these. Pick none to allow all.",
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
    title: "Claim rewards automatically",
    description: "Claim when a quest completes. If Discord wants a captcha you're told to claim it yourself.",
    default: false,
  },
  scanEvery: {
    type: "number",
    title: "Check for new quests every (minutes)",
    description: "0 only checks when you open Discord's Quests page.",
    default: 30,
  },
  headerButton: {
    type: "switch",
    title: "Quests button in the chat header",
    description: "Opens the Quests board. Green while a quest runs, gold when there's something to claim.",
    default: true,
    onChange() { mountButton(); },
  },
  nowPlaying: {
    type: "switch",
    title: "Now-playing panel (desktop)",
    description: "While a quest runs, shows it with a progress bar above your account. Gone when nothing runs.",
    default: true,
    onChange() { paintNowPlaying(true); },
  },
  notifications: {
    type: "switch",
    title: "Notifications",
    description: "When a quest finishes or fails. Tapping one opens the Quests board.",
    default: true,
  },
  board: { type: "button", title: "Open Quests board", onPress() { openBoard(); } },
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
const KIND_LABEL = { video: "🎬 Video", play: "🎮 Game", activity: "🕹️ Activity", stream: "📡 Stream", unsupported: "❓ Other" };
const TYPE_SETTING = { video: "Video", play: "Games", activity: "Activities" };

// --- State ----------------------------------------------------------------

let generation = 0;   // bumped on unload / account switch; old loops see it and stop
let uid = null;       // the account requests go out as
let boosted = false;  // Nitro accounts get Discord's premium Orb payout
let blockedUntil = 0; // quest-accept lockout, ms since epoch
const entries = new Map(); // quest id -> what we know and are doing
const latest = new Map();  // quest id -> newest quest object from Discord
let queue = [];
let busy = false;          // one quest at a time
let halted = null;         // why automation stopped itself (a 401), until you press Start/Refresh
let lastScan = 0;          // when our own /quests/@me last answered
let rescanning = false;

/**
 * A 401 means Discord rejected the session for that request. Other quest
 * plugins have logged people out by carrying on after one, so stop everything,
 * say why, and wait for a deliberate Start, Refresh or re-unlock.
 */
function haltForAuth(path) {
  if (halted) return;
  halted = "Stopped after Discord answered 401 (unauthorized). Press Refresh or Start to try again.";
  log.error(TAG, `401 on ${path}; halting all quest automation`);
  stopAll("401");
  say("Quest automation stopped", "Discord answered 401 (unauthorized). Nothing more is sent until you press Refresh or Start.");
}

function resume() { if (halted) { halted = null; log.info(TAG, "resumed after a 401 halt"); } }

// --- Helpers --------------------------------------------------------------

const rand = (lo, hi) => lo + Math.random() * (hi - lo);
const nameOf = q => q?.config?.messages?.quest_name || q?.id || "quest";
const tasksOf = q => q?.config?.task_config_v2?.tasks ?? {};
const status = q => q?.user_status ?? null;
const expiry = q => Date.parse(q?.config?.expires_at ?? "") || Infinity;
const rewardList = q => q?.config?.rewards_config?.rewards ?? [];
const key = k => `${k}:${uid ?? "anon"}`;
const enabled = kind => (S.types ?? []).includes(kind);
const isActive = e => e?.state === "running" || e?.state === "queued";
const num = n => String(Math.round(n)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Orbs a quest pays this account: summed over every reward entry, the boosted figure for Nitro. */
function orbsOf(q) {
  let total = 0;
  for (const r of rewardList(q)) {
    const base = Number(r?.orb_quantity) || 0;
    const premium = Number(r?.premium_orb_quantity) || 0;
    let n = boosted && premium ? premium : base;
    if (!n && Number(r?.type) === 4) n = Number(/([\d][\d,]*)\s*orbs?/i.exec(r?.messages?.name ?? "")?.[1]?.replace(/,/g, "")) || 0;
    total += n;
  }
  return total;
}

/** "🔮 700 Orbs", or the first non-Orb reward's name. */
function rewardLine(q) {
  const orbs = orbsOf(q);
  if (orbs) return `🔮 ${num(orbs)} Orbs`;
  const other = rewardList(q).map(r => r?.messages?.name).find(Boolean);
  return other ? `🎁 ${other}` : "";
}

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
  if (m < 60) return s && m < 2 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return h % 24 && h < 72 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${Math.floor(h / 24)}d`;
}
const clock = sec => `${Math.floor(Math.max(0, sec) / 60)}:${String(Math.floor(Math.max(0, sec) % 60)).padStart(2, "0")}`;
const pct = e => (e.target > 0 ? Math.min(100, Math.floor((e.done / e.target) * 100)) : 0);
const bar = (e, width = 12) => { const n = Math.round((pct(e) / 100) * width); return "▰".repeat(n) + "▱".repeat(width - n); };

function ignored() { return phoenix.storage.get(key("ignored")) ?? []; }
function setIgnored(list) { phoenix.storage.set(key("ignored"), list); }
function stats() { return phoenix.storage.get(key("stats")) ?? { completed: 0, claimed: 0, orbs: 0 }; }
function bump(field, by = 1) { const s = stats(); s[field] = (s[field] ?? 0) + by; phoenix.storage.set(key("stats"), s); }

function say(title, body) {
  if (!S.notifications) return;
  try { ui.notify({ title, body, durationMs: 6000, onPress: openBoard }); }
  catch { ui.toast(body ? `${title}: ${body}` : title); }
}

// --- Cancellation-aware sleep and requests ----------------------------------

class Stopped extends Error {}
/** A failure retrying won't fix. */
class Permanent extends Error {}

function live(e) {
  return !e.cancelled && e.gen === generation && e.uid === uid && S.unlocked;
}

/**
 * Whose quest data this is. Desktop keeps every signed-in account's client
 * connected, and they all share one transport, so a quest list or progress
 * reply can belong to an account that isn't in front. Discord stamps each
 * user status with its user_id: "mine" when every stamp is ours, "other" when
 * any isn't, "unknown" when nothing says (no quest has a status yet).
 */
function ownerOf(statuses) {
  if (uid === null) return "unknown";
  const ids = statuses.map(s => s?.user_id).filter(id => id != null).map(String);
  if (ids.some(id => id !== uid)) return "other";
  return ids.length ? "mine" : "unknown";
}
const listOwner = quests => ownerOf((Array.isArray(quests) ? quests : []).map(status));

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
    if (res.ok) {
      if (e && path.startsWith("/quests/") && ownerOf([json?.user_status ?? json]) === "other") {
        log.warn(TAG, `${path} answered for another account; stopping until the switch settles`);
        stopAll("reply for another account");
        throw new Stopped();
      }
      return json ?? {};
    }
    if (res.status === 401) {
      haltForAuth(path);
      throw new Permanent("Discord answered 401 (unauthorized), so all quest automation stopped");
    }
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

const CAPTCHA_HINT = "Discord asked for a captcha. Claim this one on Discord's own Quests page, where Discord can show it.";

/**
 * Claims a finished quest. Resolves to "ok", "captcha" or "error", and leaves
 * the reason on the quest's card. A captcha is never answered here: that is
 * Discord's own Claim button's job.
 */
async function claim(q, e, { quiet = false } = {}) {
  const platform = q?.config?.rewards_config?.platforms?.[0] ?? 0;
  const card = entries.get(q.id);
  try {
    const body = { platform, location: LOCATION, is_targeted: false, metadata_raw: null, metadata_sealed: null, ...traffic(q) };
    const us = await post(`/quests/${q.id}/claim-reward`, body, e, { attempts: 2 });
    latest.set(q.id, { ...q, user_status: { ...(status(q) ?? {}), ...(us?.claimed_at ? us : {}), claimed_at: us?.claimed_at ?? new Date(Date.now()).toISOString() } });
    if (card) card.claimError = null;
    bump("claimed");
    bump("orbs", orbsOf(q));
    log.info(TAG, `claimed "${nameOf(q)}"`);
    return "ok";
  } catch (err) {
    if (err instanceof Stopped) throw err;
    const captcha = !!(err?.body?.captcha_key || err?.body?.captcha_sitekey);
    const why = captcha ? CAPTCHA_HINT : `Couldn't claim: ${err?.message ?? String(err)}`;
    if (card) card.claimError = why;
    log.warn(TAG, `couldn't claim "${nameOf(q)}":`, captcha ? "captcha required" : err?.message, JSON.stringify(err?.body ?? null).slice(0, 300));
    if (!quiet) say(captcha ? "Claim it on Discord's Quests page" : "Couldn't claim", `${nameOf(q)}${captcha ? ": Discord wants a captcha" : `: ${err?.message ?? ""}`}`);
    return captcha ? "captcha" : "error";
  } finally {
    refreshButtons(true);
  }
}

/**
 * A Claim press on the board. Closes the board first and keeps it closed until
 * the claims settle, so nothing covers a captcha Discord might show; reopens it
 * only if every claim went through.
 */
async function claimFromBoard(quests) {
  try { page?.close(); } catch {}
  page = null;
  if (!quests.length) return;
  ui.toast(quests.length > 1 ? `Claiming ${quests.length} quests…` : `Claiming ${nameOf(quests[0])}…`);
  const results = [];
  for (const [i, q] of quests.entries()) {
    if (i) await phoenix.sleep(rand(1500, 3000));
    results.push(await claim(q, { gen: generation, uid, cancelled: false }, { quiet: true }));
  }
  const ok = results.filter(r => r === "ok").length;
  const captcha = results.filter(r => r === "captcha").length;
  const orbs = quests.filter((q, i) => results[i] === "ok").reduce((s, q) => s + orbsOf(q), 0);
  if (ok === quests.length) {
    ui.toast(orbs ? `Claimed ${num(orbs)} Orbs` : ok > 1 ? `Claimed ${ok} quests` : "Claimed");
    openBoard();
  } else if (captcha) {
    say("Claim on Discord's Quests page", `${captcha === 1 ? "Discord wants a captcha for this one" : `Discord wants a captcha for ${captcha} of them`}${ok ? `. Claimed ${ok}` : ""}. Open Quests in the DM list and press Claim there.`);
  } else {
    say("Couldn't claim", `${quests.length - ok} failed${ok ? `, ${ok} claimed` : ""}. The reason is on each card in the Quests board.`);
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
      if (completed) break;
    }
    const fast = catchup && cap - done > 7;
    e.eta = fast ? (e.target - done) / 10 : (e.target - done) * 1.05;
    refreshButtons();
    await nap(fast ? rand(2500, 4500) : rand(6000, 8500), e);
  }
  if (!completed) await post(`/quests/${q.id}/video-progress`, { timestamp: e.target }, e);
  e.done = e.target;
}

// How long heartbeats may go uncounted before we stop. Discord credits the
// time between heartbeats, so a working quest moves within one or two beats.
const STALL_MS = 3 * 60 * 1000;

/** Why Discord might not be counting heartbeats, in words that fit the device. */
function stallReason(e) {
  if (e.kind === "play") {
    return phoenix.platform === "windows"
      ? "Discord isn't counting this game's heartbeats. It may want the game actually running."
      : "Discord isn't counting game heartbeats from this device. Game quests generally only count on Discord for Windows, with the game running.";
  }
  return "Discord isn't counting this activity's heartbeats.";
}

// Games and PLAY_ACTIVITY: Discord adds up the time between heartbeats, so keep
// a steady ~20s rhythm, then send a terminal heartbeat. If Discord answers but
// never counts them (which it does off Windows for game quests), stop rather
// than beat forever.
async function runHeartbeat(q, e, extra) {
  let us = status(q);
  const started = Date.now();
  const deadline = started + Math.max(15 * 60, e.target * 3) * 1000 + STALL_MS;
  let best = e.done;
  let movedAt = started;
  while (!us?.completed_at) {
    const r = await post(`/quests/${q.id}/heartbeat`, { ...extra, terminal: false }, e);
    us = r?.user_status ?? r ?? us;
    const now = progressOf(us, e.task);
    if (now > best) { best = now; movedAt = Date.now(); }
    e.done = Math.max(e.done, now);
    e.eta = Math.max(0, e.target - e.done);
    refreshButtons();
    if (us?.completed_at || e.done >= e.target) break;
    if (Date.now() - movedAt > STALL_MS || Date.now() > deadline) {
      // Close the session cleanly, then give up for good: retrying won't change Discord's mind.
      try { await post(`/quests/${q.id}/heartbeat`, { ...extra, terminal: true }, e, { attempts: 1 }); } catch { /* best effort */ }
      throw new Permanent(stallReason(e));
    }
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
  if (!dm) throw new Permanent("needs at least one DM to anchor the activity");
  return `call:${dm.id}:1`;
}

const SNOWFLAKE = /^[1-9]\d{4,19}$/;

/** POST to the activity's own server. Only <numeric id>.discordsays.com/.proxy/acf/*. */
async function discordSays(appId, path, body, headers) {
  if (!SNOWFLAKE.test(appId) || !/^\/\.proxy\/acf\/[a-z/]+$/.test(path)) throw new Permanent("refusing an unexpected activity URL");
  const url = `https://${appId}.discordsays.com${path}`;
  // Drop empty values: Sunbird's Windows transport (WinHTTP) treats them as
  // removals and fails with os error 12150.
  const sent = Object.fromEntries(Object.entries({ "Content-Type": "application/json", ...headers }).filter(([, v]) => v != null && String(v) !== ""));
  const res = await phoenix.fetch(url, { method: "POST", headers: sent, body: JSON.stringify(body) });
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
  if (!appId || !SNOWFLAKE.test(appId)) throw new Permanent("quest has no activity app id");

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
      if (err?.status === 403 && err?.body?.code === 50165) throw new Permanent("the activity is age-gated or delisted");
      log.warn(TAG, `no proxy ticket for ${appId}, trying without`, err?.message);
    }

    const referer = ticket
      ? `https://${appId}.discordsays.com/?instance_id=example-cl-instance&platform=${MOBILE ? "mobile" : "desktop"}&discord_proxy_ticket=${encodeURIComponent(ticket)}`
      : null;
    // No X-Auth-Token until there is one: an empty header value is a
    // "remove this header" request to WinHTTP, which fails on Windows with
    // os error 12150 (ERROR_WINHTTP_HEADER_NOT_FOUND).
    const headers = token => ({ ...(token ? { "X-Auth-Token": token } : {}), "X-Discord-Quest-ID": q.id, ...(referer ? { Referer: referer } : {}) });

    if (!live(e)) throw new Stopped();
    const session = await discordSays(appId, "/.proxy/acf/authorize", { code: decodeURIComponent(code) }, headers(null));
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
  e.eta = estimate(e);
  refreshButtons(true);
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
    const reward = rewardLine(q);
    say("Quest completed", reward ? `${e.name} → ${reward}` : e.name);
    if (S.claim) await claim(latest.get(q.id), e);
  } catch (err) {
    if (err instanceof Stopped) {
      if (e.state === "running") e.state = "stopped";
    } else {
      e.state = "failed";
      e.permanent = err instanceof Permanent;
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
  if (!S.unlocked || busy || halted) return;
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

/**
 * Why a quest won't run, as `{ code, text }`, or null. `manual` is a Start
 * press: it may accept the quest and ignores the reward filter.
 */
function skipReason(q, picked, manual) {
  const us = status(q);
  const r = (code, text) => ({ code, text });
  if (us?.claimed_at) return r("claimed", "claimed");
  if (us?.completed_at) return r("completed", "ready to claim");
  if (expiry(q) < Date.now()) return r("expired", "expired");
  if (ignored().includes(q.id)) return r("ignored", "skipped by you");
  if (!picked || picked.kind === "unsupported") return r("unsupported", `not supported (${picked?.name ?? "no task"})`);
  if (picked.kind === "stream") return r("stream", "stream quest: Go Live with someone watching");
  if (!enabled(picked.kind)) return r("typeOff", `turn on ${TYPE_SETTING[picked.kind]} in Quest types`);
  if (!manual && !rewardAllowed(q)) return r("filtered", "reward type filtered out in settings");
  if (!us?.enrolled_at && !S.autoEnroll && !manual) return r("notAccepted", "not accepted yet");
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
      if (Date.now() - (prev.finishedAt ?? 0) > 60000) {
        prev.state = "failed"; prev.permanent = true; prev.failedAt = Date.now(); prev.error = "Discord didn't count it";
      }
      continue;
    }
    if (prev?.state === "failed" && !manual && (prev.permanent || Date.now() - (prev.failedAt ?? 0) < RETRY_FAILED_AFTER)) {
      prev.done = Math.max(prev.done, progressOf(status(q), prev.task));
      continue;
    }

    const picked = pickTask(q);
    const reason = skipReason(q, picked, manual);
    const finished = reason?.code === "completed" || reason?.code === "claimed";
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
      reason: reason?.code ?? null,
      error: finished ? null : reason?.text ?? null,
      claimTried: prev?.claimTried ?? false,
      claimError: status(q)?.claimed_at ? null : prev?.claimError ?? null,
    };
    entries.set(q.id, e);

    if (reason?.code === "completed" && S.unlocked && S.claim && !e.claimTried) {
      e.claimTried = true;
      claim(q, e).catch(() => {});
      continue;
    }
    if (!reason && S.unlocked && (S.autoComplete || manual)) queue.push(q.id);
    else if (!reason) { e.state = "skipped"; e.reason = "start"; e.error = S.unlocked ? "ready to start" : "locked"; }
  }
  pump();
  refreshButtons(true);
}

function reingest() { if (latest.size) ingest([...latest.values()]); }

async function scan(source, manual = false) {
  if (!S.unlocked || halted) return false;
  const gen = generation;
  try {
    const res = await phoenix.discord.get("/quests/@me");
    if (gen !== generation) return false; // the account changed while it was in flight
    lastScan = Date.now();
    if (res.status === 401) { haltForAuth("/quests/@me"); return false; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = res.json();
    if (listOwner(data?.quests) === "other") {
      log.info(TAG, `scan (${source}): answered for another account, ignored`);
      return false;
    }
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

/** Marks it stopped right away (so the board shows it); its loop exits at the next check. */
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
  resume();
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
  if (e) { stop(e); e.state = "skipped"; e.reason = "ignored"; e.error = "skipped by you"; }
  refreshButtons(true);
}

function unskip(id) {
  setIgnored(ignored().filter(x => x !== id));
  if (latest.has(id)) ingest([latest.get(id)]);
}

function readyToClaim() { return byColumn().claim.map(e => latest.get(e.id)).filter(Boolean); }

// --- Estimates and grouping -------------------------------------------------

/** Seconds a quest still needs, from where it is now. */
function estimate(e) {
  if (e.state === "running" && e.eta != null) return e.eta;
  const remaining = Math.max(0, e.target - e.done);
  if (e.task === "ACHIEVEMENT_IN_ACTIVITY") return 15;
  if (e.kind !== "video") return remaining + 20;
  const enrolledAt = Date.parse(status(latest.get(e.id))?.enrolled_at ?? "");
  if (S.videoPace === "catchup" && enrolledAt) {
    const ahead = Math.max(0, Math.min(remaining, (Date.now() - enrolledAt) / 1000 + 8 - e.done));
    return ahead / 10 + (remaining - ahead) * 1.05;
  }
  return remaining * 1.05;
}

/** Entries sorted into the board's three columns (plus what isn't shown). */
function byColumn() {
  const claim = [], todo = [], needs = [];
  for (const e of entries.values()) {
    const q = latest.get(e.id);
    if (e.reason === "expired" || status(q)?.claimed_at) continue;
    if (e.state === "completed" || e.state === "done" || (status(q)?.completed_at && !isActive(e))) claim.push(e);
    else if (e.state === "failed" ? !e.permanent : !(e.state === "skipped" && !["start", "notAccepted"].includes(e.reason))) todo.push(e);
    else needs.push(e);
  }
  const rank = { running: 0, queued: 1, waiting: 2, stopped: 3, skipped: 4, failed: 5 };
  todo.sort((a, b) => (rank[a.state] ?? 9) - (rank[b.state] ?? 9) || expiry(latest.get(a.id)) - expiry(latest.get(b.id)));
  claim.sort((a, b) => orbsOf(latest.get(b.id)) - orbsOf(latest.get(a.id)));
  return { claim, todo, needs };
}

/** Seconds until everything running or queued is done. */
function etaAll(list) {
  return list.filter(isActive).reduce((sum, e) => sum + estimate(e) + 5, 0);
}

// --- Chat header button + now-playing panel -----------------------------------

let headerHandle = null;
let panelHandle = null;
let lastPaint = 0;

function current() { return [...entries.values()].find(e => e.state === "running"); }

function mountButton() {
  try { headerHandle?.(); } catch {}
  headerHandle = null;
  if (!S.headerButton) return;
  try {
    headerHandle = ui.addHeaderButton({ icon: ICON, label: "Quests", onPress: () => openBoard() });
  } catch (err) { log.warn(TAG, "no header button on this build", String(err)); }
  refreshButtons(true);
}

/** Repaints the button's tooltip and tint and the now-playing panel, at most every 2s unless forced. */
function refreshButtons(force = false) {
  const now = Date.now();
  if (!force && now - lastPaint < 2000) return;
  lastPaint = now;
  const r = current();
  const toClaim = byColumn().claim.length;
  // The label is a tooltip on desktop and unseen on phones, so it can say a little more.
  const label = r ? `Quests · ${pct(r)}%` : toClaim ? `Quests · ${toClaim} to claim` : "Quests";
  try { headerHandle?.update({ label, tint: r ? TINT_RUNNING : toClaim ? TINT_CLAIM : null }); } catch { /* gone */ }
  paintNowPlaying();
}

function paintNowPlaying(force = false) {
  if (!ui.addUserPanel) return;
  const r = S.nowPlaying ? current() : null;
  if (!r) { try { panelHandle?.update(null); } catch {} if (force && panelHandle && !S.nowPlaying) { try { panelHandle(); } catch {} panelHandle = null; } return; }
  const q = latest.get(r.id);
  const queued = [...entries.values()].filter(e => e.state === "queued").length;
  const timed = r.task !== "ACHIEVEMENT_IN_ACTIVITY";
  const panel = {
    title: r.name,
    subtitle: [rewardLine(q), KIND_LABEL[r.kind], queued ? `+${queued} queued` : ""].filter(Boolean).join("  ·  "),
    progress: {
      value: pct(r) / 100,
      start: timed ? clock(r.done) : `${pct(r)}%`,
      end: r.eta != null ? `-${clock(r.eta)}` : timed ? clock(r.target) : "",
    },
    buttons: [
      { label: "Board", onPress: () => openBoard() },
      { label: "Stop", onPress: () => { stop(r, "stopped"); refreshButtons(true); } },
    ],
  };
  try {
    if (panelHandle) panelHandle.update(panel);
    else panelHandle = ui.addUserPanel(panel);
  } catch (err) { log.warn(TAG, "no now-playing panel on this build", String(err)); }
}

// --- Quests board -----------------------------------------------------------

function deadline(q) {
  const left = (expiry(q) - Date.now()) / 1000;
  if (!Number.isFinite(left)) return "";
  return left < 86400 ? `⏰ ends in ${fmt(left)}` : `ends in ${fmt(left)}`;
}

function cardText(e, position) {
  const q = latest.get(e.id);
  const top = [rewardLine(q), KIND_LABEL[e.kind], deadline(q)].filter(Boolean).join("  ·  ");
  let line;
  switch (e.state) {
    case "running": line = `${bar(e)}  ${pct(e)}%${e.eta != null ? `  ·  ${fmt(e.eta)} left` : ""}`; break;
    case "queued": line = `${position === 1 ? "Up next" : `#${position} in line`}  ·  ~${fmt(estimate(e))}`; break;
    case "waiting": line = `Waiting: ${e.error}`; break;
    case "stopped": line = `Stopped at ${pct(e)}%  ·  ~${fmt(estimate(e))} to go`; break;
    case "failed": line = `Failed: ${e.error}`; break;
    default: line = e.reason === "notAccepted" ? `Not accepted yet  ·  ~${fmt(estimate(e))}` : `Ready to start  ·  ~${fmt(estimate(e))}`;
  }
  return `${top}\n${line}`;
}

const CARD_ICON = { running: "▶️", queued: "⏳", waiting: "⏸️", stopped: "⏹️", failed: "⚠️", skipped: "▫️" };

let page = null;
const act = fn => () => { const r = fn(); if (r?.then) r.then(redraw); else redraw(); };

function boardSections() {
  const { claim: toClaim, todo, needs } = byColumn();
  const st = stats();
  const claimOrbs = toClaim.reduce((s, e) => s + orbsOf(latest.get(e.id)), 0);
  const todoOrbs = todo.reduce((s, e) => s + orbsOf(latest.get(e.id)), 0);
  const eta = etaAll(todo);
  const out = [];

  // Header: what's in it for you, and when it's done.
  const lines = [];
  const counts = [`🎁 ${toClaim.length} to claim`, `⚡ ${todo.length} in the queue`, `✋ ${needs.length} need${needs.length === 1 ? "s" : ""} you`];
  lines.push(counts.join("   ·   "));
  if (!S.unlocked) lines.push("🔒 Locked: turn on “I understand the risk” in the plugin's settings");
  else if (!S.autoComplete) lines.push("✋ Manual mode: press Start on a quest");
  else if (eta) lines.push(`⏱️ Everything queued is done in about ${fmt(eta)}`);
  if (halted) lines.push(`\u26D4 ${halted}`);
  if (Date.now() < blockedUntil) lines.push(`⏳ Discord locked accepting quests for ${fmt((blockedUntil - Date.now()) / 1000)}`);
  if (st.orbs) lines.push(`🏆 ${num(st.orbs)} Orbs claimed with this plugin so far`);
  const grabs = claimOrbs + todoOrbs;
  out.push({ type: "text", title: grabs ? `🔮 ${num(grabs)} Orbs up for grabs` : "Your quests", text: lines.join("\n") });
  out.push({
    type: "buttons",
    buttons: [
      ...(toClaim.length > 1 ? [{ label: `Claim all (${toClaim.length})`, onPress: () => claimFromBoard(readyToClaim()) }] : []),
      { label: "Refresh", onPress: act(() => { resume(); return scan("board"); }) },
      ...(todo.some(isActive) ? [{ label: "Stop all", danger: true, onPress: act(() => stopAll("board")) }] : []),
    ],
  });

  if (!entries.size) {
    out.push({ type: "text", title: "Nothing here yet", text: S.unlocked ? "Open Discord's Quests page, or press Refresh." : "Turn on “I understand the risk”, then press Refresh." });
    return out;
  }

  // 1. Ready to claim
  if (toClaim.length) {
    out.push({ type: "text", title: `🎁  READY TO CLAIM  ·  ${toClaim.length}`, text: claimOrbs ? `${num(claimOrbs)} Orbs waiting for you` : "Rewards waiting for you" });
    for (const e of toClaim) {
      const q = latest.get(e.id);
      out.push({ type: "text", title: `✅ ${e.name}`, text: [rewardLine(q) || "Reward", e.claimError ? `⚠️ ${e.claimError}` : ""].filter(Boolean).join("\n") });
      out.push({ type: "buttons", buttons: [{ label: e.claimError ? "Try again" : "Claim", onPress: () => claimFromBoard([q]) }] });
    }
  }

  // 2. Queue
  out.push({
    type: "text",
    title: `⚡  QUEUE  ·  ${todo.length}`,
    text: todo.length ? (todoOrbs ? `${num(todoOrbs)} Orbs on the way` : "Rewards on the way") : "Nothing to do right now",
  });
  let position = 0;
  for (const e of todo) {
    if (e.state === "queued") position++;
    out.push({ type: "text", title: `${CARD_ICON[e.state] ?? ""} ${e.name}`, text: cardText(e, position) });
    const b = [];
    if (isActive(e)) b.push({ label: "Stop", onPress: act(() => stop(e, "stopped")) });
    else b.push({ label: e.state === "failed" ? "Retry" : e.reason === "notAccepted" ? "Accept & start" : "Start", onPress: act(() => start(e.id)) });
    b.push({ label: "Skip", danger: true, onPress: act(() => skip(e.id)) });
    out.push({ type: "buttons", buttons: b });
  }

  // 3. Needs you: one compact list, with Unskip for the ones you skipped.
  if (needs.length) {
    out.push({
      type: "text",
      title: `✋  NEEDS YOU  ·  ${needs.length}`,
      text: needs.map(e => `• ${e.name}  —  ${e.error ?? "can't auto-complete"}`).join("\n"),
    });
    const unskips = needs.filter(e => e.reason === "ignored");
    if (unskips.length) {
      out.push({ type: "buttons", buttons: unskips.map(e => ({ label: `Unskip ${e.name.length > 22 ? e.name.slice(0, 21) + "…" : e.name}`, onPress: act(() => unskip(e.id)) })) });
    }
  }
  return out;
}

function openBoard() {
  try { page?.close(); } catch {}
  try {
    page = ui.openPage({ title: "Quests", sections: boardSections() });
  } catch (err) {
    log.warn(TAG, "openPage unavailable, showing a sheet", String(err));
    page = null;
    ui.showSheet({ title: "Quests", text: statusText().replace(/\*\*|-# /g, "") });
  }
}
function redraw() { if (page) openBoard(); }

// --- /quests ----------------------------------------------------------------

function statusText() {
  const { claim: toClaim, todo, needs } = byColumn();
  const eta = etaAll(todo);
  const grabs = [...toClaim, ...todo].reduce((s, e) => s + orbsOf(latest.get(e.id)), 0);
  const lines = [`**Quests**${grabs ? ` — 🔮 ${num(grabs)} Orbs up for grabs` : ""}${eta ? `, done in ~${fmt(eta)}` : ""}`];
  if (!S.unlocked) lines.push("-# Locked: turn on “I understand the risk” in the plugin's settings");
  if (halted) lines.push(`-# \u26D4 ${halted}`);
  if (toClaim.length) {
    lines.push(`\n🎁 **Ready to claim** (${toClaim.length})`);
    for (const e of toClaim) lines.push(`• ${e.name}  ${rewardLine(latest.get(e.id))}`);
  }
  if (todo.length) {
    lines.push(`\n⚡ **Queue** (${todo.length})`);
    for (const e of todo) {
      const extra = e.state === "running" ? `\`${bar(e, 10)}\` ${pct(e)}%${e.eta != null ? `, ${fmt(e.eta)} left` : ""}` : e.state === "failed" ? `failed: ${e.error}` : e.state === "queued" ? `~${fmt(estimate(e))}` : e.error ?? e.state;
      lines.push(`${CARD_ICON[e.state] ?? "•"} ${e.name}  ${rewardLine(latest.get(e.id))}\n-# ${extra}`);
    }
  }
  if (needs.length) {
    lines.push(`\n✋ **Needs you** (${needs.length})`);
    for (const e of needs) lines.push(`• ${e.name}\n-# ${e.error ?? "can't auto-complete"}`);
  }
  if (!entries.size) lines.push("No quests seen yet. Open the Quests page or run `/quests run`.");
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
    { name: "board", description: "Open the Quests board" },
    { name: "status", description: "Show your quests here" },
    { name: "run", description: "Check for quests and start now" },
    { name: "stop", description: "Stop everything" },
    { name: "claim", description: "Claim every finished quest" },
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
      case "board": case "panel": openBoard(); return;
      case "run": {
        if (!S.unlocked) return void ctx.reply("Locked. Turn on “I understand the risk” in the plugin's settings first.");
        resume();
        const ok = await scan("command", true);
        return void ctx.reply(ok ? statusText() : "Couldn't reach Discord's quest list. Open the Quests page once, then try again.");
      }
      case "stop": stopAll("command"); return void ctx.reply("Stopped. `/quests run` starts again.");
      case "claim": {
        const ready = readyToClaim();
        if (!ready.length) return void ctx.reply("Nothing to claim right now.");
        const results = [];
        for (const [i, q] of ready.entries()) {
          if (i) await phoenix.sleep(rand(1500, 3000));
          results.push(await claim(q, { gen: generation, uid, cancelled: false }, { quiet: true }));
        }
        const lines = ready.map((q, i) => `${results[i] === "ok" ? "✅" : "⚠️"} ${nameOf(q)}${results[i] === "ok" ? `  ${rewardLine(q)}` : `\n-# ${entries.get(q.id)?.claimError ?? "couldn't claim"}`}`);
        return void ctx.reply(lines.join("\n"));
      }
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

// Every signed-in account's client passes through this hook, not just the one
// in front, so a list is only used when it's provably this account's. One that
// can't be told apart is a cue to fetch our own, which goes out as the account
// in front.
phoenix.discord.onResponse({ method: "GET", pathPrefix: "/quests/@me" }, res => {
  if (res.status < 200 || res.status >= 300) return;
  const data = res.json();
  if (!data || !Array.isArray(data.quests)) return;
  // Not returned: Discord's reply shouldn't wait on us learning the account.
  void (async () => {
    if (uid === null) await ready;
    const who = listOwner(data.quests);
    if (who === "other") return void log.debug(TAG, "ignored another signed-in account's quest list");
    if (who === "unknown" && S.unlocked) return void rescanSoon();
    readBlock(data);
    ingest(data.quests);
  })();
});

/** One scan of our own, at most every 15s, after the account in front has settled. */
async function rescanSoon() {
  if (rescanning || Date.now() - lastScan < 15000) return;
  rescanning = true;
  const gen = generation;
  try {
    await phoenix.sleep(1500); // longer than Sunbird takes to announce a switch
    if (gen === generation) await scan("client fetch");
  } finally { rescanning = false; }
}

async function learnAccount() {
  try {
    const me = await phoenix.discord.me();
    boosted = Number(me?.premium_type) > 0;
    return me?.id ? String(me.id) : null;
  } catch { return null; }
}

function resetForAccount(newUid) {
  generation++;
  stopAll("account switch");
  entries.clear();
  latest.clear();
  busy = false;
  uid = newUid;
  halted = null;
  blockedUntil = Number(phoenix.storage.get(key("blockedUntil"))) || 0;
  try { page?.close(); } catch {}
  page = null;
  refreshButtons(true);
}

try {
  phoenix.onAccountSwitch(async id => {
    if (String(id) === uid) return;
    resetForAccount(String(id));
    await learnAccount();
    background(generation);
    scan("account switch");
  });
} catch { /* mobile: one account at a time */ }

phoenix.onUnload(() => {
  generation++;
  stopAll("unload");
  try { headerHandle?.(); } catch {}
  try { panelHandle?.(); } catch {}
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

mountButton();

const ready = (async () => {
  const id = await learnAccount();
  if (id && uid === null) {
    uid = id;
    for (const e of entries.values()) e.uid = id;
  } else if (id && id !== uid) {
    resetForAccount(id);
  }
  blockedUntil = Math.max(blockedUntil, Number(phoenix.storage.get(key("blockedUntil"))) || 0);
  log.info(TAG, `loaded v${VERSION} on ${phoenix.platform}`);
  background(generation);
})();
