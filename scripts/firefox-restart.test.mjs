import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parsePlist } from "plist";

// The production Mac's Firefox restart job (docs/PROD_OPS.md, section 6). No test runs the real script
// or touches a real Firefox. Each fake Mac gets its own copy in a temporary folder, and in it:
// - ps, osascript, open, ioreg, date, id and sleep are fakes that record each call and answer from
//   files the test writes; "quitting" and "opening" Firefox only rewrite the fake process list;
// - the only real tools are awk, which reads the process list, and mkdir, mv, chmod and rm, which the
//   script uses only inside HOME;
// - the app path names a folder that does not exist, so opening it could never start a real Firefox;
// - bash's built-in kill is turned off and PATH holds only tripwires, so a bare command fails the test
//   instead of running;
// - HOME is a fresh, empty folder.
// Before a fake Mac writes any file, testCopy() refuses a script whose code (comment lines aside) says
// kill in any form, has one of the banned words below or names a program in /bin, /sbin, /usr/bin or
// /usr/sbin other than the twelve below, and a copy that still names the real path of a faked tool, or
// the real app. Fixture process IDs are 100000 or more, above the highest one macOS gives out.
const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jobDirectory = path.join(repositoryRoot, "docs/ops/firefox");
const scriptPath = path.join(jobDirectory, "gator-firefox-restart.sh");
const launchAgentPath = path.join(jobDirectory, "com.gator.firefox-restart.plist");
const userJsPath = path.join(jobDirectory, "user.js");

const REAL_APP = "/Applications/Firefox.app";
const TEST_APP = "/nonexistent-gator-firefox-test/Firefox.app";
const FAKED_TOOLS = ["/bin/ps", "/usr/bin/osascript", "/usr/bin/open", "/usr/sbin/ioreg", "/bin/date", "/usr/bin/id", "/bin/sleep"];
const REAL_TOOLS = ["/usr/bin/awk", "/bin/mkdir", "/bin/mv", "/bin/chmod", "/bin/rm"];
// Words that no test copy's code may have, besides kill in any form. The second row could point a bare
// command at a real program despite the tripwire PATH; the third would mean reading or changing
// Firefox's profile (its cookies above all), which the job never does.
const BANNED_WORDS = [
    ...["launchctl", "pkill", "killall", "pgrep", "lsof", "xargs", "sqlite3", "curl", "defaults"],
    ...["eval", "exec", "sudo", "PATH", "command", "cd", "source"],
    ...["Profiles", "cookies", "prefs", "sessionstore", "places"]
];
const TRIPWIRES = [
    ...["launchctl", "pkill", "killall", "pgrep", "lsof", "xargs", "sqlite3", "kill", "curl", "defaults"],
    ...["ps", "osascript", "open", "ioreg", "date", "id", "sleep", "awk", "grep", "sed", "cat", "rm", "mkdir", "mv", "chmod"]
];
const TOOL_PATTERN = /(?<![\w./-])\/(?:usr\/)?s?bin\/[\w.-]+/g;
const LOG_PREFIX = "2026-11-01T12:00:00Z gator-firefox-restart: ";
const T0 = 1_793_534_400; // 2026-11-01T12:00:00Z
const HOUR = 3600;

// The two AppleScript commands the job may send, and the call each one shows up as.
const QUIT = 'tell application id "org.mozilla.firefox" to quit';
const TITLE = 'tell application id "org.mozilla.firefox" to get name of front window';
const osascriptCall = command => `osascript -e with timeout of 15 seconds -e ${command} -e end timeout`;
const NOT_ALLOWED = "36:91: execution error: Not authorized to send Apple events to Firefox. (-1743)";
const NO_WINDOW = "36:105: execution error: Firefox got an error: Can't get window 1. Invalid index. (-1719)";

// Every line the job may write after its timestamp and name.
const TITLE_CHECK = "title-check=(?:not-allowed|not-running|no-window|error)";
const LOG_LINES = [
    /^opened; reason=not-running; front=(?:messages|other)$/,
    new RegExp(`^opened; reason=not-running; front=unknown; ${TITLE_CHECK}$`),
    /^restarted; reason=(?:hourly|restart-now|front-not-messages); front=(?:messages|other)$/,
    new RegExp(`^restarted; reason=(?:hourly|restart-now|front-not-messages); front=unknown; ${TITLE_CHECK}$`),
    /^quit-failed; reason=(?:not-allowed|not-running|no-window|error)$/,
    /^quit-timeout; firefox-processes-left$/,
    /^open-failed; open-exit=[0-9]+$/,
    /^skipped; reason=(?:mac-in-use|idle-unknown)$/,
    /^waiting; reason=(?:firefox-still-exiting|more-than-one-firefox)$/,
    /^needs-a-person; reason=too-many-failures$/,
    /^check-failed; reason=process-list$/
];

// Each fake first records "<name> <arguments>" in $CALLS, then answers from the files in $SCENARIO.
// copy_file is the same in each fake that needs it: bash built-ins only, because PATH holds tripwires.
const COPY_FILE = String.raw`copy_file() { while IFS= read -r line; do printf "%s\n" "$line"; done < "$1" > "$2"; }`;
const FAKES = {
    ps: String.raw`[ -e "$SCENARIO/ps-fail" ] && exit 1
[ "$*" = "-axww -o pid=,uid=,comm=" ] || exit 99
while IFS="|" read -r pid uid comm; do printf "%6s %5s %s\n" "$pid" "$uid" "$comm"; done < "$SCENARIO/procs"`,
    // Quitting replaces the process list with procs-closed (unless quit-hangs); the title is the one the
    // last open set.
    osascript: String.raw`${COPY_FILE}
[ "$#" = 6 ] && [ "$1" = -e ] && [ "$2" = "with timeout of 15 seconds" ] && [ "$3" = -e ] && [ "$5" = -e ] && [ "$6" = "end timeout" ] || exit 99
case "$4" in
    '${QUIT}')
        read -r status < "$SCENARIO/quit-exit"
        if [ "$status" != 0 ]; then printf "%s\n" "$(< "$SCENARIO/quit-error")" >&2; exit "$status"; fi
        [ -e "$SCENARIO/quit-hangs" ] || copy_file "$SCENARIO/procs-closed" "$SCENARIO/procs" ;;
    '${TITLE}')
        read -r status < "$SCENARIO/title-exit"
        if [ "$status" != 0 ]; then printf "%s\n" "$(< "$SCENARIO/title-error")" >&2; exit "$status"; fi
        printf "%s\n" "$(< "$SCENARIO/title")" ;;
    *) exit 99 ;;
esac`,
    // Opening replaces the process list with procs-open and sets the title for the Nth open of this
    // run to line N of titles (the last line repeats).
    open: String.raw`${COPY_FILE}
[ "$*" = "${TEST_APP}" ] || exit 99
read -r status < "$SCENARIO/open-exit"
[ "$status" = 0 ] || exit "$status"
read -r opens < "$SCENARIO/open-count"
opens=$((opens + 1))
printf "%s\n" "$opens" > "$SCENARIO/open-count"
copy_file "$SCENARIO/procs-open" "$SCENARIO/procs"
n=0
while IFS= read -r line; do n=$((n + 1)); title="$line"; [ "$n" -ge "$opens" ] && break; done < "$SCENARIO/titles"
printf "%s\n" "$title" > "$SCENARIO/title"`,
    ioreg: String.raw`[ -e "$SCENARIO/ioreg-fail" ] && exit 1
[ "$*" = "-c IOHIDSystem" ] || exit 99
read -r idle < "$SCENARIO/idle"
printf "+-o IOHIDSystem  <class IOHIDSystem>\n    {\n      \"HIDIdleTime\" = %s000000000\n    }\n" "$idle"`,
    date: String.raw`case "$*" in
    +%s) read -r now < "$SCENARIO/now"; printf "%s\n" "$now" ;;
    "-u +%Y-%m-%dT%H:%M:%SZ") printf "%s\n" 2026-11-01T12:00:00Z ;;
    *) exit 99 ;;
esac`,
    id: String.raw`[ "$*" = -u ] || exit 99
read -r uid < "$SCENARIO/uid"
printf "%s\n" "$uid"`,
    sleep: String.raw`case "$*" in 2|5) exit 0 ;; *) exit 99 ;; esac`
};

// Two processes that are always there, so that the process list is never empty.
const BACKGROUND = ["100000|0|/sbin/launchd", "100001|501|/usr/bin/caffeinate"];

// Firefox's processes as ps lists them on the production Mac: the main program, its crash helper, the
// GPU helper (a path with spaces) and content processes.
function firefox(pid, uid = 501) {
    const macos = `${TEST_APP}/Contents/MacOS`;
    return [
        `${pid}|${uid}|${macos}/firefox`,
        `${pid + 1}|${uid}|${macos}/crashhelper`,
        `${pid + 2}|${uid}|${macos}/gpu-helper.app/Contents/MacOS/Firefox GPU Helper`,
        `${pid + 3}|${uid}|${macos}/plugin-container.app/Contents/MacOS/plugin-container`,
        `${pid + 4}|${uid}|${macos}/plugin-container.app/Contents/MacOS/plugin-container`
    ];
}
const contentProcessOnly = pid => firefox(pid).slice(3, 4);
const updater = pid => [`${pid}|501|${TEST_APP}/Contents/MacOS/updater.app/Contents/MacOS/org.mozilla.updater`];
const crashReporter = pid => [`${pid}|501|${TEST_APP}/Contents/MacOS/crashreporter.app/Contents/MacOS/crashreporter`];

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
const codeOf = script =>
    script
        .split("\n")
        .filter(line => !line.trimStart().startsWith("#"))
        .join("\n");

function writeTool(file, name, body) {
    fs.writeFileSync(file, `#!/bin/bash\n${record(name)}\n${body}\n`, { mode: 0o700 });
}

// The copy a fake Mac runs: the app path and the faked tools swapped for test ones, and bash's
// built-in kill turned off on line 2, so that a bare kill reaches the tripwire on PATH. It throws, so
// that the copy is never written, when the script's code says kill in any form, has a banned word or
// names a program outside FAKED_TOOLS and REAL_TOOLS, or when the copy still names a real one.
function testCopy(fakes, script = fs.readFileSync(scriptPath, "utf8")) {
    const code = codeOf(script);
    if (/kill/i.test(code)) throw new Error("the test copy of gator-firefox-restart.sh would say kill");
    for (const word of BANNED_WORDS) {
        if (new RegExp(`\\b${word}\\b`).test(code)) {
            throw new Error(`the test copy of gator-firefox-restart.sh would use ${word}`);
        }
    }
    for (const [tool] of code.matchAll(TOOL_PATTERN)) {
        if (!FAKED_TOOLS.includes(tool) && !REAL_TOOLS.includes(tool)) {
            throw new Error(`the test copy of gator-firefox-restart.sh would run ${tool}`);
        }
    }
    let copy = script.replaceAll(REAL_APP, TEST_APP);
    for (const tool of FAKED_TOOLS) copy = copy.replaceAll(`${tool} `, `${fakes}/${path.basename(tool)} `);
    for (const real of [REAL_APP, ...FAKED_TOOLS]) {
        if (copy.includes(real)) throw new Error(`the test copy of gator-firefox-restart.sh still names ${real}`);
    }
    const copyLines = copy.split("\n");
    copyLines.splice(1, 0, "enable -n kill");
    return copyLines.join("\n");
}

// A fake Mac: a temporary HOME, the fakes, the tripwires and the scenario files. Firefox runs and
// shows Messages, and nobody has used the Mac for an hour, until a test changes that. Its first check
// runs at T0 and each later one 5 minutes after the one before, unless the test says otherwise.
function makeMac({ script } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gator-firefox-test-"));
    temporaryRoots.push(root);
    const home = path.join(root, "home");
    const fakes = path.join(root, "fakes");
    const tripwires = path.join(root, "tripwires");
    const scenario = path.join(root, "scenario");
    const callsFile = path.join(root, "calls");
    const copy = path.join(root, "gator-firefox-restart.sh");
    const logFile = path.join(home, "Library", "Logs", "gator-firefox-restart.log");
    const stateFolder = path.join(home, "Library", "Application Support", "gator-firefox-restart");
    const restartNowFile = path.join(stateFolder, "restart-now");
    // First, so that a refused copy leaves nothing but the empty temporary folder.
    const copyText = testCopy(fakes, script);
    for (const folder of [path.dirname(logFile), path.dirname(stateFolder), fakes, tripwires, scenario]) {
        fs.mkdirSync(folder, { recursive: true });
    }
    for (const [name, body] of Object.entries(FAKES)) writeTool(path.join(fakes, name), name, body);
    for (const name of TRIPWIRES) writeTool(path.join(tripwires, name), `TRIPWIRE ${name}`, "exit 99");
    fs.writeFileSync(copy, copyText);
    fs.writeFileSync(callsFile, "");
    const write = (name, text) => fs.writeFileSync(path.join(scenario, name), text);
    const procLines = list => [...BACKGROUND, ...list].map(line => `${line}\n`).join("");
    write("procs", procLines(firefox(100101)));
    write("title", "Messages\n");
    const current = {
        idle: HOUR,
        quitExit: 0,
        quitError: "",
        quitHangs: false,
        closed: [],
        opened: firefox(100201),
        titleExit: 0,
        titleError: "",
        titles: ["Messages"],
        openExit: 0,
        uid: 501
    };
    let now = T0 - 300;
    return {
        copy,
        tripwires,
        logFile,
        stateFolder,
        stateFile: path.join(stateFolder, "state"),
        restartNowFile,
        calls: () => lines(callsFile),
        log: () => lines(logFile),
        // One run of the copy. Settings stay as the last check left them unless changed here; procs
        // replaces the process list, and psFail, ioregFail and restartNow apply to this check only.
        check({ after = 300, at, procs, psFail = false, ioregFail = false, restartNow = false, ...changes } = {}) {
            Object.assign(current, changes);
            now = at ?? now + after;
            if (procs) write("procs", procLines(procs));
            const files = {
                now: `${now}\n`,
                idle: `${current.idle}\n`,
                "quit-exit": `${current.quitExit}\n`,
                "quit-error": current.quitError,
                "procs-closed": procLines(current.closed),
                "procs-open": procLines(current.opened),
                "title-exit": `${current.titleExit}\n`,
                "title-error": current.titleError,
                titles: current.titles.map(title => `${title}\n`).join(""),
                "open-exit": `${current.openExit}\n`,
                "open-count": "0\n",
                uid: `${current.uid}\n`
            };
            for (const [name, text] of Object.entries(files)) write(name, text);
            for (const flag of ["ps-fail", "ioreg-fail", "quit-hangs"]) fs.rmSync(path.join(scenario, flag), { force: true });
            if (psFail) write("ps-fail", "");
            if (ioregFail) write("ioreg-fail", "");
            if (current.quitHangs) write("quit-hangs", "");
            if (restartNow) {
                fs.mkdirSync(stateFolder, { recursive: true, mode: 0o700 });
                fs.writeFileSync(restartNowFile, "");
            }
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
            for (const line of logged) {
                assert.ok(line.startsWith(LOG_PREFIX), `unexpected log line: ${line}`);
                const words = line.slice(LOG_PREFIX.length);
                assert.ok(LOG_LINES.some(pattern => pattern.test(words)), `a log line outside the fixed list: ${words}`);
            }
            return { status: result.status, lines: logged.map(line => line.slice(LOG_PREFIX.length)), calls };
        }
    };
}

const stateOf = mac => fs.readFileSync(mac.stateFile, "utf8");

test("the job's folder holds exactly the script, its LaunchAgent and user.js, and the script parses", () => {
    assert.deepEqual(fs.readdirSync(jobDirectory).sort(), [
        "com.gator.firefox-restart.plist",
        "gator-firefox-restart.sh",
        "user.js"
    ]);
    // launchd runs the script with /bin/bash, so no file needs an execute bit.
    for (const name of fs.readdirSync(jobDirectory)) {
        assert.equal(modeOf(path.join(jobDirectory, name)) & 0o111, 0, `${name} must not be executable`);
    }
    // bash -n only reads the script.
    const syntax = spawnSync("/bin/bash", ["-n", scriptPath], { encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr);
});

test("the LaunchAgent runs the script through bash at login and every 5 minutes under its own label", () => {
    // No KeepAlive, and launchd's own output goes nowhere, so the log holds only the script's fixed lines.
    assert.deepEqual(parsePlist(fs.readFileSync(launchAgentPath, "utf8")), {
        Label: "com.gator.firefox-restart",
        ProgramArguments: ["/bin/bash", "/Users/bubbles/bin/gator-firefox-restart.sh"],
        RunAtLoad: true,
        StandardErrorPath: "/dev/null",
        StandardOutPath: "/dev/null",
        StartInterval: 300
    });
});

test("the script asks Firefox only to quit and for its front window's name, and only through one path", () => {
    const code = codeOf(fs.readFileSync(scriptPath, "utf8"));
    const trimmed = code.split("\n").map(line => line.trim());
    for (const line of [
        "set -u",
        "umask 077",
        "OWNER_UID=501",
        "APP=/Applications/Firefox.app",
        'MAIN_EXE="$APP/Contents/MacOS/firefox"',
        'CRASH_REPORTER="$APP/Contents/MacOS/crashreporter.app/"',
        "FIREFOX_ID=org.mozilla.firefox",
        '[ "$(/usr/bin/id -u)" = "$OWNER_UID" ] || exit 2',
        '/usr/bin/open "$APP" >/dev/null 2>&1'
    ]) {
        assert.ok(trimmed.includes(line), `the script must have this line: ${line}`);
    }
    for (const [name, value] of [
        ["RESTART_EVERY", 3600],
        ["IDLE_NEEDED", 600],
        ["QUIT_CHECKS", 30],
        ["TITLE_CHECKS", 18],
        ["MAX_FAILURES", 3]
    ]) {
        const definitions = trimmed.filter(line => line.startsWith(`${name}=`));
        assert.equal(definitions.length, 1, `${name} must be set once`);
        assert.match(definitions[0], new RegExp(`^${name}=${value}(?:\\s|$)`));
    }
    // osascript appears once, inside ask_firefox, and ask_firefox is called with exactly two commands.
    assert.equal(trimmed.filter(line => line.includes("/usr/bin/osascript")).length, 1);
    const asks = [...code.matchAll(/ask_firefox ("[^"]*"|[\w-]+)/g)].map(match => match[1]).sort();
    assert.deepEqual(asks, ['"get name of front window"', "quit"]);
    // Firefox is opened in one place, and only as the app: never with a page or a profile.
    assert.equal(trimmed.filter(line => line.includes("/usr/bin/open")).length, 1);
    // Nothing that could force Firefox to quit or read its profile.
    assert.doesNotMatch(code, /kill/i);
    for (const word of BANNED_WORDS) assert.doesNotMatch(code, new RegExp(`\\b${word}\\b`), word);
    // Only these programs by absolute path.
    const tools = new Set([...code.matchAll(TOOL_PATTERN)].map(match => match[0]));
    assert.deepEqual([...tools].sort(), [...FAKED_TOOLS, ...REAL_TOOLS].sort());
});

test("user.js holds exactly the ten settings, and its one-time page has already expired", () => {
    const text = fs.readFileSync(userJsPath, "utf8");
    assert.match(text, /^[\x0a\x20-\x7e]*$/, "plain ASCII only");
    const settings = {};
    for (const line of text.split("\n")) {
        if (line === "" || line.startsWith("// ")) continue;
        const match = /^user_pref\("([a-zA-Z0-9._]+)", (.+)\);$/.exec(line);
        assert.ok(match, `a line that is neither a comment nor a setting: ${line}`);
        assert.equal(settings[match[1]], undefined, `${match[1]} is set twice`);
        settings[match[1]] = JSON.parse(match[2]);
    }
    assert.deepEqual(settings, {
        "browser.startup.homepage_override.mstone": "ignore",
        "browser.startup.homepage_override.once": '{"url":"","expire":0}',
        "browser.startup.upgradeDialog.enabled": false,
        "browser.startup.page": 1,
        "browser.sessionstore.resume_from_crash": false,
        "browser.warnOnQuit": false,
        "browser.warnOnQuitShortcut": false,
        "browser.tabs.warnOnClose": false,
        "dom.disable_beforeunload": true,
        "browser.shell.checkDefaultBrowser": false
    });
    // Firefox shows a one-time page only while Date.now() <= expire.
    const once = JSON.parse(settings["browser.startup.homepage_override.once"]);
    assert.deepEqual(once, { url: "", expire: 0 });
    assert.ok(Date.now() > once.expire);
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

test("the harness refuses a copy that could reach a real tool or Firefox's profile before it writes any file", () => {
    const script = fs.readFileSync(scriptPath, "utf8");
    for (const [line, reason] of [
        ["/usr/bin/killall firefox", /would say kill/],
        ["/bin/launchctl kickstart -k gui/501/com.gator.firefox-restart", /would use launchctl/],
        ['cat "$HOME/Library/Application Support/Firefox/Profiles/x/cookies.sqlite"', /would use Profiles/],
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

test("a Firefox that is not running is opened, and Messages in front is noted", () => {
    const mac = makeMac();
    const opened = mac.check({ procs: [] });
    assert.equal(opened.status, 0);
    assert.deepEqual(opened.lines, ["opened; reason=not-running; front=messages"]);
    assert.deepEqual(opened.calls, [
        "id -u",
        "date +%s",
        "ps -axww -o pid=,uid=,comm=",
        `open ${TEST_APP}`,
        "sleep 5",
        "ps -axww -o pid=,uid=,comm=",
        osascriptCall(TITLE),
        "date -u +%Y-%m-%dT%H:%M:%SZ",
        "date +%s"
    ]);
    assert.equal(stateOf(mac), `last_check=${T0}\nlast_restart=${T0}\nfailures=0\nlast_state=front-messages\n`);
    // The log, the state file and its folder are owner-only.
    assert.equal(modeOf(mac.logFile), 0o600);
    assert.equal(modeOf(mac.stateFile), 0o600);
    assert.equal(modeOf(mac.stateFolder), 0o700);
});

test("within the hour Firefox is left alone, and a restart waits until nobody has used the Mac for 10 minutes", () => {
    const mac = makeMac();
    mac.check({ procs: [] });
    // A check within the hour only reads: the user ID, the time and the process list.
    const quiet = mac.check();
    assert.deepEqual(quiet.lines, []);
    assert.deepEqual(quiet.calls, ["id -u", "date +%s", "ps -axww -o pid=,uid=,comm=", "date +%s"]);
    // An hour after the last start someone uses the Mac: noted once, then nothing until they stop.
    const inUse = mac.check({ at: T0 + HOUR, idle: 599 });
    assert.deepEqual(inUse.lines, ["skipped; reason=mac-in-use"]);
    assert.deepEqual(callsOf(inUse.calls, "osascript"), []);
    assert.deepEqual(mac.check({ idle: 30 }).lines, []);
    const restarted = mac.check({ idle: 600 });
    assert.deepEqual(restarted.lines, ["restarted; reason=hourly; front=messages"]);
    assert.equal(callsOf(mac.calls(), "open").length, 2);
});

test("the hourly restart quits Firefox normally, waits for all of it to close, then opens it", () => {
    const mac = makeMac();
    const restarted = mac.check({ at: T0 });
    assert.deepEqual(restarted.lines, ["restarted; reason=hourly; front=messages"]);
    assert.deepEqual(restarted.calls, [
        "id -u",
        "date +%s",
        "ps -axww -o pid=,uid=,comm=",
        "ioreg -c IOHIDSystem",
        osascriptCall(QUIT),
        "sleep 2",
        "ps -axww -o pid=,uid=,comm=",
        `open ${TEST_APP}`,
        "sleep 5",
        "ps -axww -o pid=,uid=,comm=",
        osascriptCall(TITLE),
        "date -u +%Y-%m-%dT%H:%M:%SZ",
        "date +%s"
    ]);
    assert.equal(stateOf(mac), `last_check=${T0}\nlast_restart=${T0}\nfailures=0\nlast_state=front-messages\n`);
    // Its next restart comes an hour after this one began, not an hour after the last check.
    assert.deepEqual(mac.check({ at: T0 + HOUR - 1 }).lines, []);
    assert.deepEqual(mac.check({ at: T0 + HOUR }).lines, ["restarted; reason=hourly; front=messages"]);
});

test("a Firefox that does not close in 60 seconds is left running and tried again an hour later", () => {
    const mac = makeMac();
    // Its main program closes, but a content process stays.
    const left = mac.check({ at: T0, closed: contentProcessOnly(100104) });
    assert.deepEqual(left.lines, ["quit-timeout; firefox-processes-left"]);
    assert.equal(callsOf(left.calls, "sleep").length, 30);
    assert.ok(callsOf(left.calls, "sleep").every(call => call === "sleep 2"));
    assert.deepEqual(callsOf(left.calls, "open"), []);
    assert.equal(stateOf(mac), `last_check=${T0}\nlast_restart=${T0}\nfailures=1\nlast_state=quit-timeout\n`);
    // Firefox itself never closed this time. Its next try waits for the hour.
    assert.deepEqual(mac.check({ procs: firefox(100101), quitHangs: true }).lines, []);
    const again = mac.check({ at: T0 + HOUR });
    assert.deepEqual(again.lines, ["quit-timeout; firefox-processes-left"]);
    assert.deepEqual(callsOf(mac.calls(), "open"), []);
});

test("a missing permission to control Firefox is logged, and Firefox keeps running untouched", () => {
    const mac = makeMac();
    const refused = mac.check({ at: T0, quitExit: 1, quitError: NOT_ALLOWED });
    assert.deepEqual(refused.lines, ["quit-failed; reason=not-allowed"]);
    assert.deepEqual(callsOf(refused.calls, "open"), []);
    assert.deepEqual(callsOf(refused.calls, "sleep"), []);
    // The error text, which names Firefox and macOS's words, is not copied to the log.
    assert.ok(!mac.log().join("\n").includes("authorized"));
});

test("another page in front gets exactly one more restart, and its title is never logged", () => {
    const mac = makeMac();
    const promo = "Firefox: better with friends";
    const fixed = mac.check({ at: T0, titles: [promo, "Messages"] });
    assert.deepEqual(fixed.lines, [
        "restarted; reason=hourly; front=other",
        "restarted; reason=front-not-messages; front=messages"
    ]);
    // It looked for the Messages title 18 times before it gave up on the first open.
    assert.equal(callsOf(fixed.calls, "osascript").filter(call => call === osascriptCall(TITLE)).length, 19);
    assert.equal(callsOf(fixed.calls, "open").length, 2);
    assert.match(stateOf(mac), /^failures=0$/m);
    // When the second restart does not help either, that counts as one failure, and there is no third.
    const stuck = mac.check({ at: T0 + HOUR, titles: [promo, promo] });
    assert.deepEqual(stuck.lines, [
        "restarted; reason=hourly; front=other",
        "restarted; reason=front-not-messages; front=other"
    ]);
    assert.equal(callsOf(stuck.calls, "open").length, 2);
    assert.match(stateOf(mac), /^failures=1$/m);
    assert.ok(!mac.log().join("\n").includes("friends"));
});

test("an unknown front window is noted and is not a failure", () => {
    const mac = makeMac();
    const unknown = mac.check({ procs: [], titleExit: 1, titleError: NO_WINDOW });
    assert.deepEqual(unknown.lines, ["opened; reason=not-running; front=unknown; title-check=no-window"]);
    assert.equal(callsOf(unknown.calls, "sleep").length, 18);
    assert.match(stateOf(mac), /^failures=0$/m);
    // Without the permission it stops looking at once.
    const refused = mac.check({ procs: [], titleError: NOT_ALLOWED });
    assert.deepEqual(refused.lines, ["opened; reason=not-running; front=unknown; title-check=not-allowed"]);
    assert.equal(callsOf(refused.calls, "sleep").length, 1);
});

test("after 3 failed restarts in a row it stops restarting, but still opens a Firefox that is not running", () => {
    const mac = makeMac();
    for (let attempt = 0; attempt < 3; attempt++) {
        const refused = mac.check({ at: T0 + attempt * HOUR, quitExit: 1, quitError: NOT_ALLOWED });
        assert.deepEqual(refused.lines, ["quit-failed; reason=not-allowed"]);
    }
    const gaveUp = mac.check({ at: T0 + 3 * HOUR });
    assert.deepEqual(gaveUp.lines, ["needs-a-person; reason=too-many-failures"]);
    assert.deepEqual(callsOf(gaveUp.calls, "osascript"), []);
    assert.deepEqual(mac.check({ at: T0 + 4 * HOUR }).lines, []);
    // Opening is always safe: a Firefox that has gone is opened, and Messages in front clears the count.
    const opened = mac.check({ procs: [] });
    assert.deepEqual(opened.lines, ["opened; reason=not-running; front=messages"]);
    assert.match(stateOf(mac), /^failures=0$/m);
});

test("a restart-now file asks for one restart at the next run, whatever the time and the idle time", () => {
    const mac = makeMac();
    mac.check({ procs: [] });
    const asked = mac.check({ idle: 0, restartNow: true });
    assert.deepEqual(asked.lines, ["restarted; reason=restart-now; front=messages"]);
    assert.deepEqual(callsOf(asked.calls, "ioreg"), []);
    assert.ok(!fs.existsSync(mac.restartNowFile), "the request is used up");
    assert.deepEqual(mac.check({ idle: 0 }).lines, []);
    // A Firefox that is not running only needs opening, and that uses up the request too.
    const notRunning = mac.check({ procs: [], restartNow: true });
    assert.deepEqual(notRunning.lines, ["opened; reason=not-running; front=messages"]);
    assert.ok(!fs.existsSync(mac.restartNowFile));
});

test("Firefox's updater or a helper without its main program means waiting; its crash reporter does not", () => {
    const mac = makeMac();
    const updating = mac.check({ procs: updater(100300) });
    assert.deepEqual(updating.lines, ["waiting; reason=firefox-still-exiting"]);
    assert.deepEqual(callsOf(updating.calls, "open"), []);
    assert.deepEqual(callsOf(updating.calls, "osascript"), []);
    assert.deepEqual(mac.check({ procs: contentProcessOnly(100400) }).lines, []);
    // A crash report window can stay open for days; it does not keep Firefox closed.
    const crashed = mac.check({ procs: crashReporter(100500) });
    assert.deepEqual(crashed.lines, ["opened; reason=not-running; front=messages"]);
});

test("while the updater runs after an open, the job waits and never asks Firefox anything", () => {
    const mac = makeMac();
    // The open starts only the updater; Firefox's own program never shows up in this run.
    const updating = mac.check({ procs: [], opened: updater(100600) });
    assert.deepEqual(updating.lines, ["opened; reason=not-running; front=unknown; title-check=not-running"]);
    assert.equal(callsOf(updating.calls, "ps").length, 1 + 18);
    assert.deepEqual(callsOf(updating.calls, "osascript"), []);
});

test("two Firefox main programs, a failed open and a failed process list are handled safely", () => {
    const mac = makeMac();
    const two = mac.check({ procs: [...firefox(100101), ...firefox(100201)] });
    assert.deepEqual(two.lines, ["waiting; reason=more-than-one-firefox"]);
    assert.deepEqual(callsOf(two.calls, "osascript"), []);
    const openFailed = mac.check({ procs: [], openExit: 1 });
    assert.deepEqual(openFailed.lines, ["open-failed; open-exit=1"]);
    assert.deepEqual(mac.check({ openExit: 0 }).lines, ["opened; reason=not-running; front=messages"]);
    const psFailed = mac.check({ psFail: true });
    assert.equal(psFailed.status, 3);
    assert.deepEqual(psFailed.lines, ["check-failed; reason=process-list"]);
});

test("an unreadable idle time skips the restart, and another user's run touches nothing", () => {
    const mac = makeMac();
    const unknown = mac.check({ at: T0, ioregFail: true });
    assert.deepEqual(unknown.lines, ["skipped; reason=idle-unknown"]);
    assert.deepEqual(callsOf(unknown.calls, "osascript"), []);
    const other = makeMac();
    const refused = other.check({ uid: 502 });
    assert.equal(refused.status, 2);
    assert.deepEqual(refused.calls, ["id -u"]);
    assert.ok(!fs.existsSync(other.stateFolder));
    assert.ok(!fs.existsSync(other.logFile));
});
