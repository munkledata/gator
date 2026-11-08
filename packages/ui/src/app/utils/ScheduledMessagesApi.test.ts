import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SchedulingChatsResult } from "@bluebubbles/admin-contract";

const {
    requestMock,
    queryChatsMock,
    listScheduledMessagesMock,
    createScheduledMessageMock,
    updateScheduledMessageMock,
    deleteScheduledMessageMock,
    deleteAllScheduledMessagesMock
} = vi.hoisted(() => ({
    requestMock: vi.fn(),
    queryChatsMock: vi.fn(),
    listScheduledMessagesMock: vi.fn(),
    createScheduledMessageMock: vi.fn(),
    updateScheduledMessageMock: vi.fn(),
    deleteScheduledMessageMock: vi.fn(),
    deleteAllScheduledMessagesMock: vi.fn()
}));
vi.mock("lib/apiClient", () => ({ apiClient: { request: requestMock } }));
vi.mock("lib/adminContractClient", () => ({
    adminContractClient: {
        queryChats: queryChatsMock,
        listScheduledMessages: listScheduledMessagesMock,
        createScheduledMessage: createScheduledMessageMock,
        updateScheduledMessage: updateScheduledMessageMock,
        deleteScheduledMessage: deleteScheduledMessageMock,
        deleteAllScheduledMessages: deleteAllScheduledMessagesMock
    }
}));

import {
    createScheduledMessage,
    deleteAllScheduledMessages,
    deleteScheduledMessage,
    listChatsForScheduling,
    listScheduledMessages,
    SCHEDULED_MESSAGE_TIMEOUT_MESSAGE,
    SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS,
    updateScheduledMessage,
    type CreateScheduledMessageInput,
    type ScheduledMessage,
    type UpdateScheduledMessageInput
} from "./ScheduledMessagesApi";

const UUID_ONE = "2bf87e43-3cf5-472d-9ba7-c4f3a3c82a01";
const UUID_TWO = "880475cf-208d-41ec-b6dc-06eaf753940a";

const message = (id = UUID_ONE) => ({
    id,
    chatGuid: "iMessage;-;+15551234567",
    text: "Hello later",
    scheduledFor: 4_086_144_000_000,
    status: "pending"
});

beforeEach(() => vi.clearAllMocks());

describe("ScheduledMessagesApi", () => {
    it("delegates hydrated chat loading to the zero-argument strict shared client", async () => {
        const chats: SchedulingChatsResult["chats"] = [
            {
                guid: "iMessage;-;chat123",
                chatIdentifier: "chat123",
                displayName: null,
                style: 43,
                isArchived: false,
                groupId: "group123",
                participants: [
                    {
                        address: "+15550001111",
                        country: "US",
                        uncanonicalizedId: null,
                        service: "iMessage"
                    }
                ]
            }
        ];
        const result: SchedulingChatsResult = { chats };
        queryChatsMock.mockResolvedValue(result);

        await expect(listChatsForScheduling()).resolves.toBe(chats);
        expect(queryChatsMock).toHaveBeenCalledTimes(1);
        expect(queryChatsMock.mock.calls[0]).toEqual([]);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("propagates a shared-client rejection without a raw fallback", async () => {
        const failure = new Error("shared query-chats rejected an unhydrated response");
        queryChatsMock.mockRejectedValue(failure);

        await expect(listChatsForScheduling()).rejects.toBe(failure);
        expect(queryChatsMock).toHaveBeenCalledTimes(1);
        expect(queryChatsMock.mock.calls[0]).toEqual([]);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("delegates listing to the zero-argument strict shared client", async () => {
        const scheduledMessages = [message()];
        listScheduledMessagesMock.mockResolvedValue({ scheduledMessages });

        await expect(listScheduledMessages()).resolves.toBe(scheduledMessages);
        expect(listScheduledMessagesMock).toHaveBeenCalledTimes(1);
        expect(listScheduledMessagesMock.mock.calls[0]).toEqual([]);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("propagates strict list failures without falling back to raw transport", async () => {
        const failure = new Error("shared scheduled list rejected the response");
        listScheduledMessagesMock.mockRejectedValue(failure);

        await expect(listScheduledMessages()).rejects.toBe(failure);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("delegates create to the strict shared client and preserves the result object", async () => {
        const input: CreateScheduledMessageInput = {
            chatGuid: "iMessage;-;+15551234567",
            text: "Hello later",
            scheduledFor: 4_086_144_000_000,
            schedule: { type: "once" },
            method: "private-api"
        };
        const result = { ...message(), schedule: { type: "once" }, method: "private-api" };
        createScheduledMessageMock.mockResolvedValue(result);

        await expect(createScheduledMessage(input)).resolves.toBe(result);
        expect(createScheduledMessageMock).toHaveBeenCalledWith(input);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("bounds a never-settling list read while keeping its late physical result observed", async () => {
        vi.useFakeTimers();
        let resolveList!: (value: { scheduledMessages: ScheduledMessage[] }) => void;
        listScheduledMessagesMock.mockReturnValue(
            new Promise(resolve => {
                resolveList = resolve;
            })
        );

        try {
            const request = listScheduledMessages();
            const rejection = expect(request).rejects.toThrow(SCHEDULED_MESSAGE_TIMEOUT_MESSAGE);
            await vi.advanceTimersByTimeAsync(SCHEDULED_MESSAGE_VISIBLE_TIMEOUT_MS);
            await rejection;

            resolveList({ scheduledMessages: [message()] as ScheduledMessage[] });
            await Promise.resolve();
            expect(listScheduledMessagesMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("waits for a create however long the Mac's confirmation prompt stays open", async () => {
        vi.useFakeTimers();
        let resolveCreate!: (value: ReturnType<typeof message>) => void;
        createScheduledMessageMock.mockReturnValue(
            new Promise<ReturnType<typeof message>>(resolve => {
                resolveCreate = resolve;
            })
        );
        const input: CreateScheduledMessageInput = {
            chatGuid: "iMessage;-;+15551234567",
            text: "Hello later",
            scheduledFor: 4_086_144_000_000
        };

        try {
            let settled = false;
            const request = createScheduledMessage(input).finally(() => {
                settled = true;
            });
            // The desktop shell may keep the native prompt open for minutes; nothing gives up meanwhile.
            await vi.advanceTimersByTimeAsync(10 * 60_000);
            expect(settled).toBe(false);

            const created = message();
            resolveCreate(created);
            await expect(request).resolves.toBe(created);
            expect(createScheduledMessageMock).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });

    it("delegates update with the URL id merged into the shared input and preserves the result", async () => {
        const input: UpdateScheduledMessageInput = {
            text: "Edited later",
            scheduledFor: 4_086_144_100_000,
            schedule: { type: "once" }
        };
        const result = { ...message(), text: "Edited later", scheduledFor: input.scheduledFor };
        updateScheduledMessageMock.mockResolvedValue(result);

        await expect(updateScheduledMessage(UUID_ONE, input)).resolves.toBe(result);
        expect(updateScheduledMessageMock).toHaveBeenCalledWith({ id: UUID_ONE, ...input });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("keeps the explicit URL id authoritative over an unexpected runtime patch id", async () => {
        const input = {
            id: UUID_TWO,
            text: "Edited later"
        } as UpdateScheduledMessageInput;
        const result = { ...message(), text: input.text };
        updateScheduledMessageMock.mockResolvedValue(result);

        await expect(updateScheduledMessage(UUID_ONE, input)).resolves.toBe(result);
        expect(updateScheduledMessageMock).toHaveBeenCalledWith({
            text: "Edited later",
            id: UUID_ONE
        });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("preserves strict-client create and update rejection identity without a raw fallback", async () => {
        const createFailure = new Error("shared scheduled create rejected the response");
        const updateFailure = new Error("shared scheduled update rejected the response");
        createScheduledMessageMock.mockRejectedValueOnce(createFailure);
        updateScheduledMessageMock.mockRejectedValueOnce(updateFailure);

        await expect(
            createScheduledMessage({
                chatGuid: "iMessage;-;+15551234567",
                text: "Hello later",
                scheduledFor: 4_086_144_000_000
            })
        ).rejects.toBe(createFailure);
        await expect(updateScheduledMessage(UUID_ONE, { text: "Edited" })).rejects.toBe(updateFailure);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("passes the explicit paired-null attachment removal through the shared client", async () => {
        const input: UpdateScheduledMessageInput = {
            text: "Keep this caption",
            attachmentName: null,
            attachmentData: null
        };
        const result = { ...message(), text: input.text };
        updateScheduledMessageMock.mockResolvedValue(result);

        await expect(updateScheduledMessage(UUID_ONE, input)).resolves.toBe(result);
        expect(updateScheduledMessageMock).toHaveBeenCalledWith({ id: UUID_ONE, ...input });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("delegates single deletion to the strict shared client without a raw request", async () => {
        const result = { removed: true };
        deleteScheduledMessageMock.mockResolvedValue(result);

        await expect(deleteScheduledMessage(UUID_ONE)).resolves.toBe(result);
        expect(deleteScheduledMessageMock).toHaveBeenCalledWith({ id: UUID_ONE });
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("delegates delete-all to the zero-argument strict shared client", async () => {
        const result = { removed: 2 };
        deleteAllScheduledMessagesMock.mockResolvedValue(result);

        await expect(deleteAllScheduledMessages()).resolves.toBe(result);
        expect(deleteAllScheduledMessagesMock).toHaveBeenCalledTimes(1);
        expect(deleteAllScheduledMessagesMock.mock.calls[0]).toEqual([]);
        expect(requestMock).not.toHaveBeenCalled();
    });

    it("propagates strict-client deletion failures without falling back to raw transport", async () => {
        const failure = new Error("shared scheduled deletion rejected the response");
        deleteScheduledMessageMock.mockRejectedValueOnce(failure);
        deleteAllScheduledMessagesMock.mockRejectedValueOnce(failure);

        await expect(deleteScheduledMessage(UUID_TWO)).rejects.toBe(failure);
        await expect(deleteAllScheduledMessages()).rejects.toBe(failure);
        expect(requestMock).not.toHaveBeenCalled();
    });
});
