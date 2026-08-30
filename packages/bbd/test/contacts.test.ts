import { test } from "node:test";
import assert from "node:assert/strict";
import { ContactsService, type Contact, type ContactsSource, type AvatarSize } from "../src/contacts/ContactsService";
import { buildContactsOperations } from "../src/api/operations/contactsOperations";
import { executeOperation } from "../src/api/execute";
import { generateOpenApi } from "../src/api/openapi";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger, type Logger, type LogLevel } from "../src/core/logger";
import type { MacPermissionStatus } from "../src/host-platform/MacPermissions";

const silent = createConsoleLogger("t", { level: "fatal" });
const ctx = { logger: silent };
const auth = { password: "pw" };

type RecordedLog = { level: LogLevel; args: unknown[] };

function recordingLogger(): { logger: Logger; calls: RecordedLog[] } {
    const calls: RecordedLog[] = [];
    const record =
        (level: LogLevel) =>
        (message: string, ...args: unknown[]): void => {
            calls.push({ level, args: [message, ...args] });
        };
    const logger: Logger = {
        trace: record("trace"),
        debug: record("debug"),
        info: record("info"),
        warn: record("warn"),
        error: record("error"),
        fatal: record("fatal"),
        child: () => logger
    };
    return { logger, calls };
}

const SAMPLE: Contact = {
    id: "c1",
    displayName: "Alice Smith",
    firstName: "Alice",
    lastName: "Smith",
    phoneNumbers: ["+15551234567"],
    emails: ["alice@example.com"],
    hasAvatar: true,
    avatarEtag: "0123456789abcdef0123456789abcdef01234567"
};

class FakeSource implements ContactsSource {
    constructor(
        private result: Contact[] | Error,
        private avatars: Record<string, Buffer> | Error = {}
    ) {}
    async getAllContacts(): Promise<Contact[]> {
        if (this.result instanceof Error) throw this.result;
        return this.result;
    }
    async getAvatar(id: string, _size: AvatarSize): Promise<Buffer | null> {
        if (this.avatars instanceof Error) throw this.avatars;
        return this.avatars[id] ?? null;
    }
}

const fakePermissions = (status: MacPermissionStatus = "authorized") => ({
    contactStatus: () => status,
    requestContacts: async () => status
});

const contactOperations = (
    contacts: ContactsService,
    permissions: ReturnType<typeof fakePermissions> = fakePermissions()
) => buildContactsOperations({ contacts, permissions });

test("get-contacts returns the contacts from the source", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE]), silent);
    const [op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual((r.data as { contacts: Contact[] }).contacts, [SAMPLE]);
});

test("a source failure (e.g. denied permission) is not converted to an empty list", async () => {
    const svc = new ContactsService(new FakeSource(new Error("Contacts permission denied")), silent);
    await assert.rejects(svc.list(), /Contacts permission denied/);
});

test("get-contacts returns 500 for a source failure instead of a false 200 empty success", async () => {
    const svc = new ContactsService(new FakeSource(new Error("Contacts permission denied")), silent);
    const [op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 500);
});

test("get-contacts preserves a genuinely empty address book as a 200 empty success", async () => {
    const svc = new ContactsService(new FakeSource([]), silent);
    const [op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: {}, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual((r.data as { contacts: Contact[] }).contacts, []);
});

test("get-contacts contains malformed native output as a safe contract error", async () => {
    const privateValue = "private-malformed-contact-value";
    const malformed = [{ ...SAMPLE, phoneNumbers: privateValue }] as unknown as Contact[];
    const svc = new ContactsService(new FakeSource(malformed), silent);
    const [op] = contactOperations(svc);
    const logs: string[] = [];
    const r = await executeOperation(
        op!,
        { input: {}, credential: "pw" },
        {
            logger: createConsoleLogger("contacts-contract-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            })
        },
        auth
    );

    assert.equal(r.status, 500);
    assert.equal(r.error?.type, "contract_violation");
    assert.equal(r.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-contacts.*output schema/);
    assert.doesNotMatch(logs[0]!, /private-malformed-contact-value|phoneNumbers|contact-1/);
});

test("get-contacts requires auth", async () => {
    const [op] = contactOperations(new ContactsService(new FakeSource([]), silent));
    assert.equal((await executeOperation(op!, { input: {} }, ctx, auth)).status, 401);
});

test("queryByAddresses matches by phone (normalized) and email (case-insensitive)", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE]), silent);
    const byPhone = await svc.queryByAddresses(["5551234567"]); // no +1 / country code
    assert.equal(byPhone.length, 1);
    const byEmail = await svc.queryByAddresses(["ALICE@example.com"]);
    assert.equal(byEmail.length, 1);
    const miss = await svc.queryByAddresses(["+19995550000"]);
    assert.equal(miss.length, 0);
});

test("query-contacts operation routes matches through the service", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE]), silent);
    const [, op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: { addresses: ["5551234567"] }, credential: "pw" }, ctx, auth);
    assert.equal(r.status, 200);
    assert.deepEqual((r.data as { contacts: Contact[] }).contacts, [SAMPLE]);
});

test("query-contacts rejects an empty addresses array", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE]), silent);
    const [, op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: { addresses: [] }, credential: "pw" }, ctx, auth);
    assert.ok(r.status >= 400 && r.status < 500, `expected 4xx, got ${r.status}`);
});

test("query-contacts requires auth", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE]), silent);
    const [, op] = contactOperations(svc);
    const r = await executeOperation(op!, { input: { addresses: ["5551234567"] } }, ctx, auth);
    assert.equal(r.status, 401);
});

test("getAvatar returns bytes when present, null otherwise", async () => {
    const svc = new ContactsService(new FakeSource([SAMPLE], { c1: Buffer.from([1, 2, 3]) }), silent);
    assert.deepEqual(await svc.getAvatar("c1", "thumb"), Buffer.from([1, 2, 3]));
    assert.equal(await svc.getAvatar("nope", "full"), null);
});

test("getAvatar preserves the exact source failure instead of converting it to absence", async () => {
    const avatarError = new Error("avatar read sentinel");
    const svc = new ContactsService(new FakeSource([SAMPLE], avatarError), silent);
    await assert.rejects(svc.getAvatar("c1", "thumb"), error => error === avatarError);
});

test("contact source failures log only reviewed metadata and preserve caller behavior", async () => {
    const privateCanary = "PRIVATE_CONTACT_ERROR_6ec2";
    const privatePath = "/Users/private-person/Library/AddressBook/avatar.jpg";
    const privateUrl = "https://user:password@example.invalid/contact?token=secret";
    const listError = new Error(`${privateCanary} ${privatePath} ${privateUrl}`) as Error & { code: string };
    listError.code = "EACCES";
    const avatarError = new Error(
        `${privateCanary} ${privatePath} ${privateUrl} ${SAMPLE.id} ${SAMPLE.displayName} ${SAMPLE.emails[0]}`
    ) as Error & { code: string };
    avatarError.code = "EIO";
    const { logger, calls } = recordingLogger();
    const listService = new ContactsService(new FakeSource(listError), logger);
    const avatarService = new ContactsService(new FakeSource([SAMPLE], avatarError), logger);

    await assert.rejects(listService.list(), error => error === listError);
    await assert.rejects(avatarService.getAvatar(privateCanary, "full"), error => error === avatarError);

    assert.deepEqual(calls, [
        { level: "error", args: ["contacts load failed; code=EACCES"] },
        { level: "error", args: ["contact avatar load failed; code=EIO"] }
    ]);
    const rendered = JSON.stringify(calls);
    for (const canary of [
        privateCanary,
        privatePath,
        privateUrl,
        SAMPLE.id,
        SAMPLE.displayName,
        SAMPLE.emails[0]!,
        "password",
        "token=secret"
    ]) {
        assert.ok(!rendered.includes(canary), `logger must omit private canary: ${canary}`);
    }
    assert.ok(calls.every(call => call.args.length === 1 && typeof call.args[0] === "string"));
});

test("contact permission status is authenticated while prompting is local-admin only", async () => {
    let requestCalls = 0;
    const permissions = {
        contactStatus: () => "denied" as const,
        requestContacts: async () => {
            requestCalls += 1;
            return "authorized" as const;
        }
    };
    const operations = contactOperations(new ContactsService(new FakeSource([]), silent), permissions);
    const byName = (name: string) => operations.find(operation => operation.name === name)!;
    const statusOperation = byName("contact-permission-status");
    const requestOperation = byName("request-contact-permission");

    assert.notEqual(statusOperation.adminOnly, true);
    assert.equal((await executeOperation(statusOperation, { input: {} }, ctx, auth)).status, 401);
    const status = await executeOperation(
        statusOperation,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(status.status, 200);
    assert.deepEqual(status.data, { status: "denied" });

    assert.equal(requestOperation.adminOnly, true);
    const remote = await executeOperation(
        requestOperation,
        { input: {}, credential: "pw" },
        ctx,
        auth
    );
    assert.equal(remote.status, 403);
    assert.equal(remote.error?.type, "admin_only");
    assert.equal(requestCalls, 0, "a remote caller cannot open the macOS permission prompt");

    const invalidInput = await executeOperation(
        requestOperation,
        { input: { unexpected: true }, trusted: true },
        ctx,
        auth
    );
    assert.equal(invalidInput.status, 400);
    assert.equal(requestCalls, 0);

    const local = await executeOperation(
        requestOperation,
        { input: {}, trusted: true },
        ctx,
        auth
    );
    assert.equal(local.status, 200);
    assert.deepEqual(local.data, { status: "authorized" });
    assert.equal(requestCalls, 1);
});

test("contact permission routes contain malformed adapter output as safe contract errors", async () => {
    const privateValue = "private-malformed-permission-value";
    const malformedStatus = privateValue as MacPermissionStatus;
    const permissions = {
        contactStatus: () => malformedStatus,
        requestContacts: async () => malformedStatus
    };
    const operations = contactOperations(new ContactsService(new FakeSource([]), silent), permissions);
    const permissionOperations = [
        operations.find(operation => operation.name === "contact-permission-status")!,
        operations.find(operation => operation.name === "request-contact-permission")!
    ];
    const logs: string[] = [];

    for (const operation of permissionOperations) {
        const response = await executeOperation(
            operation,
            {
                input: {},
                ...(operation.adminOnly ? { trusted: true } : { credential: "pw" })
            },
            {
                logger: createConsoleLogger("contact-permission-contract-test", {
                    level: "trace",
                    sink: (_level, line) => logs.push(line)
                })
            },
            auth
        );

        assert.equal(response.status, 500);
        assert.equal(response.error?.type, "contract_violation");
        assert.equal(response.error?.message, "operation returned an invalid response");
    }

    assert.equal(logs.length, 2);
    assert.match(logs[0]!, /contact-permission-status.*output schema/);
    assert.match(logs[1]!, /request-contact-permission.*output schema/);
    assert.doesNotMatch(logs.join("\n"), new RegExp(privateValue));
});

test("contact permission OpenAPI is strict, example-backed, and documents the access split", () => {
    const operations = contactOperations(new ContactsService(new FakeSource([]), silent));
    const document = generateOpenApi(
        new OperationRegistry().registerAll(operations),
        { title: "Contacts Contract Test", version: "1.0.0" }
    ) as Record<string, any>;
    const permission = document.paths["/api/v1/contact/permission"].get;
    const request = document.paths["/api/v1/contact/permission/request"].post;
    const statusResult = permission.responses["200"].content["application/json"];

    assert.deepEqual(permission.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(request.security, [{ localAdmin: [] }]);
    assert.deepEqual(statusResult.schema.properties.data.properties.status.enum, [
        "authorized",
        "denied",
        "restricted",
        "not determined"
    ]);
    assert.equal(statusResult.schema.properties.data.additionalProperties, false);
    assert.equal(statusResult.examples["contacts-authorized"].value.data.status, "authorized");
    assert.equal(
        request.responses["200"].content["application/json"].examples["contacts-request-authorized"].value.data.status,
        "authorized"
    );
});
