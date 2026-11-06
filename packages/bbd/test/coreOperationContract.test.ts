import assert from "node:assert/strict";
import { test } from "node:test";
import { executeOperation } from "../src/api/execute";
import { generateOpenApi } from "../src/api/openapi";
import { buildCoreOperations } from "../src/api/operations/coreOperations";
import { OperationRegistry } from "../src/api/registry";
import { createConsoleLogger } from "../src/core/logger";
import { InMemoryConfigStore } from "../src/data/config-db/ConfigStore";
import { SanitizedConfigResultSchema as BackendSanitizedConfigResultSchema } from "../src/config/publicConfigSchema";
import {
    AdminRemoveDeviceInputSchema,
    AdminRemoveDeviceResultSchema,
    AdminDashboardOperations,
    DEVICE_SUMMARY_FIXTURE,
    ENVIRONMENT_INFO_FIXTURE,
    FCM_STATUS_CONFIGURED_FIXTURE,
    FCM_STATUS_DISABLED_RETAINED_FIXTURE,
    SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
    SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE,
    WEBPUSH_STATUS_CONFIGURED_FIXTURE,
    WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE,
    WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE
} from "@bluebubbles/admin-contract";

const quietLogger = createConsoleLogger("core-contract-test", { level: "fatal" });
const auth = { password: "shared-password" };
const CORE_CONTRACT_NAMES = [
    "ping",
    "server-info",
    "admin-get-environment",
    "admin-get-fcm-status",
    "admin-get-vapid-status",
    "get-config",
    "get-config-snapshot",
    "list-devices",
    "register-device",
    "admin-send-test-notification",
    "admin-remove-device",
    "purge-devices",
    "remove-device"
] as const;

function contractOperations(
    store = new InMemoryConfigStore(),
    overrides: Partial<Parameters<typeof buildCoreOperations>[0]> = {}
) {
    const { configService, configStore: overriddenStore, ...rest } = overrides;
    const configStore = overriddenStore ?? store;
    const operations = buildCoreOperations({
        configStore,
        configService: configService ?? {
            snapshot: () => ({
                authority: {
                    generation: "00000000-0000-4000-8000-000000000002",
                    revision: 0
                },
                config: structuredClone(configStore.getConfig())
            })
        },
        version: "2.0.15",
        now: () => 1_800_000_000_000,
        supportsMessageDeleted: true,
        ...rest
    });
    return operations.filter(operation =>
        CORE_CONTRACT_NAMES.includes(operation.name as (typeof CORE_CONTRACT_NAMES)[number])
    );
}

test("status reads are ordinary authenticated operations with strict secret-free results", async () => {
    const secrets = {
        privateKey: "FCM_PRIVATE_KEY_CANARY",
        oauthSecret: "FCM_OAUTH_SECRET_CANARY",
        vapidPrivateKey: "VAPID_PRIVATE_KEY_CANARY"
    };
    const store = new InMemoryConfigStore({
        notifications: {
            fcm: {
                enabled: true,
                serviceAccount: {
                    project_id: "project-id",
                    client_email: "firebase@example.test",
                    private_key: secrets.privateKey
                },
                oauthClientId: "oauth-client-id",
                oauthClientSecret: secrets.oauthSecret
            },
            webpush: {
                enabled: true,
                vapidPublicKey: "public-vapid-key",
                vapidPrivateKey: secrets.vapidPrivateKey,
                vapidSubject: "mailto:push@example.test"
            }
        }
    });
    const operations = contractOperations(store, {
        environmentSnapshot: () => ({
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: true,
            isMinMonterey: true
        })
    });
    const expected = new Map<string, unknown>([
        ["admin-get-environment", ENVIRONMENT_INFO_FIXTURE],
        ["admin-get-fcm-status", FCM_STATUS_CONFIGURED_FIXTURE],
        ["admin-get-vapid-status", WEBPUSH_STATUS_CONFIGURED_FIXTURE]
    ]);
    const expectedDeviceScopes = new Map<string, readonly string[] | undefined>([
        ["admin-get-environment", ["server:read"]],
        // These identities are intentionally outside the ordinary companion health scope.
        ["admin-get-fcm-status", undefined],
        ["admin-get-vapid-status", undefined]
    ]);
    const sharedContracts = new Map<
        string,
        {
            readonly name: string;
            readonly method: string;
            readonly path: string;
            readonly outputSchema: unknown;
        }
    >([
        ["admin-get-environment", AdminDashboardOperations.getEnvironment],
        ["admin-get-fcm-status", AdminDashboardOperations.getFcmStatus],
        ["admin-get-vapid-status", AdminDashboardOperations.getWebPushStatus]
    ]);

    for (const [name, output] of expected) {
        const operation = operations.find(item => item.name === name);
        const shared = sharedContracts.get(name);
        assert.ok(operation, `${name} is registered`);
        assert.ok(shared, `${name} has a shared descriptor`);
        assert.equal(operation.name, shared.name);
        assert.equal(operation.method, shared.method);
        assert.equal(operation.path, shared.path);
        assert.equal(operation.outputSchema, shared.outputSchema);
        assert.strictEqual(operation.examples?.[0]?.output, output, `${name} reuses its canonical fixture`);
        assert.equal(operation.adminOnly, undefined, `${name} is not local-admin-only`);
        assert.deepEqual(operation.deviceScopes, expectedDeviceScopes.get(name));
        assert.ok(operation.outputSchema, `${name} has a runtime result contract`);
        assert.equal(
            operation.outputSchema.safeParse({ ...(output as object), unexpectedSecret: "SECRET" }).success,
            false
        );
        assert.equal(
            (await executeOperation(operation, { input: {} }, { logger: quietLogger }, auth)).status,
            401,
            `${name} requires authentication`
        );
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        assert.deepEqual(response.data, output);
        const serialized = JSON.stringify(response.data);
        for (const secret of Object.values(secrets)) assert.doesNotMatch(serialized, new RegExp(secret));
    }
});

test("notification status contracts preserve disabled retained and enabled partial legacy states", async () => {
    const executeStatus = async (store: InMemoryConfigStore, name: string) => {
        const operation = contractOperations(store).find(item => item.name === name);
        assert.ok(operation);
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        return response.data;
    };

    assert.deepEqual(
        await executeStatus(
            new InMemoryConfigStore({
                notifications: {
                    fcm: {
                        enabled: false,
                        serviceAccount: {
                            project_id: "project-id",
                            client_email: "firebase@example.test",
                            private_key: "PRIVATE_DISABLED_FCM_KEY_CANARY"
                        }
                    }
                }
            }),
            "admin-get-fcm-status"
        ),
        FCM_STATUS_DISABLED_RETAINED_FIXTURE
    );
    assert.deepEqual(
        await executeStatus(
            new InMemoryConfigStore({
                notifications: {
                    webpush: {
                        enabled: false,
                        vapidPublicKey: "public-vapid-key",
                        vapidPrivateKey: "PRIVATE_DISABLED_VAPID_KEY_CANARY",
                        vapidSubject: "mailto:push@example.test"
                    }
                }
            }),
            "admin-get-vapid-status"
        ),
        WEBPUSH_STATUS_DISABLED_CONFIGURED_FIXTURE
    );
    assert.deepEqual(
        await executeStatus(
            new InMemoryConfigStore({
                notifications: {
                    webpush: {
                        enabled: true,
                        vapidPublicKey: "public-vapid-key",
                        vapidSubject: "mailto:push@example.test"
                    }
                }
            }),
            "admin-get-vapid-status"
        ),
        WEBPUSH_STATUS_ENABLED_UNCONFIGURED_FIXTURE
    );
    assert.deepEqual(
        await executeStatus(
            new InMemoryConfigStore({
                notifications: {
                    webpush: {
                        enabled: true,
                        vapidPublicKey: "",
                        vapidPrivateKey: "PRIVATE_EMPTY_KEY_VAPID_CANARY",
                        vapidSubject: "mailto:push@example.test"
                    }
                }
            }),
            "admin-get-vapid-status"
        ),
        {
            publicKey: null,
            enabled: true,
            configured: false,
            subject: "mailto:push@example.test"
        }
    );
});

test("the bounded core slice has strict success contracts with the current access policy", () => {
    const store = new InMemoryConfigStore();
    const contracted = contractOperations(store);

    assert.equal(contracted.length, CORE_CONTRACT_NAMES.length);
    assert.ok(
        contracted.every(operation => operation.outputSchema),
        "every selected core result is runtime validated"
    );
    assert.deepEqual(
        contracted.filter(operation => !operation.auth).map(operation => operation.name),
        ["ping"],
        "ping remains public while server metadata and every device operation require authentication"
    );
    assert.deepEqual(
        contracted.filter(operation => operation.adminOnly).map(operation => operation.name),
        ["admin-send-test-notification", "admin-remove-device", "purge-devices"],
        "provider-triggering test delivery and destructive device removal remain local-admin-only"
    );
});

test("single-device admin removal is strict, local-only, and leaves self-unregister unchanged", async () => {
    const store = new InMemoryConfigStore();
    await store.upsertDevice({
        id: DEVICE_SUMMARY_FIXTURE.id,
        name: DEVICE_SUMMARY_FIXTURE.name,
        provider: "fcm",
        createdAt: DEVICE_SUMMARY_FIXTURE.createdAt,
        token: "private-registration-token"
    });
    const operations = contractOperations(store);
    const operation = operations.find(item => item.name === "admin-remove-device")!;
    const selfUnregister = operations.find(item => item.name === "remove-device")!;

    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/admin/devices/remove");
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, true);
    assert.equal(operation.input, AdminRemoveDeviceInputSchema);
    assert.equal(operation.outputSchema, AdminRemoveDeviceResultSchema);
    assert.deepEqual(operation.examples, [
        {
            name: "removed-device",
            input: { id: DEVICE_SUMMARY_FIXTURE.id },
            output: { removed: DEVICE_SUMMARY_FIXTURE.id }
        }
    ]);
    assert.equal(operation.input.safeParse({ id: "" }).success, false);
    assert.equal(operation.input.safeParse({ id: "d".repeat(257) }).success, false);
    assert.equal(operation.input.safeParse({ id: DEVICE_SUMMARY_FIXTURE.id, extra: true }).success, false);

    assert.equal(selfUnregister.method, "DELETE");
    assert.equal(selfUnregister.path, "/api/v1/devices/:id");
    assert.equal(selfUnregister.auth, true);
    assert.equal(selfUnregister.adminOnly, undefined);
    assert.deepEqual(selfUnregister.deviceScopes, ["push:self"]);

    assert.equal((await executeOperation(operation, { input: {} }, { logger: quietLogger }, auth)).status, 401);
    const passwordResponse = await executeOperation(
        operation,
        { input: { id: DEVICE_SUMMARY_FIXTURE.id }, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    assert.equal(passwordResponse.status, 403);
    assert.equal((await store.listDevices()).length, 1, "remote password auth cannot remove the device");

    const response = await executeOperation(
        operation,
        { input: { id: DEVICE_SUMMARY_FIXTURE.id }, trusted: true },
        { logger: quietLogger },
        auth
    );
    assert.deepEqual(response, {
        status: 200,
        message: "Success",
        data: { removed: DEVICE_SUMMARY_FIXTURE.id }
    });
    assert.deepEqual(await store.listDevices(), []);
});

test("test notification is local-admin-only with a strict secret-free result", async () => {
    const privateCanary = "PRIVATE_PROVIDER_FAILURE_CANARY";
    let calls = 0;
    const operation = contractOperations(new InMemoryConfigStore(), {
        testPush: async () => {
            calls += 1;
            return {
                ...SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE,
                errors: [privateCanary]
            };
        }
    }).find(item => item.name === "admin-send-test-notification")!;

    assert.ok(operation);
    assert.equal(operation.method, "POST");
    assert.equal(operation.path, "/api/v1/devices/test-notification");
    assert.equal(operation.adminOnly, true);
    assert.equal((await executeOperation(operation, { input: {} }, { logger: quietLogger }, auth)).status, 401);

    const passwordResponse = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    assert.deepEqual(passwordResponse, {
        status: 403,
        message: "Forbidden",
        error: {
            type: "admin_only",
            message: "admin operation requires local access"
        }
    });
    assert.equal(calls, 0);

    const response = await executeOperation(operation, { input: {}, trusted: true }, { logger: quietLogger }, auth);
    assert.equal(response.status, 200);
    assert.equal(calls, 1);
    assert.deepEqual(response.data, SEND_TEST_NOTIFICATION_SUCCESS_FIXTURE);
    assert.doesNotMatch(JSON.stringify(response), new RegExp(privateCanary));

    const unavailable = contractOperations().find(item => item.name === "admin-send-test-notification")!;
    const unavailableResponse = await executeOperation(
        unavailable,
        { input: {}, trusted: true },
        { logger: quietLogger },
        auth
    );
    assert.deepEqual(unavailableResponse.data, SEND_TEST_NOTIFICATION_UNCONFIGURED_FIXTURE);
});

test("server-info advertises RCS only when it is enabled and the sidecar command is available", async () => {
    const providerEpoch = `gpe1_${"A".repeat(43)}`;
    const serverInfo = (enabled: boolean, available: boolean) =>
        contractOperations(new InMemoryConfigStore({ rcsEnabled: enabled }), {
            rcsAvailable: () => available,
            rcsProviderEpoch: () => (enabled && available ? providerEpoch : undefined)
        }).find(operation => operation.name === "server-info")!;

    const unavailable = await executeOperation(
        serverInfo(true, false),
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    const available = await executeOperation(
        serverInfo(true, true),
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    const disabled = await executeOperation(
        serverInfo(false, true),
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    const malformedEpoch = await executeOperation(
        contractOperations(new InMemoryConfigStore({ rcsEnabled: true }), {
            rcsAvailable: () => true,
            rcsProviderEpoch: () => `gpe1_${"A".repeat(42)}B`
        }).find(operation => operation.name === "server-info")!,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    const throwingEpoch = await executeOperation(
        contractOperations(new InMemoryConfigStore({ rcsEnabled: true }), {
            rcsAvailable: () => true,
            rcsProviderEpoch: () => {
                throw new Error("PRIVATE_PROVIDER_EPOCH_CANARY");
            }
        }).find(operation => operation.name === "server-info")!,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );

    assert.equal((unavailable.data as { rcs?: boolean }).rcs, false);
    assert.equal((available.data as { rcs?: boolean }).rcs, true);
    assert.equal((disabled.data as { rcs?: boolean }).rcs, false);
    for (const result of [unavailable, available, disabled, malformedEpoch, throwingEpoch]) {
        assert.equal(
            (result.data as { supports_rcs_epoch_qualified_ids?: boolean }).supports_rcs_epoch_qualified_ids,
            true
        );
        assert.equal(
            (result.data as { supports_rcs_find_or_create_chat?: boolean }).supports_rcs_find_or_create_chat,
            true
        );
    }
    assert.equal((unavailable.data as { rcs_provider_epoch?: string | null }).rcs_provider_epoch, null);
    assert.equal((available.data as { rcs_provider_epoch?: string | null }).rcs_provider_epoch, providerEpoch);
    assert.equal((disabled.data as { rcs_provider_epoch?: string | null }).rcs_provider_epoch, null);
    assert.equal((malformedEpoch.data as { rcs_provider_epoch?: string | null }).rcs_provider_epoch, null);
    assert.equal((throwingEpoch.data as { rcs_provider_epoch?: string | null }).rcs_provider_epoch, null);
});

test("server-info advertises RCS send-attempt ownership only from a live durable-ledger probe", async () => {
    const readCapability = async (supportsRcsSendAttemptOwnership?: () => boolean): Promise<boolean | undefined> => {
        const operation = contractOperations(new InMemoryConfigStore(), {
            supportsRcsSendAttemptOwnership
        }).find(candidate => candidate.name === "server-info")!;
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        return (response.data as { supports_rcs_send_attempt_ownership?: boolean }).supports_rcs_send_attempt_ownership;
    };

    assert.equal(await readCapability(), false, "missing durability ownership fails closed");
    assert.equal(await readCapability(() => false), false);
    assert.equal(await readCapability(() => true), true);
    assert.equal(
        await readCapability(() => {
            throw new Error("PRIVATE_DURABILITY_PROBE_CANARY");
        }),
        false,
        "a failed live probe cannot advertise retry ownership"
    );
});

test("server-info keeps broad iMessage mutations closed while reporting narrow live capabilities", async () => {
    const executeServerInfo = (
        supportsIMessageAvailability?: () => boolean,
        supportsIMessageNewChat?: () => boolean,
        supportsIMessageAttachmentUpload?: () => boolean,
        supportsIMessagePdfAttachmentUpload?: () => boolean,
        supportsIMessageAttachmentCaptionUpload?: () => boolean,
        supportsIMessageReactions?: () => boolean,
        supportsIMessageScheduledAttachment?: () => boolean,
        supportsIMessageVoiceUpload?: () => boolean,
        supportsIMessageContact?: () => boolean,
        supportsIMessageReplies?: () => boolean,
        supportsIMessageLocation?: () => boolean,
        supportsIMessageEdit?: () => boolean,
        supportsIMessageUnsend?: () => boolean,
        supportsIMessageEffects?: () => boolean,
        supportsIMessageGroupRename?: () => boolean,
        supportsIMessageMentions?: () => boolean,
        supportsIMessageGroupPhoto?: () => boolean,
        supportsIMessageGroupParticipantAdd?: () => boolean,
        supportsIMessageGroupParticipantRemove?: () => boolean,
        supportsIMessageGroupLeave?: () => boolean,
        supportsIMessageFormattedMessages?: () => boolean,
        supportsIMessageRemoteDelete?: () => boolean
    ) =>
        executeOperation(
            contractOperations(new InMemoryConfigStore(), {
                supportsIMessageAvailability,
                supportsIMessageNewChat,
                supportsIMessageAttachmentUpload,
                supportsIMessagePdfAttachmentUpload,
                supportsIMessageAttachmentCaptionUpload,
                supportsIMessageReactions,
                supportsIMessageScheduledAttachment,
                supportsIMessageVoiceUpload,
                supportsIMessageContact,
                supportsIMessageReplies,
                supportsIMessageLocation,
                supportsIMessageEdit,
                supportsIMessageUnsend,
                supportsIMessageEffects,
                supportsIMessageGroupRename,
                supportsIMessageMentions,
                supportsIMessageGroupPhoto,
                supportsIMessageGroupParticipantAdd,
                supportsIMessageGroupParticipantRemove,
                supportsIMessageGroupLeave,
                supportsIMessageFormattedMessages,
                supportsIMessageRemoteDelete
            }).find(candidate => candidate.name === "server-info")!,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );

    const defaultsResponse = await executeServerInfo();
    const liveResponse = await executeServerInfo(
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true,
        () => true
    );
    const imageOnlyResponse = await executeServerInfo(
        () => true,
        () => true,
        () => true
    );
    const pdfWithoutImageResponse = await executeServerInfo(
        () => true,
        () => true,
        () => false,
        () => true
    );
    const captionWithoutImageResponse = await executeServerInfo(
        () => true,
        () => true,
        () => false,
        () => false,
        () => true
    );
    const failedResponse = await executeServerInfo(() => {
        throw new Error("private availability callback failure");
    });
    assert.equal(defaultsResponse.status, 200);
    assert.equal(liveResponse.status, 200);
    assert.equal(failedResponse.status, 200);
    const defaults = defaultsResponse.data as {
        private_api: boolean;
        supports_rcs_text_with_attachment: boolean;
        supports_imessage_text_with_attachment: boolean;
        supports_imessage_availability: boolean;
        supports_imessage_new_chat: boolean;
        supports_imessage_attachment_upload: boolean;
        supports_imessage_voice_upload: boolean;
        supports_imessage_pdf_attachment_upload: boolean;
        supports_imessage_attachment_caption_upload: boolean;
        supports_imessage_reactions: boolean;
        supports_imessage_reaction_temp_guid: boolean;
        supports_imessage_effects: boolean;
        supports_imessage_mentions: boolean;
        supports_imessage_formatted_messages: boolean;
        supports_imessage_plain_text: boolean;
        supports_imessage_group_rename: boolean;
        supports_imessage_group_photo: boolean;
        supports_imessage_group_participant_add: boolean;
        supports_imessage_group_participant_remove: boolean;
        supports_imessage_group_leave: boolean;
        supports_imessage_replies: boolean;
        supports_imessage_edit: boolean;
        supports_imessage_unsend: boolean;
        supports_imessage_remote_delete: boolean;
        supports_imessage_location: boolean;
        supports_imessage_read_state: boolean;
        supports_imessage_typing: boolean;
        supports_imessage_scheduled_attachment: boolean;
        supports_send_contact: boolean;
        supports_message_part_topology: boolean;
        supports_url_preview_proxy: boolean;
    };
    assert.equal(defaults.supports_rcs_text_with_attachment, true);
    assert.equal(defaults.private_api, false);
    assert.equal(defaults.supports_imessage_text_with_attachment, false);
    assert.equal(defaults.supports_imessage_availability, false);
    assert.equal(defaults.supports_imessage_new_chat, false);
    assert.equal(defaults.supports_imessage_voice_upload, false);
    assert.equal(defaults.supports_imessage_pdf_attachment_upload, false);
    assert.equal(defaults.supports_imessage_attachment_caption_upload, false);
    assert.equal(defaults.supports_imessage_reactions, false);
    // An API shape, not a feature: the retry key is accepted even while reactions are off.
    assert.equal(defaults.supports_imessage_reaction_temp_guid, true);
    assert.equal(defaults.supports_imessage_effects, false);
    assert.equal(defaults.supports_imessage_mentions, false);
    assert.equal(defaults.supports_imessage_formatted_messages, false);
    assert.equal(defaults.supports_imessage_plain_text, false);
    assert.equal(defaults.supports_imessage_group_rename, false);
    assert.equal(defaults.supports_imessage_group_photo, false);
    assert.equal(defaults.supports_imessage_group_participant_add, false);
    assert.equal(defaults.supports_imessage_group_participant_remove, false);
    assert.equal(defaults.supports_imessage_group_leave, false);
    assert.equal(defaults.supports_imessage_replies, false);
    assert.equal(defaults.supports_imessage_edit, false);
    assert.equal(defaults.supports_imessage_unsend, false);
    assert.equal(defaults.supports_imessage_remote_delete, false);
    assert.equal(defaults.supports_imessage_location, false);
    assert.equal(defaults.supports_imessage_read_state, false);
    assert.equal(defaults.supports_imessage_typing, false);
    assert.equal(defaults.supports_imessage_scheduled_attachment, false);
    assert.equal(defaults.supports_send_contact, false);
    assert.equal(defaults.supports_message_part_topology, true);
    assert.equal(defaults.supports_url_preview_proxy, true);

    const live = liveResponse.data as typeof defaults;
    assert.equal(live.supports_imessage_availability, true);
    assert.equal(live.supports_imessage_new_chat, true);
    assert.equal(live.supports_imessage_attachment_upload, true);
    assert.equal(live.supports_imessage_voice_upload, true);
    assert.equal(live.supports_imessage_pdf_attachment_upload, true);
    assert.equal(live.supports_imessage_attachment_caption_upload, true);
    assert.equal(live.supports_imessage_reactions, true);
    assert.equal(live.supports_imessage_reaction_temp_guid, true);
    assert.equal(live.supports_imessage_effects, true);
    assert.equal(live.supports_imessage_mentions, true);
    assert.equal(live.supports_imessage_formatted_messages, true);
    assert.equal(live.supports_imessage_group_rename, true);
    assert.equal(live.supports_imessage_group_photo, true);
    assert.equal(live.supports_imessage_group_participant_add, true);
    assert.equal(live.supports_imessage_group_participant_remove, true);
    assert.equal(live.supports_imessage_group_leave, true);
    assert.equal(live.supports_imessage_replies, true);
    assert.equal(live.supports_imessage_edit, true);
    assert.equal(live.supports_imessage_unsend, true);
    assert.equal(live.supports_imessage_remote_delete, true);
    assert.equal(live.supports_imessage_location, true);
    assert.equal(live.supports_imessage_typing, false);
    assert.equal(live.supports_imessage_scheduled_attachment, true);
    assert.equal(live.supports_send_contact, true);
    assert.equal((imageOnlyResponse.data as typeof defaults).supports_imessage_pdf_attachment_upload, false);
    assert.equal((imageOnlyResponse.data as typeof defaults).supports_imessage_attachment_caption_upload, false);
    assert.equal((pdfWithoutImageResponse.data as typeof defaults).supports_imessage_pdf_attachment_upload, false);
    assert.equal(
        (captionWithoutImageResponse.data as typeof defaults).supports_imessage_attachment_caption_upload,
        false
    );
    assert.equal(live.private_api, false);
    assert.equal(live.supports_imessage_text_with_attachment, false);
    assert.equal(
        (failedResponse.data as typeof defaults).supports_imessage_availability,
        false,
        "an unhealthy status callback fails closed"
    );
    assert.equal((failedResponse.data as typeof defaults).supports_imessage_new_chat, false);
});

test("server-info exposes plain iMessage sends only through their independent live capability", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("plain-message status unavailable");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), {
            supportsIMessagePlainText: callback
        }).find(candidate => candidate.name === "server-info")!;
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        assert.equal(
            (response.data as { supports_imessage_plain_text: boolean }).supports_imessage_plain_text,
            expected
        );
        assert.equal((response.data as { private_api: boolean }).private_api, false);
    }
});

test("server-info exposes FaceTime link creation only through its independent live capability", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("FaceTime link status failed");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), {
            supportsFaceTimeLinkCreation: callback
        }).find(candidate => candidate.name === "server-info")!;
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        assert.equal(
            (response.data as { supports_facetime_link_creation: boolean }).supports_facetime_link_creation,
            expected
        );
        assert.equal((response.data as { private_api: boolean }).private_api, false);
    }
});

test("server-info exposes FaceTime call start only through its independent live capability", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("FaceTime call-start status failed");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), {
            supportsFaceTimeCallStart: callback
        }).find(candidate => candidate.name === "server-info")!;
        const response = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(response.status, 200);
        assert.equal(
            (response.data as { supports_facetime_call_start: boolean }).supports_facetime_call_start,
            expected
        );
        assert.equal((response.data as { private_api: boolean }).private_api, false);
    }
});

test("server-info exposes FaceTime answer and leave only through their independent live capabilities", async () => {
    const operation = contractOperations(new InMemoryConfigStore(), {
        supportsFaceTimeCallAnswer: () => true,
        supportsFaceTimeCallLeave: () => {
            throw new Error("FaceTime leave status failed");
        }
    }).find(candidate => candidate.name === "server-info")!;
    const response = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    assert.equal(response.status, 200);
    assert.equal((response.data as { supports_facetime_call_answer: boolean }).supports_facetime_call_answer, true);
    assert.equal((response.data as { supports_facetime_call_leave: boolean }).supports_facetime_call_leave, false);
});

test("server-info reports read-only account status separately from retired iCloud alias access", async () => {
    const serverInfo = (supportsIMessageAccountStatus?: () => boolean) =>
        contractOperations(new InMemoryConfigStore(), { supportsIMessageAccountStatus }).find(
            operation => operation.name === "server-info"
        )!;
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("status check failed");
            },
            false
        ]
    ] as const) {
        const result = await executeOperation(
            serverInfo(callback),
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(result.status, 200);
        const data = result.data as {
            supports_imessage_account_status: boolean;
            supports_icloud_account: boolean;
            private_api: boolean;
        };
        assert.equal(data.supports_imessage_account_status, expected);
        assert.equal(data.supports_icloud_account, false);
        assert.equal(data.private_api, false);
    }
});

test("server-info reports vetted alias mutation only through its independent live gate", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("alias status failed");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), { supportsIMessageAliasChange: callback }).find(
            candidate => candidate.name === "server-info"
        )!;
        const result = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(result.status, 200);
        const data = result.data as {
            supports_imessage_alias_change: boolean;
            supports_icloud_account: boolean;
            private_api: boolean;
        };
        assert.equal(data.supports_imessage_alias_change, expected);
        assert.equal(data.supports_icloud_account, false);
        assert.equal(data.private_api, false);
    }
});

test("server-info reports one-to-one iMessage typing only through its independent live gate", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("typing status failed");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), { supportsIMessageTyping: callback }).find(
            candidate => candidate.name === "server-info"
        )!;
        const result = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(result.status, 200);
        const data = result.data as { supports_imessage_typing: boolean; private_api: boolean };
        assert.equal(data.supports_imessage_typing, expected);
        assert.equal(data.private_api, false);
    }
});

test("server-info reports iMessage read state only through its independent live gate", async () => {
    for (const [callback, expected] of [
        [undefined, false],
        [() => true, true],
        [
            () => {
                throw new Error("read-state status failed");
            },
            false
        ]
    ] as const) {
        const operation = contractOperations(new InMemoryConfigStore(), { supportsIMessageReadState: callback }).find(
            candidate => candidate.name === "server-info"
        )!;
        const result = await executeOperation(
            operation,
            { input: {}, credential: "shared-password" },
            { logger: quietLogger },
            auth
        );
        assert.equal(result.status, 200);
        const data = result.data as { supports_imessage_read_state: boolean; private_api: boolean };
        assert.equal(data.supports_imessage_read_state, expected);
        assert.equal(data.private_api, false);
    }
});

test("get-config refuses the shared password, answers the dashboard, and returns only its strict reviewed public projection", async () => {
    const privateValues = [
        "PRIVATE_PASSWORD_CANARY",
        "PRIVATE_CLOUDFLARE_CANARY",
        "PRIVATE_SMB_CANARY",
        "PRIVATE_ZROK_CANARY",
        "PRIVATE_FCM_CANARY",
        "PRIVATE_OAUTH_CANARY",
        "PRIVATE_VAPID_CANARY"
    ];
    const store = new InMemoryConfigStore({
        password: privateValues[0],
        cloudflareDdnsApiToken: privateValues[1],
        messageBackupSmbPassword: privateValues[2],
        configSchemaVersion: 1,
        setupState: "complete",
        tutorial_is_done: false,
        notifications: {
            fcm: {
                serviceAccount: { private_key: privateValues[4] },
                oauthClientSecret: privateValues[5],
                oauthClientId: "public-oauth-client"
            },
            webpush: {
                vapidPrivateKey: privateValues[6],
                vapidPublicKey: "public-vapid-key"
            }
        }
    });
    const currentConfig = store.getConfig();
    store.getConfig = () => ({ ...currentConfig, zrok_token: privateValues[3] }) as typeof currentConfig;
    const operation = contractOperations(store).find(item => item.name === "get-config")!;

    assert.equal(operation.name, AdminDashboardOperations.getConfig.name);
    assert.equal(operation.method, AdminDashboardOperations.getConfig.method);
    assert.equal(operation.path, AdminDashboardOperations.getConfig.path);
    assert.equal(operation.input, AdminDashboardOperations.getConfig.inputSchema);
    assert.equal(operation.outputSchema, AdminDashboardOperations.getConfig.outputSchema);
    assert.equal(BackendSanitizedConfigResultSchema, AdminDashboardOperations.getConfig.outputSchema);
    assert.equal(operation.auth, true);
    assert.equal(operation.adminOnly, undefined);
    assert.equal(operation.deviceScopes, undefined, "broad configuration reads stay outside device authority");
    const snapshotOperation = contractOperations(store).find(item => item.name === "get-config-snapshot");
    assert.ok(snapshotOperation);
    assert.equal(
        snapshotOperation.deviceScopes,
        undefined,
        "configuration commit authority stays outside device authority"
    );
    assert.equal(
        operation.input.safeParse({ password: "legacy-query-auth", futureQueryKey: "preserved" }).success,
        true,
        "the shared GET input remains passthrough so harmless unknown query fields stay compatible"
    );
    assert.ok(operation.outputSchema, "config reads have a runtime response contract");
    assert.equal(operation.examples?.length, 1, "config reads publish one checked canonical example");
    assert.equal((operation.examples![0]!.output as { socketPort: number }).socketPort, 1234);
    assert.equal(
        (await executeOperation(operation, { input: {} }, { logger: quietLogger }, auth)).status,
        401,
        "the migration does not make config public"
    );

    const sharedPassword = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );
    assert.equal(sharedPassword.status, 403, "the shared password authenticates but may not read configuration");
    assert.equal(sharedPassword.error?.type, "dashboard_only");
    assert.equal(
        (await executeOperation(snapshotOperation, { input: {}, credential: "shared-password" }, { logger: quietLogger }, auth))
            .error?.type,
        "dashboard_only"
    );
    const response = await executeOperation(operation, { input: {}, trusted: true }, { logger: quietLogger }, auth);

    assert.equal(response.status, 200);
    const data = response.data as Record<string, unknown>;
    assert.equal(data.configSchemaVersion, 1, "the public response identifies its canonical schema version");
    assert.equal(data.setupState, "complete", "the canonical setup state remains authoritative");
    assert.equal(data.tutorialIsDone, true, "the camel-case compatibility field follows setupState");
    assert.equal(data.tutorial_is_done, true, "the snake-case compatibility field follows setupState");
    for (const retiredZrokKey of [
        "zrokReserveTunnel",
        "zrok_reserve_tunnel",
        "zrokReservedName",
        "zrok_reserved_name"
    ] as const) {
        assert.equal(Object.hasOwn(data, retiredZrokKey), false, `${retiredZrokKey} is not public configuration`);
        assert.equal(
            operation.outputSchema.safeParse({
                ...data,
                [retiredZrokKey]: "PRIVATE_RETIRED_ZROK_CONTRACT_CANARY"
            }).success,
            false,
            `${retiredZrokKey} is outside the strict public response contract`
        );
    }
    for (const requiredField of ["configSchemaVersion", "setupState"] as const) {
        const missingRequiredField = { ...data };
        delete missingRequiredField[requiredField];
        assert.equal(
            operation.outputSchema.safeParse(missingRequiredField).success,
            false,
            `${requiredField} is required by the canonical public response contract`
        );
    }
    assert.equal((data.notifications as { fcm: Record<string, unknown> }).fcm.oauthClientId, "public-oauth-client");
    assert.equal(
        (data.notifications as { webpush: Record<string, unknown> }).webpush.vapidPublicKey,
        "public-vapid-key"
    );
    const serialized = JSON.stringify(data);
    for (const privateValue of privateValues) {
        assert.ok(!serialized.includes(privateValue), `${privateValue} must not cross the config read boundary`);
    }

    const unreviewed = operation.outputSchema.safeParse({
        ...data,
        futureConfigCredential: "MUST_NOT_BECOME_PUBLIC"
    });
    assert.equal(unreviewed.success, false, "strict output rejects fields outside the reviewed allowlist");

    const requiredOperation = contractOperations(
        new InMemoryConfigStore({
            configSchemaVersion: 1,
            setupState: "required",
            tutorial_is_done: true
        })
    ).find(item => item.name === "get-config")!;
    const requiredResponse = await executeOperation(
        requiredOperation,
        { input: {}, trusted: true },
        { logger: quietLogger },
        auth
    );
    assert.equal(requiredResponse.status, 200);
    const requiredData = requiredResponse.data as Record<string, unknown>;
    assert.equal(requiredData.configSchemaVersion, 1);
    assert.equal(requiredData.setupState, "required");
    assert.equal(requiredData.tutorialIsDone, false);
    assert.equal(requiredData.tutorial_is_done, false);
});

test("get-config preserves historical aliases except when canonical proxy state retires its shadow", async () => {
    const store = new InMemoryConfigStore({
        autoStartMethod: "login-item",
        auto_start_method: "launch-agent",
        tunnelProvider: "none",
        tunnel_provider: "cloudflare",
        proxyService: "lan-url",
        proxy_service: null
    });
    const operation = contractOperations(store).find(item => item.name === "get-config")!;
    const response = await executeOperation(
        operation,
        { input: {}, trusted: true },
        { logger: quietLogger },
        auth
    );

    assert.equal(response.status, 200);
    const data = response.data as Record<string, unknown>;
    assert.equal(data.autoStartMethod, "login-item");
    assert.equal(data.auto_start_method, "launch-agent");
    assert.equal(data.tunnelProvider, "none");
    assert.equal(data.tunnel_provider, "cloudflare");
    assert.equal(data.proxyService, "lan-url");
    assert.equal(Object.hasOwn(data, "proxy_service"), false, "canonical proxy state retires its shadow alias");

    const aliasOnlyOperation = contractOperations(new InMemoryConfigStore({ proxy_service: null })).find(
        item => item.name === "get-config"
    )!;
    const aliasOnlyResponse = await executeOperation(
        aliasOnlyOperation,
        { input: {}, trusted: true },
        { logger: quietLogger },
        auth
    );
    assert.equal(aliasOnlyResponse.status, 200);
    const aliasOnlyData = aliasOnlyResponse.data as Record<string, unknown>;
    assert.equal(aliasOnlyData.proxy_service, null, "a healthy alias-only row remains compatible");
    assert.equal(Object.hasOwn(aliasOnlyData, "proxyService"), false);

    for (const unproducedAlias of ["config_schema_version", "setup_state"] as const) {
        assert.equal(
            operation.outputSchema!.safeParse({ ...data, [unproducedAlias]: "unexpected" }).success,
            false,
            `${unproducedAlias} must not be admitted when sanitizeConfig never emits it`
        );
    }
    for (const requiredTutorialField of ["tutorialIsDone", "tutorial_is_done"] as const) {
        const missing = { ...data };
        delete missing[requiredTutorialField];
        assert.equal(
            operation.outputSchema!.safeParse(missing).success,
            false,
            `${requiredTutorialField} is always derived and therefore required`
        );
    }
});

test("get-config contains malformed stored output without logging its canary", async () => {
    const canary = "MALFORMED_GET_CONFIG_CANARY";
    const store = new InMemoryConfigStore();
    const valid = store.getConfig();
    Object.defineProperty(store, "getConfig", {
        value: () => ({ ...valid, socketPort: Number.NaN, serverAddress: canary })
    });
    const operation = contractOperations(store).find(item => item.name === "get-config")!;
    const logs: string[] = [];
    const logger = createConsoleLogger("get-config-contract-test", {
        level: "trace",
        sink: (_level, line) => logs.push(line)
    });

    const response = await executeOperation(operation, { input: {}, trusted: true }, { logger }, auth);

    assert.equal(response.status, 500);
    assert.equal(response.data, undefined);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /get-config.*output schema/);
    assert.doesNotMatch(logs[0]!, new RegExp(canary));
    assert.doesNotMatch(JSON.stringify(response), new RegExp(canary));
});

test("device list serialization returns metadata and never push targets or encryption keys", async () => {
    const store = new InMemoryConfigStore();
    await store.upsertDevice({
        id: "fcm-device",
        name: "Phone",
        provider: "fcm",
        createdAt: 100,
        token: "never-return-this-fcm-token"
    });
    await store.upsertDevice({
        id: "webpush-device",
        name: "Browser",
        provider: "webpush",
        createdAt: 200,
        lastActiveAt: 300,
        subscription: {
            endpoint: "https://push.example.com/never-return-this-endpoint",
            keys: { p256dh: "never-return-this-public-key", auth: "never-return-this-auth-key" }
        }
    });
    const operation = contractOperations(store).find(item => item.name === "list-devices")!;

    const response = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        { logger: quietLogger },
        auth
    );

    assert.equal(response.status, 200);
    assert.deepEqual(response.data, {
        devices: [
            { id: "fcm-device", name: "Phone", provider: "fcm", createdAt: 100 },
            {
                id: "webpush-device",
                name: "Browser",
                provider: "webpush",
                createdAt: 200,
                lastActiveAt: 300
            }
        ]
    });
    const serialized = JSON.stringify(response.data);
    for (const secret of [
        "never-return-this-fcm-token",
        "never-return-this-endpoint",
        "never-return-this-public-key",
        "never-return-this-auth-key",
        "subscription",
        "token",
        "keys"
    ]) {
        assert.ok(!serialized.includes(secret), `device result must not contain ${secret}`);
    }
});

test("a malformed stored device is contained as a typed contract error", async () => {
    const store = new InMemoryConfigStore();
    Object.defineProperty(store, "listDevices", {
        value: async () => [
            {
                id: "corrupt-device",
                name: "Corrupt",
                provider: "unknown-provider",
                createdAt: 100,
                token: "private-corrupt-record-value"
            }
        ]
    });
    const operation = contractOperations(store).find(item => item.name === "list-devices")!;
    const logs: string[] = [];

    const response = await executeOperation(
        operation,
        { input: {}, credential: "shared-password" },
        {
            logger: createConsoleLogger("core-contract-test", {
                level: "trace",
                sink: (_level, line) => logs.push(line)
            })
        },
        auth
    );

    assert.equal(response.status, 500);
    assert.equal(response.error?.type, "contract_violation");
    assert.equal(response.error?.message, "operation returned an invalid response");
    assert.equal(logs.length, 1);
    assert.match(logs[0]!, /list-devices.*output schema/);
    assert.doesNotMatch(logs[0]!, /unknown-provider|private-corrupt-record-value|corrupt-device/);
});

test("strict OpenAPI describes core results, safe examples, paths, and access rules", () => {
    const document = generateOpenApi(new OperationRegistry().registerAll(contractOperations()), {
        title: "Core Contract Test",
        version: "1.0.0"
    }) as Record<string, any>;
    const ping = document.paths["/api/v1/ping"].get;
    const serverInfo = document.paths["/api/v1/server/info"].get;
    const environment = document.paths["/api/v1/server/environment"].get;
    const fcmStatus = document.paths["/api/v1/notifications/fcm/status"].get;
    const vapidStatus = document.paths["/api/v1/notifications/webpush/status"].get;
    const config = document.paths["/api/v1/config"].get;
    const devices = document.paths["/api/v1/devices"];
    const testNotification = document.paths["/api/v1/devices/test-notification"].post;
    const adminRemove = document.paths["/api/v1/admin/devices/remove"].post;
    const purge = document.paths["/api/v1/admin/devices/purge"].post;
    const remove = document.paths["/api/v1/devices/{id}"].delete;
    const listResult = devices.get.responses["200"].content["application/json"];
    const listDeviceSchema = listResult.schema.properties.data.properties.devices.items;

    assert.equal(document["x-gator-partial-contract"], undefined);
    assert.deepEqual(ping.security, []);
    assert.deepEqual(serverInfo.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(environment.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(fcmStatus.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(vapidStatus.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(config.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(devices.get.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(devices.post.security, [{ bearerAuth: [] }, { localAdmin: [] }]);
    assert.deepEqual(testNotification.security, [{ localAdmin: [] }]);
    assert.equal(
        testNotification.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.deepEqual(adminRemove.security, [{ localAdmin: [] }]);
    assert.equal(adminRemove.requestBody.content["application/json"].schema.additionalProperties, false);
    assert.equal(
        adminRemove.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.deepEqual(purge.security, [{ localAdmin: [] }]);
    assert.deepEqual(remove.security, [{ bearerAuth: [] }, { localAdmin: [] }]);

    assert.equal(ping.responses["200"].content["application/json"].schema.properties.data.additionalProperties, false);
    assert.equal(
        serverInfo.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.equal(
        environment.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.equal(
        fcmStatus.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.equal(
        vapidStatus.responses["200"].content["application/json"].schema.properties.data.additionalProperties,
        false
    );
    assert.deepEqual(
        environment.responses["200"].content["application/json"].examples["macos-environment"].value.data,
        {
            version: "2.0.15",
            platform: "darwin",
            node: "24.4.1",
            findmyNeedsKeys: true,
            isMinMonterey: true
        }
    );
    assert.equal(
        fcmStatus.responses["200"].content["application/json"].examples["configured"].value.data.projectId,
        FCM_STATUS_CONFIGURED_FIXTURE.projectId
    );
    assert.equal(
        vapidStatus.responses["200"].content["application/json"].examples["configured"].value.data.publicKey,
        WEBPUSH_STATUS_CONFIGURED_FIXTURE.publicKey
    );
    assert.equal(
        serverInfo.responses["200"].content["application/json"].schema.properties.data.properties
            .supports_download_grants.type,
        "boolean"
    );
    assert.equal(
        serverInfo.responses["200"].content["application/json"].examples["base-capabilities"].value.data
            .supports_download_grants,
        true
    );
    assert.equal(
        serverInfo.responses["200"].content["application/json"].schema.properties.data.properties
            .supports_url_preview_proxy.type,
        "boolean"
    );
    assert.equal(
        serverInfo.responses["200"].content["application/json"].examples["base-capabilities"].value.data
            .supports_url_preview_proxy,
        true
    );
    const configResult = config.responses["200"].content["application/json"];
    assert.equal(configResult.schema.properties.data.additionalProperties, false);
    assert.equal(configResult.schema.properties.data.properties.password, undefined);
    assert.equal(configResult.schema.properties.data.properties.cloudflareDdnsApiToken, undefined);
    assert.equal(configResult.schema.properties.data.properties.messageBackupSmbPassword, undefined);
    assert.equal(configResult.examples["default-config"].value.data.socketPort, 1234);
    assert.equal(listDeviceSchema.additionalProperties, false);
    assert.equal(listDeviceSchema.properties.provider.type, "string");
    assert.equal(listDeviceSchema.properties.token, undefined);
    assert.equal(listDeviceSchema.properties.subscription, undefined);
    assert.equal(listDeviceSchema.properties.keys, undefined);
    assert.deepEqual(listResult.examples["registered-devices"].value.data.devices, [
        {
            id: "842b9cf8-4278-4ed1-98d8-c085bdb7874e",
            name: "Example phone",
            provider: "fcm",
            createdAt: 1_800_000_000_000,
            lastActiveAt: 1_800_000_100_000
        }
    ]);
    assert.equal(
        devices.post.responses["200"].content["application/json"].schema.properties.data.properties.id.type,
        "string"
    );
    const registerResultProperties =
        devices.post.responses["200"].content["application/json"].schema.properties.data.properties;
    for (const secretField of ["key", "token", "bearer", "verifier", "pushEncryptionKey"]) {
        assert.equal(registerResultProperties[secretField], undefined, `registration response exposed ${secretField}`);
    }
    assert.deepEqual(Object.keys(registerResultProperties.pushEncryptionIdentity.properties).sort(), [
        "deviceId",
        "principalId",
        "serverInstallationId"
    ]);
    assert.equal(
        adminRemove.responses["200"].content["application/json"].schema.properties.data.properties.removed.type,
        "string"
    );
    assert.equal(
        adminRemove.requestBody.content["application/json"].examples["removed-device"].value.id,
        DEVICE_SUMMARY_FIXTURE.id
    );
    assert.equal(
        purge.responses["200"].content["application/json"].schema.properties.data.properties.removed.type,
        "integer"
    );
    assert.equal(remove.parameters[0].name, "id");
    assert.equal(remove.parameters[0].examples["removed-device"].value, "842b9cf8-4278-4ed1-98d8-c085bdb7874e");
});
