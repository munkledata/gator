import { test } from "node:test";
import assert from "node:assert/strict";
import { generateLaunchAgentPlist } from "../src/host-platform/launchd";

test("plist contains the essential keys", () => {
    const xml = generateLaunchAgentPlist({
        label: "app.bluebubbles.bbd",
        programPath: "/usr/local/bin/bbd",
        args: ["--config", "x"],
        keepAlive: true,
        runAtLoad: true,
        stdoutPath: "/tmp/out.log"
    });
    assert.match(xml, /<key>Label<\/key>\s*<string>app\.bluebubbles\.bbd<\/string>/);
    assert.match(xml, /<key>ProgramArguments<\/key>/);
    assert.match(xml, /<string>\/usr\/local\/bin\/bbd<\/string>/);
    assert.match(xml, /<string>--config<\/string>/);
    assert.match(xml, /<key>KeepAlive<\/key>\s*<true\/>/);
    assert.match(xml, /StandardOutPath/);
});

test("plist XML-escapes &, <, > in labels, args, and environment so the plist stays well-formed", () => {
    const xml = generateLaunchAgentPlist({
        label: "app.bluebubbles.bbd & <daemon>",
        programPath: "/bin/bbd",
        args: ["--flag=<a & b>"],
        environment: { "K<1>": "v & w" }
    });
    // Raw metacharacters would corrupt the plist; every one must be entity-escaped.
    assert.match(xml, /<string>app\.bluebubbles\.bbd &amp; &lt;daemon&gt;<\/string>/);
    assert.match(xml, /<string>--flag=&lt;a &amp; b&gt;<\/string>/);
    assert.match(xml, /<key>K&lt;1&gt;<\/key>/);
    assert.match(xml, /<string>v &amp; w<\/string>/);
    // No raw '&' should survive except as the start of an entity, and no raw angle brackets
    // inside the string/key text we injected.
    assert.doesNotMatch(xml, /bbd & </);
    assert.doesNotMatch(xml, /--flag=<a/);
});
