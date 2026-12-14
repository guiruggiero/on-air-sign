// Imports
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import {statSync, readFileSync, writeFileSync, appendFileSync} from "node:fs";
import {promisify} from "node:util";
import {execFile} from "node:child_process";

// Initializations
const NOTIFY_ON_CHANGE = false; // Notify on every sign change (always on for errors)
const POLL_INTERVAL_MS = 3000; // 3 seconds; caps writes at 20/min
const REFRESH_INTERVAL_MS = 60 * 1000; // 1 minute; re-send during a meeting, inside the Pico's 5-minute staleness limit
const FEED_TIMEOUT_MS = 5000; // 5 seconds
const COMMAND_TIMEOUT_MS = 2000; // 2 seconds; route, arp, and probe
const STATES = {
    OFF:    {value: "off",    label: "OFF ⚫"},
    YELLOW: {value: "yellow", label: "YELLOW 🟡"},
    RED:    {value: "red",    label: "RED 🔴"},
};
let currentState = null; // Last state the feed accepted
let lastSentAt = 0;
const shutdownController = new AbortController(); // Cancels in-flight commands on shutdown

// Logging
const HOST_DIR = dirname(fileURLToPath(import.meta.url));
const LOG_PATH = join(HOST_DIR, "logs.log");
const ERR_PATH = join(HOST_DIR, "errors.log");
const LOG_MAX_BYTES = 200_000;
const TIMEZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

// Append a line, trimming the file to its newest half past LOG_MAX_BYTES
function appendLine(path, line) {
    try {
        if (statSync(path, {throwIfNoEntry: false})?.size > LOG_MAX_BYTES) {
            const content = readFileSync(path, "utf-8");
            writeFileSync(path, content.slice(content.indexOf("\n", content.length / 2) + 1));
        }
        appendFileSync(path, `${line}\n`);
    } catch {} // Logging must never crash the monitor
}

function log(msg) {
    const now = new Date();
    const date = now.toLocaleDateString([], {month: "2-digit", day: "2-digit"});
    const time = now.toLocaleTimeString([], {hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false});
    const line = `[${date} ${time} ${TIMEZONE}] ${String(msg).replace(/[\r\n]+/g, " ")}`; // No newlines, to avoid log forging
    console.log(line);
    appendLine(LOG_PATH, line);
    return line;
}

function logError(msg) {
    appendLine(ERR_PATH, log(msg));
}

// Log each kind of error ("Polling", "Feed") only when it changes, and its recovery once. True when newly logged
const lastErrors = {};
function logErrorOnce(kind, msg) {
    if (lastErrors[kind] === msg) return false;
    lastErrors[kind] = msg;
    logError(`${kind} error: ${msg}`);
    return true;
}

function clearError(kind) {
    if (!lastErrors[kind]) return;
    delete lastErrors[kind];
    log(`${kind} recovered`);
}

// Config from the gitignored .env; real environment variables win
const ENV_PATH = join(HOST_DIR, ".env");
try {
    process.loadEnvFile(ENV_PATH);
} catch (e) {
    if (e.code !== "ENOENT") logError(`Failed to read ${ENV_PATH}: ${e.message}`);
}

// Exit 0 so launchd doesn't relaunch over a config error
const missing = ["HOME_ROUTER_MAC", "ADAFRUIT_IO_USERNAME", "ADAFRUIT_IO_KEY"].filter((name) => !process.env[name]);
if (missing.length) {
    logError(`Missing in ${ENV_PATH}: ${missing.join(", ")}. Get the router MAC on your home network with: arp -n "$(route -n get default | awk '/gateway:/ {print $2}')"`);
    process.exit(0);
}

// Run a command async (never blocks writes or shutdown), with a timeout; killed on shutdown
const execFileAsync = promisify(execFile);
async function run(file, args = []) {
    const {stdout} = await execFileAsync(file, args, {timeout: COMMAND_TIMEOUT_MS, signal: shutdownController.signal});
    return stdout.trim();
}

// Home = the router's MAC matches HOME_ROUTER_MAC. Normalized since arp drops leading zeros ("9:a:" not "09:0a:")
const normalizeMac = (mac) => mac.toLowerCase().split(":").map((octet) => octet.replace(/^0(?=.)/, "")).join(":");
const HOME_ROUTER_MAC = normalizeMac(process.env.HOME_ROUTER_MAC);

async function isHome() {
    try {
        const route = await run("route", ["-n", "get", "default"]);
        const gatewayIp = route.match(/gateway:\s*(\S+)/)?.[1];
        if (!gatewayIp) return false;
        const arp = await run("arp", ["-n", gatewayIp]);
        return normalizeMac(arp.match(/ at (\S+)/)?.[1] ?? "") === HOME_ROUTER_MAC;
    } catch {
        return false; // Offline, no ARP entry, or a timeout
    }
}

// Native probe, compiled by build.sh (swiftc usually isn't on launchd's PATH). Prints "<inMeeting>|<cameraInUse>",
// or exits 1 with the reason on stderr. Fixable errors carry an `action` for the notification
const PROBE_BIN = join(HOST_DIR, "probe");
const probeError = (message, action) => Object.assign(new Error(message), {action});
async function runProbe() {
    try {
        return await run(PROBE_BIN);
    } catch (e) {
        if (e.code === "ENOENT" || e.code === "EACCES") throw probeError(`Probe at ${PROBE_BIN} is missing or not executable`, "Rebuild the probe: run ./build.sh in mac/host");
        if (e.name === "AbortError" || (e.signal && !e.killed)) throw e; // Shutdown or Ctrl-C; ignored by the caller
        if (e.killed) throw new Error(`Probe timed out after ${COMMAND_TIMEOUT_MS / 1000}s`);
        const stderr = e.stderr?.trim() || e.message;
        // The launcher under launchd, else the real node binary
        const grantee = process.env.ON_AIR_SIGN_LAUNCHER ?? process.execPath;
        if (stderr.includes("Screen Recording")) throw probeError(`Probe failed: ${stderr}`, `Grant Screen Recording to ${grantee} (System Settings → Privacy & Security → Screen & System Audio Recording), then restart the monitor`);
        throw new Error(`Probe failed: ${stderr}`);
    }
}

// macOS notification via osascript
function notify(message, title = "On Air sign") {
    execFile("osascript", ["-e", `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`], (e) => {
        if (e) logError(`Notification failed: ${e.message}`);
    });
}

// Write the state to the Adafruit IO feed. True on success
const FEED_URL = `https://io.adafruit.com/api/v2/${process.env.ADAFRUIT_IO_USERNAME}/feeds/control/data`;
async function sendState(state) {
    try {
        const res = await fetch(FEED_URL, {
            method: "POST",
            headers: {"X-AIO-Key": process.env.ADAFRUIT_IO_KEY, "Content-Type": "application/json"},
            body: JSON.stringify({value: state.value}),
            signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        lastSentAt = Date.now();
        clearError("Feed");
        return true;
    } catch (e) {
        logErrorOnce("Feed", e.message);
        return false;
    }
}

// OFF unless home and in a meeting; then RED with the camera on, else YELLOW
async function detectState() {
    if (!await isHome()) return STATES.OFF;
    const output = await runProbe();
    const match = output.match(/^(true|false)\|(true|false)$/);
    if (!match) throw new Error(`Unexpected probe output: ${output}`);
    if (match[1] !== "true") return STATES.OFF;
    return match[2] === "true" ? STATES.RED : STATES.YELLOW;
}

// Detect the state; write it on a change, or refresh it during a meeting
async function poll() {
    let newState;
    try {
        newState = await detectState();
        clearError("Polling");
    } catch (e) {
        if (shutdownController.signal.aborted || e.signal) return;
        // Polling errors need action, so also notify; feed errors fix themselves
        if (logErrorOnce("Polling", e.message)) notify(e.action ?? e.message, "On Air sign needs attention");
        return; // Hold the state; the Pico's staleness check turns it off if this persists
    }
    if (shutdownController.signal.aborted) return; // Shutdown writes OFF itself

    if (newState !== currentState) { // The first poll always sends, clearing a sign left on by a crash
        if (!await sendState(newState)) return; // Next poll retries
        const prevState = currentState;
        currentState = newState;
        log(`Sign → ${newState.label}`);
        if (prevState !== null && NOTIFY_ON_CHANGE) notify(newState.label);
    } else if (newState !== STATES.OFF && Date.now() - lastSentAt >= REFRESH_INTERVAL_MS) {
        await sendState(newState);
    }
}

// Each poll, write included, finishes before the next is scheduled, so writes land in order
let pollInFlight = Promise.resolve();
function schedulePoll() {
    if (shutdownController.signal.aborted) return; // Don't re-light the sign after shutdown
    pollInFlight = poll()
        .catch((e) => logError(`Unexpected poll error: ${e.stack ?? e.message}`)) // Keep polling regardless
        .finally(() => setTimeout(schedulePoll, POLL_INTERVAL_MS));
}

// Graceful shutdown: let the in-flight write land, then write OFF last and exit
async function shutdown() {
    if (shutdownController.signal.aborted) return; // Ignore a second Ctrl-C
    shutdownController.abort();
    log("Shutting down - turning off sign...");
    await pollInFlight;
    if (await sendState(STATES.OFF)) log(`Sign → ${STATES.OFF.label}`);
    process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

log(`Meeting/webcam monitor started, polling every ${POLL_INTERVAL_MS / 1000}s...`);
schedulePoll();