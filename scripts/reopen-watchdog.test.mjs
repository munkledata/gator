import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parsePlist } from "plist";

// The production Mac's reopen watchdog (docs/PROD_OPS.md, section 1). No test runs the real script.
// Each fake Mac gets its own copy in a temporary folder, and in it:
// - ps, curl, open, date and id are fakes that record each call and answer from files the test writes;
// - the only real tools are awk, which reads the process list, and mkdir, mv and chmod, which the
//   script uses only inside HOME;
// - the app path names a folder that does not exist, so opening it could never start a real Gator;
// - bash's built-in kill is turned off and PATH holds only tripwires, so a bare command fails the test
//   instead of running: kill, launchctl, lsof, sleep and the like hit a tripwire, and others are not found;
// - HOME is a fresh, empty folder.
// Before a fake Mac writes any file, testCopy() refuses a script whose code (comment lines aside) says
// kill in any form, has one of the banned words below (launchctl, osascript, exec and the like) or names
// a program in /bin, /sbin, /usr/bin or /usr/sbin other than the nine above, and a copy that still names
// the real path of a faked tool, or the real app.
// Fixture process IDs are 100000 or more, above the highest one macOS gives out, so even a signal that
// slipped through could not reach a real process.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const watchdogDirectory = path.join(repositoryRoot, "docs/ops/watchdog");
const scriptPath = path.join(watchdogDirectory, "gator-reopen.sh");
const launchAgentPath = path.join(watchdogDirectory, "com.gator.reopen.plist");
const runbookPath = path.join(repositoryRoot, "docs/OPERATOR_RUNBOOK.md");

const REAL_APP = "/Applications/Gator.app";
const TEST_APP = "/nonexistent-gator-reopen-test/Gator.app";
// The tools a copy runs as fakes, and the only other ones the script may name. Those four only make
// a folder, move a file and set modes inside the temporary HOME, or read text.
const FAKED_TOOLS = ["/bin/ps", "/usr/bin/curl", "/usr/bin/open", "/bin/date", "/usr/bin/id"];
const REAL_TOOLS = ["/usr/bin/awk", "/bin/mkdir", "/bin/mv", "/bin/chmod"];
// Words that no test copy's code may have, besides kill in any form (testCopy() checks them). The last
// four could point a bare command at a real program despite the tripwire PATH.
const BANNED_WORDS = [
    ...["launchctl", "osascript", "pkill", "killall", "pgrep", "lsof", "xargs", "sqlite3", "sleep"],
    ...["eval", "exec", "sudo", "PATH", "command", "cd", "source"]
];
// Everything that could signal, stop or start a process or read Gator's data, then every tool the
// script names by path, so that a bare use of one is caught too.
const TRIPWIRES = [
    ...["launchctl", "pkill", "killall", "pgrep", "lsof", "xargs", "osascript", "sqlite3", "kill", "sleep"],
    ...["ps", "curl", "open", "date", "id", "awk", "grep", "sed", "cat", "rm", "mkdir", "mv", "chmod"]
];
const PONG = '{"status":200,"message":"Success","data":{"pong":true}}';
const LOG_PREFIX = "2026-10-21T12:00:00Z gator-reopen: ";
const T0 = 1_792_584_000; // 2026-10-21T12:00:00Z
// What the fake curl does for each word the script logs about a ping.
const PINGS = {
    ok: { exit: 0, body: PONG },
    refused: { exit: 7, body: "" },
    timeout: { exit: 28, body: "" },
    "wrong-answer": { exit: 0, body: '{"pong":true}' },
    "no-answer": { exit: 52, body: "" }
};
// Every line the watchdog may write after its timestamp and name.
const LOG_LINES = [
    /^watching$/,
    /^gator=healthy$/,
    /^gator=not-answering; ping=(?:refused|timeout|wrong-answer|no-answer)$/,
    /^gator=not-running$/,
    /^reopened; reopens-in-24h=[1-3]$/,
    /^reopen-failed; open-exit=[0-9]+$/,
    /^waiting; reason=gator-processes-still-exiting$/,
    /^waiting; reason=more-than-one-gator$/,
    /^waiting; reason=port-in-use; ping=(?:ok|timeout|wrong-answer|no-answer)$/,
    /^needs-a-person; reason=too-many-reopens$/,
    /^needs-a-person; reason=no-gator-data-folder$/,
    /^check-failed; reason=process-list$/
];

// Each fake first records "<name> <arguments>" in $CALLS, then answers from the files in $SCENARIO.
const FAKES = {
    ps: String.raw`[ -e "$SCENARIO/ps-fail" ] && exit 1
[ "$*" = "-axww -o pid=,uid=,comm=" ] || exit 99
while IFS="|" read -r pid uid comm; do printf "%6s %5s %s\n" "$pid" "$uid" "$comm"; done < "$SCENARIO/procs"`,
    curl: String.raw`read -r status < "$SCENARIO/ping-exit"
[ "$status" != 0 ] || printf "%s" "$(< "$SCENARIO/ping-body")"
exit "$status"`,
    open: String.raw`read -r status < "$SCENARIO/open-exit"
exit "$status"`,
    date: String.raw`case "$*" in
    +%s) read -r now < "$SCENARIO/now"; printf "%s\n" "$now" ;;
    "-u +%Y-%m-%dT%H:%M:%SZ") printf "%s\n" 2026-10-21T12:00:00Z ;;
    *) exit 99 ;;
esac`,
    id: String.raw`[ "$*" = -u ] || exit 99
read -r uid < "$SCENARIO/uid"
printf "%s\n" "$uid"`
};

// Two processes that are always there, so that the process list is never empty.
const BACKGROUND = ["100000|0|/sbin/launchd", "100001|501|/usr/bin/caffeinate"];

// Gator's processes as ps lists them: the main program, three Electron helpers (GPU, renderer and
// network), its daemon (also a "Gator Helper") and gator-rcs.
function gator(pid, uid = 501) {
    const helper = kind => `${TEST_APP}/Contents/Frameworks/Gator Helper${kind}.app/Contents/MacOS/Gator Helper${kind}`;
    return [
        `${pid}|${uid}|${TEST_APP}/Contents/MacOS/Gator`,
        `${pid + 1}|${uid}|${helper(" (GPU)")}`,
        `${pid + 2}|${uid}|${helper(" (Renderer)")}`,
        `${pid + 3}|${uid}|${helper("")}`,
        `${pid + 4}|${uid}|${helper("")}`,
        `${pid + 5}|${uid}|${TEST_APP}/Contents/Resources/appResources/macos/daemons/gator-rcs/arm64/gator-rcs`
    ];
}

// Gator's daemon on its own: the main process has gone, but the daemon is still exiting.
const daemonOnly = pid => gator(pid).slice(4, 5);

const temporaryRoots = [];

afterEach(() => {
    for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function lines(file) {
    return fs.existsSync(file) ? fs.readFileSync(file, "utf8").split("\n").slice(0, -1) : [];
}

const modeOf = file => fs.statSync(file).mode & 0o777;
const callsOf = (calls, tool) => calls.filter(call => call.split(" ")[0] === tool);
const record = name => `printf "%s %s\\n" "${name}" "$*" >> "$CALLS"`;

function writeTool(file, name, body) {
    fs.writeFileSync(file, `#!/bin/bash\n${record(name)}\n${body}\n`, { mode: 0o700 });
}

// The copy a fake Mac runs: the app path and the faked tools swapped for test ones, and bash's
// built-in kill turned off on line 2, so that a bare kill reaches the tripwire on PATH. It throws,
// so that the copy is never written, when the script's code says kill in any form, has a banned word
// or names a program in /bin, /sbin, /usr/bin or /usr/sbin outside FAKED_TOOLS and REAL_TOOLS, or when
// the copy still names the real path of a faked tool, or the real app.
function testCopy(fakes, script = fs.readFileSync(scriptPath, "utf8")) {
    const code = script
        .split("\n")
        .filter(line => !line.trimStart().startsWith("#"))
        .join("\n");
    if (/kill/i.test(code)) throw new Error("the test copy of gator-reopen.sh would say kill");
    for (const word of BANNED_WORDS) {
        if (new RegExp(`\\b${word}\\b`).test(code)) {
            throw new Error(`the test copy of gator-reopen.sh would use ${word}`);
        }
    }
    for (const [tool] of code.matchAll(/(?<![\w./-])\/(?:usr\/)?s?bin\/[\w.-]+/g)) {
        if (!FAKED_TOOLS.includes(tool) && !REAL_TOOLS.includes(tool)) {
            throw new Error(`the test copy of gator-reopen.sh would run ${tool}`);
        }
    }
    let copy = script.replaceAll(REAL_APP, TEST_APP);
    for (const tool of FAKED_TOOLS) copy = copy.replaceAll(`${tool} `, `${fakes}/${path.basename(tool)} `);
    for (const real of [REAL_APP, ...FAKED_TOOLS]) {
        if (copy.includes(real)) throw new Error(`the test copy of gator-reopen.sh still names ${real}`);
    }
    const copyLines = copy.split("\n");
    copyLines.splice(1, 0, "enable -n kill");
    return copyLines.join("\n");
}

// A fake Mac: a temporary HOME (with Gator's data folder unless dataFolder is false), the fakes, the
// tripwires and the scenario files. Its first check runs at T0 and each later one 30 s after the one
// before, unless the test says otherwise. Gator runs and answers until a test changes that. Only the
// harness's own test passes a script, in place of the real one.
function makeMac({ dataFolder = true, script } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-reopen-test-"));
    temporaryRoots.push(root);
    const home = path.join(root, "home");
    const fakes = path.join(root, "fakes");
    const tripwires = path.join(root, "tripwires");
    const scenario = path.join(root, "scenario");
    const callsFile = path.join(root, "calls");
    const copy = path.join(root, "gator-reopen.sh");
    const support = path.join(home, "Library", "Application Support");
    const logFile = path.join(home, "Library", "Logs", "gator-reopen.log");
    // First, so that a refused copy leaves nothing but the empty temporary folder.
    const copyText = testCopy(fakes, script);
    for (const folder of [path.dirname(logFile), support, fakes, tripwires, scenario]) {
        fs.mkdirSync(folder, { recursive: true });
    }
    if (dataFolder) fs.mkdirSync(path.join(support, "gator-server"));
    for (const [name, body] of Object.entries(FAKES)) writeTool(path.join(fakes, name), name, body);
    for (const name of TRIPWIRES) writeTool(path.join(tripwires, name), `TRIPWIRE ${name}`, "exit 99");
    fs.writeFileSync(copy, copyText);
    fs.writeFileSync(callsFile, "");
    const current = { procs: gator(100101), ping: "ok", openExit: 0, uid: 501 };
    let now = T0 - 30;
    return {
        copy,
        tripwires,
        dataFolder: path.join(support, "gator-server"),
        logFile,
        stateFolder: path.join(support, "gator-reopen"),
        stateFile: path.join(support, "gator-reopen", "state"),
        calls: () => lines(callsFile),
        log: () => lines(logFile),
        // One run of the copy. Gator's processes, the ping (a word from PINGS, or { exit, body }), the
        // exit status of open and the user ID stay as the last check left them unless changed here;
        // psFail and psEmpty apply to this check only.
        check({ after = 30, at, psFail = false, psEmpty = false, ...changes } = {}) {
            Object.assign(current, changes);
            now = at ?? now + after;
            const ping = typeof current.ping === "string" ? PINGS[current.ping] : current.ping;
            const processes = psEmpty ? [] : [...BACKGROUND, ...current.procs];
            const files = {
                now: `${now}\n`,
                procs: processes.map(line => `${line}\n`).join(""),
                "ping-exit": `${ping.exit}\n`,
                "ping-body": ping.body,
                "open-exit": `${current.openExit}\n`,
                uid: `${current.uid}\n`
            };
            for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(scenario, name), text);
            fs.rmSync(path.join(scenario, "ps-fail"), { force: true });
            if (psFail) fs.writeFileSync(path.join(scenario, "ps-fail"), "");
            const logBefore = lines(logFile).length;
            const callsBefore = lines(callsFile).length;
            const result = spawnSync("/bin/bash", [copy], {
                cwd: home,
                encoding: "utf8",
                env: { HOME: home, PATH: tripwires, CALLS: callsFile, SCENARIO: scenario },
                timeout: 20_000
            });
            assert.equal(result.error, undefined, `the copy did not finish: ${result.error}`);
            assert.equal(result.stderr, "", "the copy must write nothing to stderr");
            assert.equal(result.stdout, "", "the copy must write nothing to stdout");
            const calls = lines(callsFile).slice(callsBefore);
            assert.deepEqual(
                calls.filter(call => call.startsWith("TRIPWIRE ")),
                [],
                "the copy ran a command it must not"
            );
            const logged = lines(logFile).slice(logBefore);
            for (const line of logged) assert.ok(line.startsWith(LOG_PREFIX), `unexpected log line: ${line}`);
            return { status: result.status, lines: logged.map(line => line.slice(LOG_PREFIX.length)), calls };
        }
    };
}

test("the watchdog folder holds exactly the script and its LaunchAgent, and the script parses", () => {
    assert.deepEqual(fs.readdirSync(watchdogDirectory).sort(), ["com.gator.reopen.plist", "gator-reopen.sh"]);
    // launchd runs the script with /bin/bash, so neither file needs an execute bit.
    for (const name of ["com.gator.reopen.plist", "gator-reopen.sh"]) {
        assert.equal(modeOf(path.join(watchdogDirectory, name)) & 0o111, 0, `${name} must not be executable`);
    }
    // bash -n only reads the script.
    const syntax = spawnSync("/bin/bash", ["-n", scriptPath], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
});

test("the LaunchAgent runs the script through bash at login and every 30 seconds under its own label", () => {
    // Not com.gator.watchdog (the retired job, still disabled in launchd's override database) and not
    // com.gator.server (Gator's own Auto Start file, which Erase All Local Gator Data deletes). No
    // KeepAlive, and launchd's own output goes nowhere, so the log holds only the script's fixed lines.
    assert.deepEqual(parsePlist(fs.readFileSync(launchAgentPath, "utf8")), {
        Label: "com.gator.reopen",
        ProgramArguments: ["/bin/bash", "/Users/bubbles/bin/gator-reopen.sh"],
        RunAtLoad: true,
        StandardErrorPath: "/dev/null",
        StandardOutPath: "/dev/null",
        StartInterval: 30
    });
});

test("the script pins Gator's exact identity, port and answer, and can neither signal nor stop anything", () => {
    const code = fs
        .readFileSync(scriptPath, "utf8")
        .split("\n")
        .filter(line => !line.trimStart().startsWith("#"));
    const text = code.join("\n");
    const trimmed = code.map(line => line.trim());
    const runbookBody = /^# Expected exact body: (.+)$/m.exec(fs.readFileSync(runbookPath, "utf8"))?.[1];
    assert.equal(runbookBody, PONG, "the runbook's exact ping body");
    for (const line of [
        "set -u",
        "umask 077",
        "OWNER_UID=501",
        "APP=/Applications/Gator.app",
        "MAIN_EXE=/Applications/Gator.app/Contents/MacOS/Gator",
        "PING_URL=http://127.0.0.1:1235/api/v1/ping",
        `PONG='${runbookBody}'`,
        '[ "$(/usr/bin/id -u)" = "$OWNER_UID" ] || exit 2',
        `body="$(/usr/bin/curl -q --silent --noproxy '*' --max-time 5 "$PING_URL" 2>/dev/null)"`,
        'if [ ! -d "$DATA_DIR" ]; then',
        '/usr/bin/open "$APP" >/dev/null 2>&1'
    ]) {
        assert.ok(trimmed.includes(line), `the script must have this line: ${line}`);
    }
    for (const [name, value] of [
        ["STALE_AFTER", 90],
        ["MISSING_WAIT", 25],
        ["MAX_REOPENS", 3],
        ["REOPEN_WINDOW", 86400]
    ]) {
        const definitions = code.filter(line => line.startsWith(`${name}=`));
        assert.equal(definitions.length, 1, `${name} must be set once`);
        assert.match(definitions[0], new RegExp(`^${name}=${value}(?:\\s|$)`));
    }
    // The app is named only to awk, to find Gator's processes, and to open: the script never runs
    // Gator's program itself. Gator's data folder is only looked at, never made.
    const uses = name => [...text.matchAll(new RegExp(`\\$\\{?${name}\\b`, "g"))].length;
    assert.equal(uses("MAIN_EXE"), 1);
    assert.equal(uses("APP"), 2);
    assert.equal(uses("DATA_DIR"), 1);
    assert.equal(trimmed.filter(line => line.includes("/usr/bin/open")).length, 1);
    // None of the retired watchdog's mechanisms, and nothing that could signal or stop a process.
    assert.doesNotMatch(text, /kill/i, "no kill, pkill, killall or SIGKILL of any kind");
    for (const word of ["pgrep", "lsof", "xargs", "osascript", "sqlite3", "launchctl", "grep", "sleep"]) {
        assert.doesNotMatch(text, new RegExp(`\\b${word}\\b`), `the script must not use ${word}`);
    }
    for (const fragment of ["eval", "exec", "sudo", "localhost", "/tmp/", "config.db", "rcs.db", "chat.db"]) {
        assert.ok(!text.includes(fragment), `the script must not contain ${fragment}`);
    }
    // Only these programs by absolute path.
    const tools = new Set([...text.matchAll(/(?<![\w./-])\/(?:usr\/)?s?bin\/[\w.-]+/g)].map(match => match[0]));
    assert.deepEqual([...tools].sort(), [...FAKED_TOOLS, ...REAL_TOOLS].sort());
});

test("every test copy names no real tool or app, and a bare kill in it would reach a tripwire", () => {
    const mac = makeMac();
    const copy = fs.readFileSync(mac.copy, "utf8");
    assert.equal(copy.split("\n")[1], "enable -n kill");
    for (const real of [REAL_APP, ...FAKED_TOOLS]) assert.ok(!copy.includes(real), `the copy names ${real}`);
    // Only asks bash where kill would come from; nothing is run.
    const lookup = spawnSync("/bin/bash", ["-c", "enable -n kill; type -t kill; type -p kill"], {
        encoding: "utf8",
        env: { PATH: mac.tripwires }
    });
    assert.equal(lookup.stdout, `file\n${path.join(mac.tripwires, "kill")}\n`, lookup.stderr);
});

test("the harness refuses a copy that could reach a real tool before it writes any file", () => {
    const script = fs.readFileSync(scriptPath, "utf8");
    // Each line goes where it would run first, but no such copy is ever written, let alone run.
    for (const [line, reason] of [
        ["/usr/bin/killall Gator", /would say kill/],
        [`osascript -e 'tell application "Gator" to activate'`, /would use osascript/],
        ["/bin/launchctl kickstart -k gui/501/com.gator.reopen", /would use launchctl/],
        ["PATH=/usr/bin:/bin", /would use PATH/],
        ["/usr/bin/true", /would run \/usr\/bin\/true/]
    ]) {
        const unsafe = script.replace("\numask 077\n", `\numask 077\n${line}\n`);
        assert.notEqual(unsafe, script, "the script must still have its umask line");
        assert.throws(() => makeMac({ script: unsafe }), reason, line);
        // makeMac() made its temporary folder, then refused before writing anything into it.
        assert.deepEqual(fs.readdirSync(temporaryRoots.at(-1)), [], line);
    }
});

test("a healthy Gator is left alone, and the first check says it is watching", () => {
    const mac = makeMac();
    const ping = "curl -q --silent --noproxy * --max-time 5 http://127.0.0.1:1235/api/v1/ping";
    const first = mac.check();
    assert.equal(first.status, 0);
    assert.deepEqual(first.lines, ["watching", "gator=healthy"]);
    assert.deepEqual(callsOf(first.calls, "curl"), [ping]);
    assert.deepEqual(callsOf(first.calls, "open"), []);
    assert.equal(
        fs.readFileSync(mac.stateFile, "utf8"),
        `last_check=${T0}\nmissing_since=0\nreopens=\nlast_state=healthy\n`
    );
    // A healthy check only reads (the user ID, the time, the process list and one ping) and logs nothing.
    const second = mac.check();
    assert.equal(second.status, 0);
    assert.deepEqual(second.lines, []);
    assert.deepEqual(second.calls, ["id -u", "date +%s", "ps -axww -o pid=,uid=,comm=", ping, "date +%s"]);
    // The log, the state file and its folder are owner-only, and the log is again after each change.
    assert.equal(modeOf(mac.logFile), 0o600);
    assert.equal(modeOf(mac.stateFile), 0o600);
    assert.equal(modeOf(mac.stateFolder), 0o700);
    fs.chmodSync(mac.logFile, 0o644);
    assert.deepEqual(mac.check({ ping: "timeout" }).lines, ["gator=not-answering; ping=timeout"]);
    assert.equal(modeOf(mac.logFile), 0o600);
});

test("Gator is reopened only after two checks at least 25 seconds apart both find it gone", () => {
    const mac = makeMac();
    mac.check();
    const gone = mac.check({ procs: [], ping: "refused" });
    assert.deepEqual(gone.lines, ["gator=not-running"]);
    assert.deepEqual(callsOf(gone.calls, "curl"), []);
    assert.deepEqual(callsOf(gone.calls, "open"), []);
    const tooSoon = mac.check({ after: 24 });
    assert.deepEqual(tooSoon.lines, []);
    assert.deepEqual(callsOf(tooSoon.calls, "open"), []);
    const reopened = mac.check({ after: 1 });
    assert.deepEqual(reopened.lines, ["reopened; reopens-in-24h=1"]);
    assert.deepEqual(callsOf(reopened.calls, "open"), [`open ${TEST_APP}`]);
    // The new Gator answers once its daemon is up; until then that is only noted.
    assert.deepEqual(mac.check({ procs: gator(100201) }).lines, ["gator=not-answering; ping=refused"]);
    assert.deepEqual(mac.check({ ping: "ok" }).lines, ["gator=healthy"]);
    assert.equal(callsOf(mac.calls(), "open").length, 1);
});

test("Gator's own restart is not raced: a new Gator on the next check cancels the reopen", () => {
    const mac = makeMac();
    mac.check();
    // Full Restart, Reset App and Restart in Terminal leave no main process for a moment.
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["gator=not-running"]);
    assert.deepEqual(mac.check({ procs: gator(100201), ping: "ok" }).lines, ["gator=healthy"]);
    // A Gator that ran in between cleared the count, so a later miss starts a new one.
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["gator=not-running"]);
    assert.deepEqual(mac.check({ procs: gator(100301), ping: "ok", after: 20 }).lines, ["gator=healthy"]);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
});

test("nothing is reopened while a Gator process is left or anything answers on port 1235", () => {
    // The main process has gone, but its daemon is still exiting.
    const mac = makeMac();
    mac.check();
    assert.deepEqual(mac.check({ procs: daemonOnly(100101), ping: "refused" }).lines, ["gator=not-running"]);
    const leftover = mac.check();
    assert.deepEqual(leftover.lines, ["waiting; reason=gator-processes-still-exiting"]);
    assert.deepEqual(callsOf(leftover.calls, "curl"), []);
    assert.deepEqual(mac.check().lines, []);
    assert.deepEqual(mac.check({ procs: [] }).lines, ["reopened; reopens-in-24h=1"]);
    assert.equal(callsOf(mac.calls(), "open").length, 1);

    // Nothing of Gator is left, but something else answers on the port.
    const other = makeMac();
    other.check();
    other.check({ procs: [], ping: "timeout" });
    assert.deepEqual(other.check().lines, ["waiting; reason=port-in-use; ping=timeout"]);
    assert.deepEqual(other.check({ ping: "ok" }).lines, []);
    assert.deepEqual(callsOf(other.calls(), "open"), []);
});

test("a missing data folder is never answered with a reopen", () => {
    const mac = makeMac({ dataFolder: false });
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["watching", "gator=not-running"]);
    const blocked = mac.check();
    assert.deepEqual(blocked.lines, ["needs-a-person; reason=no-gator-data-folder"]);
    assert.deepEqual(callsOf(blocked.calls, "curl"), []);
    assert.deepEqual(mac.check().lines, []);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
    assert.equal(fs.existsSync(mac.dataFolder), false, "the watchdog must never make Gator's data folder");
    // Once the folder is back (at the end of a restore), the very next check opens Gator.
    fs.mkdirSync(mac.dataFolder);
    assert.deepEqual(mac.check().lines, ["reopened; reopens-in-24h=1"]);
});

test("at most three reopens in 24 hours, kept across a pause and cleared only by time or a deleted state file", () => {
    const mac = makeMac();
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["watching", "gator=not-running"]);
    const expected = [
        ["reopened; reopens-in-24h=1"],
        ["gator=not-running"],
        ["reopened; reopens-in-24h=2"],
        ["gator=not-running"],
        ["reopened; reopens-in-24h=3"],
        ["gator=not-running"],
        ["needs-a-person; reason=too-many-reopens"],
        [],
        [],
        [],
        []
    ];
    assert.deepEqual(
        expected.map(() => mac.check().lines),
        expected
    );
    assert.equal(callsOf(mac.calls(), "open").length, 3);
    // More than 90 s without a check (a pause, a login, the Mac asleep) starts the missing count
    // afresh, but the reopens still count.
    assert.deepEqual(mac.check({ after: 91 }).lines, ["watching", "gator=not-running"]);
    assert.deepEqual(mac.check().lines, ["needs-a-person; reason=too-many-reopens"]);
    // The first reopen (at the second check) still counts 86399 s later, and no longer at 86400 s.
    const firstReopen = T0 + 30;
    assert.deepEqual(mac.check({ at: firstReopen + 86369 }).lines, ["watching", "gator=not-running"]);
    assert.deepEqual(mac.check({ at: firstReopen + 86399 }).lines, ["needs-a-person; reason=too-many-reopens"]);
    assert.deepEqual(mac.check({ at: firstReopen + 86400 }).lines, ["reopened; reopens-in-24h=3"]);
    assert.equal(callsOf(mac.calls(), "open").length, 4);
    // Deleting the state file is the only other way to clear the count.
    fs.rmSync(mac.stateFile);
    assert.deepEqual(mac.check().lines, ["watching", "gator=not-running"]);
    assert.deepEqual(mac.check().lines, ["reopened; reopens-in-24h=1"]);
});

test("a failed open counts toward the limit and logs only its exit code", () => {
    const mac = makeMac();
    const first = mac.check({ procs: [], ping: "refused", openExit: 1 });
    assert.deepEqual(first.lines, ["watching", "gator=not-running"]);
    const expected = [
        ["reopen-failed; open-exit=1"],
        ["gator=not-running"],
        ["reopen-failed; open-exit=1"],
        ["gator=not-running"],
        ["reopen-failed; open-exit=1"],
        ["gator=not-running"],
        ["needs-a-person; reason=too-many-reopens"],
        []
    ];
    assert.deepEqual(
        expected.map(() => mac.check().lines),
        expected
    );
    assert.equal(callsOf(mac.calls(), "open").length, 3);
});

test("Gator is never opened while the state cannot be saved, so every reopen counts toward the limit", () => {
    const mac = makeMac();
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["watching", "gator=not-running"]);
    // From here on no check can save the state, as on a full disk.
    fs.chmodSync(mac.stateFolder, 0o500);
    try {
        assert.throws(() => fs.accessSync(mac.stateFolder, fs.constants.W_OK), { code: "EACCES" });
        // The checks 30, 60 and 90 s later each get as far as the ping, then stop at the save.
        for (let index = 0; index < 3; index += 1) {
            const result = mac.check();
            assert.deepEqual(result.lines, []);
            assert.equal(callsOf(result.calls, "curl").length, 1);
            assert.deepEqual(callsOf(result.calls, "open"), []);
        }
    } finally {
        fs.chmodSync(mac.stateFolder, 0o700);
    }
});

test("a Gator that does not answer yet is only noted, never reopened, however long that lasts", () => {
    const mac = makeMac();
    assert.deepEqual(mac.check({ ping: "refused" }).lines, ["watching", "gator=not-answering; ping=refused"]);
    // Ten minutes of failed pings of every kind add nothing.
    const words = ["refused", "timeout", "no-answer", "wrong-answer"];
    for (let index = 0; index < 20; index += 1) {
        assert.deepEqual(mac.check({ ping: words[index % words.length] }).lines, []);
    }
    const tools = new Set(mac.calls().map(call => call.split(" ")[0]));
    assert.deepEqual([...tools].sort(), ["curl", "date", "id", "ps"]);
});

test("a running Gator that stops answering is noted once and never reopened, and a good ping clears it", () => {
    const mac = makeMac();
    mac.check();
    assert.deepEqual(mac.check({ ping: "timeout" }).lines, ["gator=not-answering; ping=timeout"]);
    for (let index = 0; index < 5; index += 1) assert.deepEqual(mac.check().lines, []);
    assert.deepEqual(mac.check({ ping: "ok" }).lines, ["gator=healthy"]);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
});

test("a healthy ping after not-answering logs gator=healthy, and each change is logged once", () => {
    const mac = makeMac();
    const steps = [
        [{}, ["watching", "gator=healthy"]],
        [{ ping: "refused" }, ["gator=not-answering; ping=refused"]],
        [{ ping: "ok" }, ["gator=healthy"]],
        [{ ping: "no-answer" }, ["gator=not-answering; ping=no-answer"]],
        [{ ping: "timeout" }, []],
        [{ ping: "ok" }, ["gator=healthy"]],
        // Gator restarted itself between two checks: a new main process that answers changes nothing.
        [{ procs: gator(100201) }, []]
    ];
    for (const [changes, expected] of steps) assert.deepEqual(mac.check(changes).lines, expected);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
});

test("two Gator main processes are left alone", () => {
    const mac = makeMac();
    const twoMains = [...gator(100101), `100301|501|${TEST_APP}/Contents/MacOS/Gator`];
    const both = mac.check({ procs: twoMains });
    assert.deepEqual(both.lines, ["watching", "waiting; reason=more-than-one-gator"]);
    assert.deepEqual(callsOf(both.calls, "curl"), []);
    assert.deepEqual(mac.check().lines, []);
    assert.deepEqual(mac.check({ procs: gator(100101) }).lines, ["gator=healthy"]);
    // Two mains clear the missing count too: gone, then two mains, then gone again starts a new count.
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["gator=not-running"]);
    assert.deepEqual(mac.check({ procs: twoMains }).lines, ["waiting; reason=more-than-one-gator"]);
    assert.deepEqual(mac.check({ procs: [] }).lines, ["gator=not-running"]);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
});

test("the watchdog refuses to run as another user and touches no file", () => {
    for (const uid of [0, 502]) {
        const mac = makeMac();
        const result = mac.check({ uid, procs: [], ping: "refused" });
        assert.equal(result.status, 2);
        assert.deepEqual(result.calls, ["id -u"]);
        assert.equal(fs.existsSync(mac.logFile), false);
        assert.equal(fs.existsSync(mac.stateFolder), false);
    }
});

test("an unreadable or empty process list is never taken for a missing Gator", () => {
    const mac = makeMac();
    const failed = mac.check({ psFail: true, procs: [], ping: "refused" });
    assert.equal(failed.status, 3);
    assert.deepEqual(failed.lines, ["watching", "check-failed; reason=process-list"]);
    assert.deepEqual(callsOf(failed.calls, "curl"), []);
    const empty = mac.check({ psEmpty: true });
    assert.equal(empty.status, 3);
    assert.deepEqual(empty.lines, []);
    // The next two checks that can read the list find Gator gone, and the second one reopens it.
    assert.deepEqual(mac.check().lines, ["gator=not-running"]);
    assert.deepEqual(mac.check().lines, ["reopened; reopens-in-24h=1"]);
    assert.equal(callsOf(mac.calls(), "open").length, 1);
});

test("only this user's exact main program counts as Gator", () => {
    const mac = makeMac();
    mac.check();
    // Another user's Gator, and a copy of the app in another folder.
    const notGator = [
        `100401|502|${TEST_APP}/Contents/MacOS/Gator`,
        `100402|501|/Users/someone${TEST_APP}/Contents/MacOS/Gator`
    ];
    assert.deepEqual(mac.check({ procs: notGator, ping: "refused" }).lines, ["gator=not-running"]);
    assert.deepEqual(mac.check().lines, ["reopened; reopens-in-24h=1"]);
    // A longer program name inside the app is not the main program, but it is a Gator process, so
    // nothing is opened while it runs.
    const extra = makeMac();
    extra.check();
    const notMain = [`100501|501|${TEST_APP}/Contents/MacOS/Gator Extra`];
    assert.deepEqual(extra.check({ procs: notMain, ping: "refused" }).lines, ["gator=not-running"]);
    assert.deepEqual(extra.check().lines, ["waiting; reason=gator-processes-still-exiting"]);
    assert.deepEqual(callsOf(extra.calls(), "open"), []);
});

test("a check after a long pause starts the missing count afresh instead of finishing an old one", () => {
    const mac = makeMac();
    mac.check();
    assert.deepEqual(mac.check({ procs: [], ping: "refused" }).lines, ["gator=not-running"]);
    const afterPause = mac.check({ after: 600 });
    assert.deepEqual(afterPause.lines, ["watching", "gator=not-running"]);
    assert.deepEqual(callsOf(afterPause.calls, "open"), []);
    assert.deepEqual(mac.check().lines, ["reopened; reopens-in-24h=1"]);
    // 90 s without a check is not yet a pause; 91 s is.
    const steady = makeMac();
    steady.check();
    steady.check({ procs: [], ping: "refused" });
    assert.deepEqual(steady.check({ after: 90 }).lines, ["reopened; reopens-in-24h=1"]);
    const paused = makeMac();
    paused.check();
    paused.check({ procs: [], ping: "refused" });
    assert.deepEqual(paused.check({ after: 91 }).lines, ["watching", "gator=not-running"]);
});

test("only the exact ping body counts as an answer, and each failure has its fixed word", () => {
    // The old envelope, a trailing space, another value and an empty body.
    for (const body of ['{"pong":true}', `${PONG} `, PONG.replace("true", "false"), ""]) {
        const mac = makeMac();
        const result = mac.check({ ping: { exit: 0, body } });
        assert.deepEqual(result.lines, ["watching", "gator=not-answering; ping=wrong-answer"], body);
    }
    // curl's exit status picks the word: 7 is refused, 28 is timeout, anything else is no-answer.
    for (const [exit, word] of [
        [7, "refused"],
        [28, "timeout"],
        [52, "no-answer"],
        [6, "no-answer"]
    ]) {
        const mac = makeMac();
        const result = mac.check({ ping: { exit, body: "" } });
        assert.deepEqual(result.lines, ["watching", `gator=not-answering; ping=${word}`], String(exit));
    }
    // With Gator gone, a wrong answer still means that something holds the port.
    const gone = makeMac();
    gone.check();
    gone.check({ procs: [], ping: "wrong-answer" });
    assert.deepEqual(gone.check().lines, ["waiting; reason=port-in-use; ping=wrong-answer"]);
});

test("a damaged state file is replaced and never acted on, and no saved value is read as an octal number", () => {
    const cases = [
        // [what, saved state, log lines of the next check with Gator gone]
        [
            "garbage",
            "not a state file\nlast_check=yesterday\nmissing_since=-5\nreopens=* x\nlast_state=$(echo injected)\n",
            ["watching", "gator=not-running"]
        ],
        [
            "last_check=08",
            "last_check=08\nmissing_since=0\nreopens=\nlast_state=healthy\n",
            ["watching", "gator=not-running"]
        ],
        [
            "missing_since=09",
            `last_check=${T0 - 30}\nmissing_since=09\nreopens=\nlast_state=healthy\n`,
            ["gator=not-running"]
        ],
        [
            "reopens=08 09",
            `last_check=${T0 - 30}\nmissing_since=${T0 - 30}\nreopens=08 09\nlast_state=not-running\n`,
            ["reopened; reopens-in-24h=1"]
        ],
        [
            "a 13-digit number",
            "last_check=1792584000000\nmissing_since=0\nreopens=\nlast_state=healthy\n",
            ["watching", "gator=not-running"]
        ]
    ];
    for (const [what, saved, expected] of cases) {
        const mac = makeMac();
        fs.mkdirSync(mac.stateFolder, { mode: 0o700 });
        fs.writeFileSync(mac.stateFile, saved, { mode: 0o600 });
        const result = mac.check({ procs: [], ping: "refused" });
        assert.equal(result.status, 0, what);
        assert.deepEqual(result.lines, expected, what);
        const keys = lines(mac.stateFile).map(line => line.split("=")[0]);
        assert.deepEqual(keys, ["last_check", "missing_since", "reopens", "last_state"], what);
    }
});

test("the log holds only fixed lines, timestamps and counts", () => {
    const mac = makeMac();
    const steps = [
        {},
        { ping: "timeout" },
        { ping: "ok" },
        { procs: [...gator(100101), `100301|501|${TEST_APP}/Contents/MacOS/Gator`] },
        { procs: daemonOnly(100101), ping: "refused" },
        {},
        { procs: [] },
        { procs: gator(100201) },
        { ping: "ok" },
        { procs: [], ping: "timeout" },
        {},
        { ping: "refused", openExit: 1 },
        { openExit: 0 },
        {},
        {},
        {},
        { psFail: true }
    ];
    for (const changes of steps) mac.check(changes);
    fs.rmdirSync(mac.dataFolder);
    mac.check({ after: 91 });
    mac.check();
    const log = mac.log();
    for (const line of log) {
        assert.ok(line.startsWith(LOG_PREFIX), line);
        const words = line.slice(LOG_PREFIX.length);
        assert.ok(
            LOG_LINES.some(allowed => allowed.test(words)),
            `not a fixed log line: ${line}`
        );
        for (const fragment of ["127.0.0.1", "http", "/Applications", "/Users", "Gator.app", "nonexistent", "pong"]) {
            assert.ok(!line.includes(fragment), `the log must not contain ${fragment}: ${line}`);
        }
        assert.doesNotMatch(line, /\d{5}/, "no process ID or saved time");
    }
    // Every kind of line came up, so the checks above covered all of them.
    for (const allowed of LOG_LINES) {
        assert.ok(
            log.some(line => allowed.test(line.slice(LOG_PREFIX.length))),
            `no line matched ${allowed}`
        );
    }
});

test("deploy order: PROD_OPS.md pauses the watchdog before stop.sh and rollback.sh and resumes it after verify.sh", () => {
    const prodOps = fs.readFileSync(path.join(repositoryRoot, "docs/PROD_OPS.md"), "utf8");
    const start = prodOps.indexOf("\n## 0. ");
    const end = prodOps.indexOf("\n## 1. ", start);
    const next = prodOps.indexOf("\n## 2. ", end);
    assert.ok(start >= 0 && end > start && next > end, "PROD_OPS.md must have sections 0, 1 and 2");
    // Only the lines of the ```bash blocks count, because they are what gets pasted. Each line keeps
    // its position in the file and the block it belongs to.
    const commands = [...prodOps.matchAll(/^```bash\n([\s\S]*?)^```$/gm)].flatMap((block, number) => {
        let offset = block.index + "```bash\n".length;
        return block[1].split("\n").map(line => {
            const command = { line: line.trim(), at: offset, block: number };
            offset += line.length + 1;
            return command;
        });
    });
    const inSection0 = commands.filter(({ at }) => at > start && at < end);
    const positions = (list, predicate) => list.filter(({ line }) => predicate(line)).map(({ at }) => at);
    const pause = "launchctl bootout gui/$(id -u)/com.gator.reopen";
    const enable = "launchctl enable gui/$(id -u)/com.gator.reopen";
    const resume = "launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.gator.reopen.plist";
    const pauses = positions(inSection0, line => line === pause);
    const resumes = positions(inSection0, line => line === resume);
    const [stop] = positions(inSection0, line => line.startsWith("bash stop.sh "));
    const [verify] = positions(inSection0, line => line.startsWith("bash verify.sh "));
    const [rollback] = positions(inSection0, line =>
        / ~\/\.gator-deploy-<version>\/rollback\.sh <version>$/.test(line)
    );
    const step12 = prodOps.indexOf("**12. ", start);
    assert.ok(stop && verify && rollback && verify < step12 && step12 < rollback, "section 0 must keep its steps");
    // Paused before Gator is stopped, and not turned back on until verify.sh has run (step 9).
    assert.ok(pauses[0] < stop, "pause the reopen watchdog before bash stop.sh");
    assert.deepEqual(
        resumes.filter(at => at < verify),
        [],
        "nothing may turn the reopen watchdog back on before bash verify.sh"
    );
    assert.ok(
        resumes.some(at => at > verify && at < step12),
        "turn the reopen watchdog back on in step 9, after bash verify.sh"
    );
    // A rollback pauses it again first, and turns it back on afterwards.
    assert.ok(
        pauses.some(at => at > step12 && at < rollback),
        "pause the reopen watchdog in step 12, before rollback.sh"
    );
    assert.ok(
        resumes.some(at => at > rollback),
        "turn the reopen watchdog back on after rollback.sh"
    );
    // Every resume, in any section, first clears a disable left by launchctl disable.
    for (const command of commands.filter(({ line }) => line === resume)) {
        const before = commands[commands.indexOf(command) - 1];
        assert.ok(
            before?.block === command.block && before?.line === enable,
            `launchctl enable must come right before the bootstrap at offset ${command.at}`
        );
    }
    assert.ok(!prodOps.slice(start, end).includes("com.gator.watchdog"), "section 0 must not name the retired job");
    const section1 = prodOps.slice(end, next);
    for (const file of ["gator-reopen.sh", "com.gator.reopen.plist"]) {
        assert.ok(section1.includes(`](ops/watchdog/${file})`), `section 1 must link docs/ops/watchdog/${file}`);
    }
});
