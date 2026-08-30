import { test } from "node:test";
import assert from "node:assert/strict";
import { generateLaunchAgentPlist } from "../src/host-platform/launchd";

const INVALID_XML_ERROR = "LaunchAgent configuration contains invalid XML characters.";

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

test("plist rejects a forbidden XML control character without reflecting its input", () => {
    const canary = "PRIVATE_LAUNCH_ARGUMENT_CANARY";
    assert.throws(
        () =>
            generateLaunchAgentPlist({
                label: "app.bluebubbles.bbd",
                programPath: "/bin/bbd",
                args: [`${canary}\u0001tail`]
            }),
        error => {
            assert.ok(error instanceof Error);
            assert.equal(error.message, INVALID_XML_ERROR);
            assert.doesNotMatch(error.message, new RegExp(canary));
            return true;
        }
    );
});

test("plist rejects every forbidden C0 character and invalid Unicode scalar", () => {
    const forbiddenC0 = Array.from({ length: 0x20 }, (_, codePoint) => codePoint).filter(
        codePoint => codePoint !== 0x09 && codePoint !== 0x0a && codePoint !== 0x0d
    );
    const invalidCases: Array<{ name: string; canary: string; config: Parameters<typeof generateLaunchAgentPlist>[0] }> =
        forbiddenC0.map(codePoint => {
            const canary = `PRIVATE_C0_${codePoint}_CANARY`;
            return {
                name: `C0 U+${codePoint.toString(16).padStart(4, "0")}`,
                canary,
                config: {
                    label: "app.bluebubbles.bbd",
                    programPath: "/bin/bbd",
                    args: [`${canary}${String.fromCodePoint(codePoint)}tail`]
                }
            };
        });
    invalidCases.push(
        {
            name: "isolated high surrogate",
            canary: "PRIVATE_HIGH_SURROGATE_CANARY",
            config: { label: "PRIVATE_HIGH_SURROGATE_CANARY\ud800tail", programPath: "/bin/bbd" }
        },
        {
            name: "isolated low surrogate",
            canary: "PRIVATE_LOW_SURROGATE_CANARY",
            config: { label: "app.bluebubbles.bbd", programPath: "PRIVATE_LOW_SURROGATE_CANARY\udc00tail" }
        },
        {
            name: "U+FFFE",
            canary: "PRIVATE_FFFE_CANARY",
            config: {
                label: "app.bluebubbles.bbd",
                programPath: "/bin/bbd",
                stdoutPath: "PRIVATE_FFFE_CANARY\ufffetail"
            }
        },
        {
            name: "U+FFFF",
            canary: "PRIVATE_FFFF_CANARY",
            config: {
                label: "app.bluebubbles.bbd",
                programPath: "/bin/bbd",
                environment: { "PRIVATE_FFFF_CANARY\ufffftail": "value" }
            }
        }
    );

    for (const { name, canary, config } of invalidCases) {
        assert.throws(
            () => generateLaunchAgentPlist(config),
            error => {
                assert.ok(error instanceof Error, name);
                assert.equal(error.message, INVALID_XML_ERROR, name);
                assert.equal(error.message.includes(canary), false, name);
                return true;
            },
            name
        );
    }
});

test("plist preserves XML-valid whitespace and astral Unicode", () => {
    const valid = "tab\tline\ncarriage\remoji-😀";
    const xml = generateLaunchAgentPlist({
        label: "app.bluebubbles.bbd",
        programPath: "/bin/bbd",
        args: [valid]
    });

    assert.ok(xml.includes(`<string>${valid}</string>`));
});
