import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    createPushedSignalsSync,
    groupPushedSignals,
    mergeSignalEntries,
    parseSignalPath,
    pushedSignalsEnabledByDefault,
    readPushedSignals,
} from "./pushed-signals.mjs";

const isDeskRoot = (name) => name === "desks" || name === "classroom" || name.toLowerCase().endsWith("-desks");

let gitPath = null;
try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    gitPath = "git";
} catch {}

function git(cwd, ...args) {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function writeSignal(root, rel, body) {
    const fp = join(root, rel);
    mkdirSync(join(fp, ".."), { recursive: true });
    writeFileSync(fp, JSON.stringify(body));
}

// origin (bare) <- workshop (shared checkout on master) and project (a desk's
// separate clone that pushes signals).
function makeWorkshop() {
    const root = mkdtempSync(join(tmpdir(), "cairn-pushed-"));
    const origin = join(root, "origin.git");
    const workshop = join(root, "workshop");
    const project = join(root, "project");
    git(root, "init", "--bare", "-b", "master", origin);
    git(root, "clone", "-q", origin, workshop);
    for (const dir of [workshop]) {
        git(dir, "config", "user.email", "t@example.com");
        git(dir, "config", "user.name", "t");
        git(dir, "config", "commit.gpgsign", "false");
    }
    writeSignal(workshop, "desks/forge/.signals/old.json", { signal_type: "execution", timestamp: "2026-01-01T00:00:00Z" });
    mkdirSync(join(workshop, "desks", "forge"), { recursive: true });
    git(workshop, "add", "-A");
    git(workshop, "commit", "-q", "-m", "init");
    git(workshop, "push", "-q", "-u", "origin", "master");
    git(root, "clone", "-q", origin, project);
    git(project, "config", "user.email", "p@example.com");
    git(project, "config", "user.name", "p");
    git(project, "config", "commit.gpgsign", "false");
    return { root, origin, workshop, project, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

function pushFromProject(project, rel, body, message = "signal") {
    writeSignal(project, rel, body);
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", message);
    git(project, "push", "-q", "origin", "HEAD:master");
}

function snapshotCheckout(dir) {
    return {
        head: git(dir, "rev-parse", "HEAD"),
        status: git(dir, "status", "--porcelain=v1", "--untracked-files=all"),
        index: readFileSync(join(dir, ".git", "index")).toString("base64"),
    };
}

test("parseSignalPath accepts desk signal files only", () => {
    assert.deepEqual(parseSignalPath("desks/forge/.signals/a.json", isDeskRoot),
        { group: "desks", deskName: "forge", fileName: "a.json" });
    assert.deepEqual(parseSignalPath("team-desks/forge/.signals/a.json", isDeskRoot)?.group, "team-desks");
    assert.equal(parseSignalPath("desks/forge/.signals/a.txt", isDeskRoot), null);
    assert.equal(parseSignalPath("desks/forge/journal/.signals/a.json", isDeskRoot), null);
    assert.equal(parseSignalPath("other/forge/.signals/a.json", isDeskRoot), null);
    assert.equal(parseSignalPath("desks/.hidden/.signals/a.json", isDeskRoot), null);
    assert.equal(parseSignalPath("desks/forge/.signals/.a.json", isDeskRoot), null);
});

test("mergeSignalEntries keeps the newer copy of a shared file and adds pushed-only files", () => {
    const local = [
        { name: "same.json", parsed: { v: "local", timestamp: "2026-01-01T00:00:00Z" }, timeMs: Date.parse("2026-01-01T00:00:00Z") },
        { name: "mine.json", parsed: { v: "mine" }, timeMs: 5 },
    ];
    const pushed = [
        { name: "same.json", raw: JSON.stringify({ v: "pushed", timestamp: "2026-02-01T00:00:00Z" }), timeMs: 0 },
        { name: "new.json", raw: JSON.stringify({ v: "new" }), timeMs: 42 },
        { name: "mine.json", raw: "not json", timeMs: 99 },
    ];
    const byName = Object.fromEntries(mergeSignalEntries(local, pushed).map((e) => [e.name, e]));
    assert.equal(byName["same.json"].parsed.v, "pushed");
    assert.equal(byName["new.json"].timeMs, 42);
    assert.equal(byName["mine.json"].parsed.v, "mine");
    assert.equal(Object.keys(byName).length, 3);

    const tie = mergeSignalEntries(
        [{ name: "t.json", parsed: { v: "local" }, timeMs: 10 }],
        [{ name: "t.json", raw: JSON.stringify({ v: "pushed" }), timeMs: 10 }]);
    assert.equal(tie[0].parsed.v, "local");
});

test("groupPushedSignals keys desks by group and name", () => {
    const grouped = groupPushedSignals([
        { group: "desks", deskName: "forge", fileName: "a.json", raw: "{}", timeMs: 1 },
        { group: "team-desks", deskName: "forge", fileName: "b.json", raw: "{}", timeMs: 2 },
        { group: "desks", deskName: "forge", fileName: "c.json", raw: "{}", timeMs: 3 },
    ]);
    assert.deepEqual([...grouped.keys()], ["desks/forge", "team-desks/forge"]);
    assert.equal(grouped.get("desks/forge").files.length, 2);
});

test("WORKSHOP_PULL_SIGNALS opt-out values", () => {
    assert.equal(pushedSignalsEnabledByDefault(undefined), true);
    assert.equal(pushedSignalsEnabledByDefault("on"), true);
    for (const v of ["off", "0", "false", "NO", " disabled "]) assert.equal(pushedSignalsEnabledByDefault(v), false);
});

test("sync throttles background refreshes and never blocks a snapshot", async () => {
    let clock = 0;
    let calls = 0;
    let release;
    const sync = createPushedSignalsSync({
        intervalMs: 60_000,
        now: () => clock,
        read: () => { calls++; return new Promise((resolve) => { release = () => resolve({ status: "ok", ref: "origin/master", files: [], fetched: true }); }); },
    });
    const opts = { workshopDir: "/w" };
    assert.equal(sync.snapshot(opts), null);
    assert.equal(calls, 1);
    clock = 120_000;
    sync.snapshot(opts); // still in flight: no second git run
    assert.equal(calls, 1);
    release();
    await new Promise((r) => setImmediate(r));
    assert.equal(sync.snapshot(opts).status, "ok"); // last start was at 0, now 120s: refresh again
    assert.equal(calls, 2);
    release();
    await new Promise((r) => setImmediate(r));
    clock = 150_000;
    sync.snapshot(opts);
    assert.equal(calls, 2, "within the interval");
    clock = 180_000;
    sync.snapshot(opts);
    assert.equal(calls, 3);
    release();
});

test("sync swallows reader failures", async () => {
    const sync = createPushedSignalsSync({ read: async () => { throw new Error("boom"); } });
    const result = await sync.refresh({ workshopDir: "/w" });
    assert.equal(result.status, "read-failed");
    assert.deepEqual(result.files, []);
});

test("missing git, non-repo, and no upstream degrade quietly", { skip: !gitPath }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "cairn-norepo-"));
    try {
        assert.equal((await readPushedSignals({ gitPath: null, workshopDir: dir, isDeskRoot })).status, "git-missing");
        assert.equal((await readPushedSignals({ gitPath: join(dir, "no-such-git"), workshopDir: dir, isDeskRoot })).status, "not-a-repo");
        assert.equal((await readPushedSignals({ gitPath, workshopDir: dir, isDeskRoot })).status, "not-a-repo");
        git(dir, "init", "-q", "-b", "master");
        assert.equal((await readPushedSignals({ gitPath, workshopDir: dir, isDeskRoot })).status, "no-upstream");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("reads pushed signals without touching HEAD, index, or working tree", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        pushFromProject(w.project, "desks/forge/.signals/pushed.json",
            { signal_type: "escalation", timestamp: "2026-03-01T00:00:00Z" });
        pushFromProject(w.project, "team-desks/scout/.signals/hello.json", { signal_type: "execution" });
        pushFromProject(w.project, "desks/forge/notes.md", "not a signal");
        // A CLI desk is mid-work in the shared checkout: dirty file, unpushed
        // local commit, and a held index.lock.
        writeSignal(w.workshop, "desks/forge/.signals/local.json", { signal_type: "execution" });
        writeFileSync(join(w.workshop, "desks", "forge", "wip.md"), "wip");
        git(w.workshop, "add", "desks/forge/.signals/local.json");
        git(w.workshop, "commit", "-q", "-m", "local ahead");
        writeFileSync(join(w.workshop, "desks", "forge", "wip.md"), "wip 2");
        const before = snapshotCheckout(w.workshop);
        writeFileSync(join(w.workshop, ".git", "index.lock"), "");

        const result = await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot });

        assert.ok(existsSync(join(w.workshop, ".git", "index.lock")), "index.lock left alone");
        rmSync(join(w.workshop, ".git", "index.lock"));
        assert.deepEqual(snapshotCheckout(w.workshop), before);
        assert.equal(existsSync(join(w.workshop, ".git", "FETCH_HEAD")), false);
        assert.equal(result.status, "ok");
        assert.equal(result.fetched, true);
        assert.equal(result.ref, "origin/master");
        const names = result.files.map((f) => `${f.group}/${f.deskName}/${f.fileName}`).sort();
        assert.deepEqual(names, ["desks/forge/pushed.json", "team-desks/scout/hello.json"]);
        const pushed = result.files.find((f) => f.fileName === "pushed.json");
        assert.equal(JSON.parse(pushed.raw).signal_type, "escalation");
        assert.ok(pushed.timeMs > 0);
    } finally {
        w.cleanup();
    }
});

test("reports up-to-date and does not resurrect locally deleted signals", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        assert.equal((await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot })).status, "up-to-date");
        // Upstream changes something unrelated; the desk deletes old.json locally.
        pushFromProject(w.project, "README.md", "hi");
        rmSync(join(w.workshop, "desks", "forge", ".signals", "old.json"));
        const result = await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot });
        assert.equal(result.status, "ok");
        assert.deepEqual(result.files, []);
    } finally {
        w.cleanup();
    }
});

test("falls back to the remote-tracking ref when the fetch fails", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        pushFromProject(w.project, "desks/forge/.signals/pushed.json", { signal_type: "execution" });
        git(w.workshop, "fetch", "-q");
        git(w.workshop, "remote", "set-url", "origin", join(w.root, "gone.git"));
        const result = await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot });
        assert.equal(result.fetched, false);
        assert.equal(result.status, "ok");
        assert.deepEqual(result.files.map((f) => f.fileName), ["pushed.json"]);
    } finally {
        w.cleanup();
    }
});

test("handles a workshop root nested inside the repository", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        pushFromProject(w.project, "room/desks/forge/.signals/nested.json", { signal_type: "execution" });
        pushFromProject(w.project, "desks/forge/.signals/outside.json", { signal_type: "execution" });
        mkdirSync(join(w.workshop, "room"), { recursive: true });
        const result = await readPushedSignals({ gitPath, workshopDir: join(w.workshop, "room"), isDeskRoot });
        assert.deepEqual(result.files.map((f) => `${f.group}/${f.deskName}/${f.fileName}`), ["desks/forge/nested.json"]);
    } finally {
        w.cleanup();
    }
});

test("detached HEAD is skipped", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        git(w.workshop, "checkout", "-q", "--detach");
        assert.equal((await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot })).status, "detached");
    } finally {
        w.cleanup();
    }
});

test("a non-string timestamp falls back instead of throwing", () => {
    const hostile = JSON.stringify({ signal_type: "execution", timestamp: { toString: null } });
    const [entry] = mergeSignalEntries(null, [{ name: "x.json", raw: hostile, timeMs: 7 }]);
    assert.equal(entry.timeMs, 7);
});

test("dates each pushed file by the upstream commit that last changed it", { skip: !gitPath }, async () => {
    const w = makeWorkshop();
    try {
        const at = (iso) => ({ ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
        writeSignal(w.project, "desks/forge/.signals/undated.json", { signal_type: "execution" });
        execFileSync("git", ["add", "-A"], { cwd: w.project });
        execFileSync("git", ["commit", "-q", "-m", "signal"], { cwd: w.project, env: at("2026-03-01T00:00:00Z") });
        writeFileSync(join(w.project, "README.md"), "later, unrelated");
        execFileSync("git", ["add", "-A"], { cwd: w.project });
        execFileSync("git", ["commit", "-q", "-m", "later"], { cwd: w.project, env: at("2026-03-05T00:00:00Z") });
        git(w.project, "push", "-q", "origin", "HEAD:master");
        const result = await readPushedSignals({ gitPath, workshopDir: w.workshop, isDeskRoot });
        assert.equal(result.files.length, 1);
        assert.equal(result.files[0].timeMs, Date.parse("2026-03-01T00:00:00Z"));
    } finally {
        w.cleanup();
    }
});