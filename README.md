# Questify Completer for Sunbird

> [!WARNING]
> **This plugin is vibecoded.** It was written with an AI model, tested against a fake
> Discord server (not the real one), and has not been reviewed by the Sunbird or Equicord
> developers. **Using it could get your Discord account warned or banned.** Discord has
> been acting against accounts that complete quests with plugins and scripts since 2026.
> Read the code, use an account you can afford to lose, and use it at your own risk.

Auto-completes Discord quests in [Sunbird](https://sunbird.tools/), the client mod for
Discord's native Phoenix client, on **desktop and phones**. It started as a port of
[Equicord's Questify](https://equicord.org/plugins/Questify) and covers video, game and
activity quests, with a Quests panel, a live progress button and a `/quests` command.

Sunbird's bundled `questify` plugin only notifies you about quests and hides them. This one
finishes them. The two can run side by side.

## Install

You need Sunbird installed first ([sunbird.tools](https://sunbird.tools/)). Then pick one:

**A. Add this repo as a plugin repository (gets updates).**
In Discord, open **Settings → Sunbird**, add a plugin repository, and enter:

```
pyoid/sunbird-questify-completer
```

Sunbird reads the latest release's `external.json`, checks the download's SHA-256, and
updates the plugin from here when a new release comes out.

**B. Install from a link.**
In **Settings → Sunbird**, install a plugin from a URL and paste:

```
https://raw.githubusercontent.com/pyoid/sunbird-questify-completer/main/questify-completer.js
```

**C. Install from a file.**
Download `questify-completer.js` from the
[latest release](https://github.com/pyoid/sunbird-questify-completer/releases/latest), then
in **Settings → Sunbird** install a plugin from a file and pick it.

**Then:**
1. Turn **Questify Completer** on and open its page.
2. Turn on **I understand the risk**. Until you do, it only watches.
3. Pick your **Quest types**. Only video is on by default.
4. Open Discord's Quests page, or press the **Quests** button.

It asks for two permissions, which the plugin page lists:
- `discord`: quest API calls, made as you through the client's own session.
- `http`: only for activity-achievement quests (see below). It only ever fetches
  `https://<numeric app id>.discordsays.com/.proxy/acf/…`, checked before every request.

Updating from a copy that asked for fewer permissions? Sunbird refuses that kind of update,
so remove the old plugin and install again.

## What it completes

| Quest | How | Default |
|---|---|---|
| Watch video (desktop / mobile) | `video-progress`, never ahead of the real time since you accepted | on |
| Play a game (desktop, Xbox, PlayStation) | heartbeats as the quest's game. Discord may reject these from a modded client | off |
| Play an activity | heartbeats anchored to one of your real DMs | off |
| Activity achievement | reports progress to the activity's own server (below) | off |
| Stream | **not automated.** Discord checks for a real Go Live with a viewer, so no plugin can fake it | — |

Quests run one at a time, soonest-expiring first. Discord's rate limits are respected,
including the lockout on accepting quests, which is remembered across restarts. Everything
stops at once if you lock the plugin, turn it off, or switch accounts, so nothing goes out
as the wrong account.

### Activity achievements

Discord lets an activity's own server report quest progress. For these quests the plugin:

1. notes which apps you've already authorized,
2. authorizes the activity's app on your account (`identify applications.entitlements`),
3. gets a proxy ticket (age-gated or delisted activities stop here, with a message),
4. signs in to `<app id>.discordsays.com` and reports the quest target,
5. **removes the authorization again**, unless you had authorized that app before. This
   still runs after a failure or Stop, and never after an account switch. If it can't, you
   get a notification pointing to Settings → Authorized Apps.

Equicord needs a native Electron module for step 4, because Discord's desktop page blocks
`discordsays.com`. Sunbird's `fetch` is native, so it works directly, phones included.

## Buttons and commands

Discord's own quest tiles can't be given buttons: Phoenix has no hook for them. You get:

- **A Quests button** in the server list (desktop) or chat header (phones). Its label shows
  live progress (`Quests · 43% +2`, `Quests · 1 to claim`), and the header icon turns green
  while a quest runs.
- **The Quests panel**, a native page opened from that button, a notification, the plugin's
  settings, or `/quests panel`. Each quest shows its type, progress, time left, reward and
  why it's skipped, with **Start / Retry / Stop / Skip / Unskip / Claim** buttons.
- **`/quests`** `panel`, `status`, `run`, `stop`, `start <quest>`, `skip <quest>`,
  `unskip <quest>`.

## Settings

| Setting | Default | |
|---|---|---|
| I understand the risk | off | Master switch. Turning it off stops everything. |
| Auto-complete | on | Off means manual: press Start in the panel. |
| Auto-accept quests | off | Also accept quests you haven't. Waits out Discord's lockout. |
| Quest types | Video | Video / Games / Activities. |
| Rewards | all | Orbs, collectibles, in-game items, codes, Nitro trials. |
| Video pace | Real-time | Catch up only speeds up quests you accepted a while ago. |
| Claim rewards | off | A captcha means you claim it yourself, and you're told. |
| Check for new quests every | 30 min | 0 = only when you open the Quests page. |
| Quests button | server list (desktop) / header (phone) | Where the button goes. |
| Notifications | on | Finishes and failures. Tapping one opens the panel. |

## Tests

```bash
node test/harness.js questify-completer.js
```

The harness runs the plugin against a mock Sunbird runtime, a fake quest server, a fake
activity backend and a fake clock: 23 scenarios covering the plugin header (parsed the way Sunbird reads it), pacing against a simulated
"too fast" check, queue order, game heartbeats, the activity flow and its cleanup, the
panel, the buttons, mobile, stop, unload, account switches and rate limits. CI runs it on
every push. The fake servers model Discord's rules as other completers document them, so a
pass means the logic does what it's meant to, not that Discord will accept it.

## Releasing

Bump `@version` in `questify-completer.js`, then:

```bash
node tools/make-index.js        # writes dist/external.json with the plugin's SHA-256
gh release create vX.Y.Z questify-completer.js dist/external.json --title "vX.Y.Z"
```

## Credits

- [Equicord's Questify](https://github.com/EtorixDev/questify) by Etorix, the original this ports.
- [aamiaa's quest completer](https://gist.github.com/aamiaa/204cd9d42013ded9faf646fae7f89fbb)
  and [nyxxbit/discord-quest-completer](https://github.com/nyxxbit/discord-quest-completer),
  whose write-ups document how each quest type is validated.
- [Sunbird](https://github.com/sunbird-tools/sunbird) for the plugin runtime.

Not affiliated with Discord, Sunbird or Equicord.

## License

[GPL-3.0-or-later](LICENSE), like the Vencord/Equicord plugins it's based on.
