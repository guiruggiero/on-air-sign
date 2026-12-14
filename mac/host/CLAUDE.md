# Host Monitor Reference (macOS)

Pairs with `mac/pico/`. `monitor.mjs` decides the sign state; the compiled `probe` reads the signals that need native APIs.

## Setup

See the root `README.md` (Setup → Host monitor). `./build.sh` compiles `probe.swift` → `probe` and `launcher.swift` → `launcher` (signed); re-run after editing either. `./create-cert.sh` makes the signing certificate once. `.env`, `probe`, and `launcher` are gitignored.

**Screen Recording** is the only permission — without it window titles are empty and no meeting is detected (`probe` then exits 1 and `monitor.mjs` logs why). macOS grants it to the process responsible for `probe` (your terminal, or `launcher` under launchd), so rebuilding `probe` never needs a re-grant.

Autostart (steps in the README; `com.onairsign.monitor.plist` is gitignored): launchd runs `launcher node monitor.mjs`. The launcher `posix_spawn`s node and stays alive as its parent, so macOS attributes the grant to it instead of node. Signed with the self-signed `OnAirSign Code Signing` certificate, its designated requirement is the certificate, not the binary's hash — the grant survives Node upgrades (Homebrew's `node` is ad-hoc signed, so granting node itself breaks on every upgrade) and launcher rebuilds. `build.sh` signs by hash (codesign rejects the untrusted identity by name) and swaps the binary in atomically, so a running monitor never sees it unsigned. The launcher forwards `SIGTERM`/`SIGINT` and exits with node's status, and sets `ON_AIR_SIGN_LAUNCHER` so the Screen Recording notification names it. `KeepAlive SuccessfulExit=false` relaunches crashes only, so a graceful stop stays off — which is why config errors exit 0.

## Debugging

```bash
./probe                  # "<inMeeting>|<cameraInUse>", e.g. "true|false"
./probe --dump-windows   # every window's owner and title — run during a call to tune the meeting rules
node monitor.mjs & tail -f logs.log
```

## Architecture

`monitor.mjs` (Node.js built-ins only) polls 3s after the previous poll finishes; each poll writes the feed at most once, capping writes at 20/min (Adafruit IO free limit: 30). Polls never overlap — the write is awaited inside the poll — so writes land in order. Commands (`route`, `arp`, `probe`) run async with a 2s timeout, so they never block the event loop:

1. **Home** — the default gateway's MAC (`route` + `arp`) must match `HOME_ROUTER_MAC`, ignoring case and leading zeros. (The WiFi SSID is unreadable on modern macOS without a paid-developer entitlement.) A full-tunnel VPN reads as "not home" — accepted
2. **`probe`** — only if home
3. **State** — OFF unless in a meeting; then RED if a camera is on, else YELLOW. Each change is written to the `control` feed (`POST …/feeds/control/data`), including on the first poll (clears a sign left on by a crash). During a meeting the value is re-written every 60s so the Pico's 5-minute staleness check never trips
4. **Errors** — a failed poll holds the state; the state only advances once a write succeeds, so the next poll retries a failed one. Each error is logged once until it changes

Also: a macOS notification on each new polling error, saying what to do for the fixable ones (Screen Recording names the binary to grant — the launcher under launchd, else the real `node`; a missing probe says to run `./build.sh`). Optional notifications on transitions (`NOTIFY_ON_CHANGE`, off); `SIGINT`/`SIGTERM` stops polling, kills the in-flight poll's commands, waits for its write so OFF lands last, writes OFF, and exits; `logs.log`/`errors.log` trimmed at 200KB.

`probe` checks, in order: **lock** (`CGSSessionScreenIsLocked`; locked → OFF, checked first since it needs no permission), **Screen Recording** (exits 1 if missing), **meeting** (searches all windows, including minimized, with `isMeetingWindow`), **camera** (only in a meeting; any CoreMediaIO device running — the green-LED signal).

### Meeting rules

| Window owner | Rule | Notes |
|---|---|---|
| `Zoom` | title contains `Zoom Meeting` | the main `Zoom Workplace` window doesn't match |
| `Slack` | title is exactly `Slack` | a hidden (off-screen, layer 1000) window that exists only during a huddle, even with the huddle window closed. `[Main]` isn't a huddle signal — it marks the main window whenever several Slack windows are open. Undocumented — re-check with `--dump-windows` if huddles stop registering |
| `Google Chrome` | title starts with `Meet - ` | the Meet tab, or its floating window when another tab is active |
| `Webex`, `Microsoft Teams` | any window | no fixed meeting title, and only ever opened for meetings — the sign stays on until the app is quit (Cmd+Q) |

Accepted gaps: Meet in a background tab with the floating window closed (OFF); the Meet tab left on "You left the meeting" (stays lit); virtual cameras (OBS, Continuity Camera) read RED.