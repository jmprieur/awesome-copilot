// Pushed signals: desk signals that reached the workshop's upstream branch
// (for example origin/master) but have not been pulled into the local checkout.
//
// Desks that run as GitHub Copilot app Projects work in their own worktrees and
// push their .signals/*.json to the upstream branch. The shared workshop
// checkout only sees them after a pull, so Cairn reads them straight from git:
//
//   1. `git fetch` the upstream branch into its remote-tracking ref. This only
//      writes refs and objects — never the index, the working tree, HEAD, or
//      FETCH_HEAD — so CLI desks editing and committing in the same checkout are
//      not disturbed.
//   2. Diff the merge base of HEAD and the upstream ref against the upstream
//      tip and keep the added/modified desk signal files. Those are exactly the
//      signals someone pushed that this checkout has not merged yet; anything
//      the checkout already has (or deliberately deleted) is left to the disk.
//   3. Read those blobs with `git cat-file --batch`.
//
// Every failure (no git, not a repo, detached HEAD, no upstream, offline,
// timeout, …) degrades to "no pushed signals" plus a status string; it never
// throws into the dashboard.

import { spawn } from "node:child_process";

export const PUSHED_SIGNALS_INTERVAL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;
const READ_TIMEOUT_MS = 10 * 1000;
const MAX_GIT_OUTPUT_BYTES = 16 * 1024 * 1024;
const MAX_SIGNAL_BYTES = 256 * 1024;
const MAX_PUSHED_FILES = 2000;
const OFF_VALUES = new Set(["0", "off", "false", "no", "disabled"]);

// Opt-out: WORKSHOP_PULL_SIGNALS=off|0|false|no|disabled.
export function pushedSignalsEnabledByDefault(envValue) {
    if (envValue == null) return true;
    return !OFF_VALUES.has(String(envValue).trim().toLowerCase());
}

// Prefer an explicit, persisted timestamp over filesystem mtime (or commit
// time). A git clone/checkout resets mtimes (often to a single instant), which
// would otherwise scramble "latest" ordering and outcome pairing. Signals may
// carry an ISO-8601 `timestamp` (or `emitted_at`); fall back otherwise.
export function signalTime(parsed, fallbackMs) {
    const explicit = parsed && (parsed.timestamp || parsed.emitted_at);
    // Only strings: Date.parse coerces objects and can throw on hostile input.
    if (typeof explicit === "string") {
        const t = Date.parse(explicit);
        if (Number.isFinite(t)) return t;
    }
    return fallbackMs;
}

function isSafeSegment(name) {
    return typeof name === "string" && name.length > 0 && name.length <= 128 &&
        !name.includes("\\") && !name.includes("\0") && !name.startsWith(".");
}

// "<root>/<desk>/.signals/<file>.json" relative to the workshop root, where
// isDeskRoot(root) decides which top-level folders hold desks.
export function parseSignalPath(path, isDeskRoot) {
    if (typeof path !== "string") return null;
    const parts = path.split("/");
    if (parts.length !== 4 || parts[2] !== ".signals") return null;
    const [group, deskName, , fileName] = parts;
    if (!isSafeSegment(group) || !isDeskRoot(group)) return null;
    if (!isSafeSegment(deskName)) return null;
    if (!isSafeSegment(fileName) || !fileName.endsWith(".json")) return null;
    return { group, deskName, fileName };
}

// Combine one desk's local and pushed signal files. Entries are keyed by file
// name. When both sides hold the same file, the one with the later signal time
// wins (ties keep the local copy); entries that fail to parse lose to valid ones.
// local: [{ name, parsed|null, timeMs }]; pushed: [{ name, raw, timeMs }].
export function mergeSignalEntries(local, pushed) {
    const merged = new Map();
    for (const entry of local || []) merged.set(entry.name, { ...entry, source: "local" });
    for (const file of pushed || []) {
        let parsed = null;
        try { parsed = JSON.parse(file.raw); } catch {}
        if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) parsed = null;
        const candidate = { name: file.name, parsed, timeMs: signalTime(parsed, file.timeMs), source: "pushed" };
        const existing = merged.get(file.name);
        if (!existing ||
            (existing.parsed === null && candidate.parsed !== null) ||
            (candidate.parsed !== null && candidate.timeMs > existing.timeMs)) {
            merged.set(file.name, candidate);
        }
    }
    return [...merged.values()];
}

// Group pushed files as deskId ("<group>/<desk>") -> { group, deskName, files }.
export function groupPushedSignals(files) {
    const desks = new Map();
    for (const file of files || []) {
        const deskId = `${file.group}/${file.deskName}`;
        let desk = desks.get(deskId);
        if (!desk) {
            desk = { group: file.group, deskName: file.deskName, files: [] };
            desks.set(deskId, desk);
        }
        desk.files.push({ name: file.fileName, raw: file.raw, timeMs: file.timeMs });
    }
    return desks;
}

// Run git without a shell. Never rejects: resolves { ok, code, stdout, stderr }.
export function runGit(gitPath, cwd, args, { timeoutMs = READ_TIMEOUT_MS, input = null } = {}) {
    return new Promise((resolve) => {
        let settled = false;
        let timer = null;
        const finish = (result) => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            resolve(result);
        };
        let child;
        try {
            child = spawn(gitPath, args, {
                cwd,
                windowsHide: true,
                stdio: [input === null ? "ignore" : "pipe", "pipe", "pipe"],
                env: {
                    ...process.env,
                    GIT_TERMINAL_PROMPT: "0",
                    GCM_INTERACTIVE: "never",
                    GIT_OPTIONAL_LOCKS: "0",
                    LC_ALL: "C",
                },
            });
        } catch (error) {
            finish({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: String(error?.message || error) });
            return;
        }
        const chunks = [];
        let size = 0;
        let stderr = "";
        timer = setTimeout(() => {
            try { child.kill(); } catch {}
            finish({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: "timeout" });
        }, timeoutMs);
        child.stdout.on("data", (chunk) => {
            size += chunk.length;
            if (size > MAX_GIT_OUTPUT_BYTES) {
                try { child.kill(); } catch {}
                finish({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: "output too large" });
                return;
            }
            chunks.push(chunk);
        });
        child.stderr.on("data", (chunk) => {
            if (stderr.length < 4096) stderr += chunk.toString("utf8");
        });
        child.on("error", (error) => {
            finish({ ok: false, code: null, stdout: Buffer.alloc(0), stderr: String(error?.message || error) });
        });
        child.on("close", (code) => {
            finish({ ok: code === 0, code, stdout: Buffer.concat(chunks), stderr });
        });
        if (input !== null) {
            child.stdin.on("error", () => {});
            child.stdin.end(input);
        }
    });
}

function isSafeRefPart(value) {
    return typeof value === "string" && value.length > 0 && !value.startsWith("-") &&
        !/[\0\s~^:?*[\\]/.test(value) && !value.includes("..");
}

// Parse `git diff-tree -r -z` raw output into added/modified regular files.
export function parseDiffTreeRaw(buffer) {
    const fields = buffer.toString("utf8").split("\0");
    const changes = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
        const meta = fields[i];
        const path = fields[i + 1];
        const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])\d*$/.exec(meta);
        if (!m) break;
        const [, , newMode, , newOid, status] = m;
        if ((status === "A" || status === "M") && (newMode === "100644" || newMode === "100755")) {
            changes.push({ path, oid: newOid });
        }
    }
    return changes;
}

// Parse `git cat-file --batch` output: "<oid> <type> <size>\n<content>\n" per
// object, or "<oid> missing\n".
export function parseCatFileBatch(buffer) {
    const objects = new Map();
    let pos = 0;
    while (pos < buffer.length) {
        const nl = buffer.indexOf(0x0a, pos);
        if (nl === -1) break;
        const header = buffer.subarray(pos, nl).toString("utf8").split(" ");
        pos = nl + 1;
        if (header.length !== 3) continue;
        const [oid, type, sizeText] = header;
        const size = Number(sizeText);
        if (!Number.isInteger(size) || size < 0 || pos + size > buffer.length) break;
        if (type === "blob") objects.set(oid, buffer.subarray(pos, pos + size));
        pos += size + 1;
    }
    return objects;
}

// Read signals pushed to the current branch's upstream but not yet merged into
// HEAD. Returns { status, ref, files, fetched } and never throws.
// status: ok | up-to-date | git-missing | not-a-repo | detached | no-upstream |
//         no-merge-base | read-failed. `fetched` is false when the fetch failed
//         and the (possibly stale) remote-tracking ref was read instead.
export async function readPushedSignals({ gitPath, workshopDir, isDeskRoot, fetch = true, git = runGit }) {
    const empty = (status, extra = {}) => ({ status, ref: null, files: [], fetched: false, ...extra });
    if (!gitPath) return empty("git-missing");

    const top = await git(gitPath, workshopDir, ["rev-parse", "--show-prefix"]);
    if (!top.ok) return empty("not-a-repo");
    const prefix = top.stdout.toString("utf8").split(/\r?\n/)[0] || "";
    const head = await git(gitPath, workshopDir, ["symbolic-ref", "-q", "HEAD"]);
    const headRef = head.ok ? head.stdout.toString("utf8").trim() : "";
    if (!headRef.startsWith("refs/heads/")) return empty("detached");

    const upstream = await git(gitPath, workshopDir, [
        "for-each-ref", "--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", headRef,
    ]);
    const [remote = "", remoteRef = "", trackingRef = ""] = upstream.ok
        ? upstream.stdout.toString("utf8").replace(/\r?\n$/, "").split("\0")
        : [];
    if (!trackingRef || !isSafeRefPart(trackingRef)) return empty("no-upstream");
    const ref = trackingRef.replace(/^refs\/(remotes|heads)\//, "");

    let fetched = false;
    if (fetch && remote && remote !== "." && isSafeRefPart(remote) && isSafeRefPart(remoteRef) &&
        trackingRef.startsWith("refs/remotes/")) {
        const result = await git(gitPath, workshopDir, [
            "-c", "gc.auto=0", "-c", "maintenance.auto=false",
            "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head",
            remote, `+${remoteRef}:${trackingRef}`,
        ], { timeoutMs: FETCH_TIMEOUT_MS });
        fetched = result.ok;
    }

    const tip = await git(gitPath, workshopDir, ["rev-parse", "--verify", "--quiet", `${trackingRef}^{commit}`]);
    if (!tip.ok) return empty("no-upstream", { ref, fetched });
    const tipOid = tip.stdout.toString("utf8").trim();
    const base = await git(gitPath, workshopDir, ["merge-base", "HEAD", tipOid]);
    if (!base.ok) return empty("no-merge-base", { ref, fetched });
    const baseOid = base.stdout.toString("utf8").trim();
    if (baseOid === tipOid) return empty("up-to-date", { ref, fetched });

    const diff = await git(gitPath, workshopDir, [
        "diff-tree", "-r", "-z", "--no-renames", "--diff-filter=AM", baseOid, tipOid,
    ]);
    if (!diff.ok) return empty("read-failed", { ref, fetched });

    const wanted = [];
    for (const change of parseDiffTreeRaw(diff.stdout)) {
        if (!change.path.startsWith(prefix)) continue;
        const parsed = parseSignalPath(change.path.slice(prefix.length), isDeskRoot);
        if (parsed) wanted.push({ ...parsed, oid: change.oid, path: change.path });
        if (wanted.length >= MAX_PUSHED_FILES) break;
    }
    if (wanted.length === 0) return { status: "ok", ref, files: [], fetched };

    // Date each file by the newest upstream commit that changed it, so an
    // unrelated later push doesn't make an old undated signal look new.
    const history = await git(gitPath, workshopDir, [
        "-c", "core.quotePath=false",
        "log", "--format=@%ct", "--name-only", "--no-renames", "--diff-filter=AM",
        `${baseOid}..${tipOid}`, "--", ":(top)*/.signals/*.json",
    ]);
    const changedAtMs = history.ok ? parseLogNameOnly(history.stdout) : new Map();

    const blobs = await git(gitPath, workshopDir, ["cat-file", "--batch"], {
        input: wanted.map((w) => w.oid).join("\n") + "\n",
    });
    if (!blobs.ok) return empty("read-failed", { ref, fetched });
    const objects = parseCatFileBatch(blobs.stdout);

    const files = [];
    for (const w of wanted) {
        const blob = objects.get(w.oid);
        if (!blob || blob.length > MAX_SIGNAL_BYTES) continue;
        files.push({
            group: w.group,
            deskName: w.deskName,
            fileName: w.fileName,
            raw: blob.toString("utf8"),
            timeMs: changedAtMs.get(w.path) ?? 0,
        });
    }
    return { status: "ok", ref, files, fetched };
}

// Parse `git log --format=@%ct --name-only` (newest first) into
// path -> time (ms) of the newest commit that touched it.
export function parseLogNameOnly(buffer) {
    const times = new Map();
    let current = null;
    for (const line of buffer.toString("utf8").split(/\r?\n/)) {
        if (line.startsWith("@")) {
            const seconds = Number(line.slice(1));
            current = Number.isFinite(seconds) ? seconds * 1000 : null;
        } else if (line && current !== null && !times.has(line)) {
            times.set(line, current);
        }
    }
    return times;
}

// Per-workshop cache with a throttled background refresh. snapshot() never
// waits on git: it returns the last result and starts a refresh when the last
// one began at least intervalMs ago. refresh() waits (sharing any refresh
// already in flight).
export function createPushedSignalsSync({
    read = readPushedSignals,
    intervalMs = PUSHED_SIGNALS_INTERVAL_MS,
    now = Date.now,
} = {}) {
    const states = new Map();
    const stateFor = (key) => {
        let state = states.get(key);
        if (!state) {
            state = { lastStartedMs: -Infinity, inflight: null, result: null, checkedAtMs: null };
            states.set(key, state);
        }
        return state;
    };
    const start = (key, options) => {
        const state = stateFor(key);
        if (state.inflight) return state.inflight;
        state.lastStartedMs = now();
        state.inflight = (async () => {
            try {
                state.result = await read(options);
            } catch {
                state.result = { status: "read-failed", ref: null, files: [], fetched: false };
            }
            state.checkedAtMs = now();
            state.inflight = null;
            return state.result;
        })();
        return state.inflight;
    };
    return {
        snapshot(options) {
            const state = stateFor(options.workshopDir);
            if (!state.inflight && now() - state.lastStartedMs >= intervalMs) {
                start(options.workshopDir, options).catch(() => {});
            }
            return state.result ? { ...state.result, checkedAtMs: state.checkedAtMs } : null;
        },
        async refresh(options) {
            const result = await start(options.workshopDir, options);
            return { ...result, checkedAtMs: stateFor(options.workshopDir).checkedAtMs };
        },
    };
}
