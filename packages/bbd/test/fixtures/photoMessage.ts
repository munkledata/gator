import { serializeMessage } from "../../src/serialize/messageSerializer";

/**
 * A received iMessage carrying `count` HEIC photos, built by the real serializer from synthetic
 * chat.db rows, so its size matches what the live fanout pushes. chat.db stores one U+FFFC
 * placeholder per attachment ahead of the caption. No value is copied from a real conversation.
 */
export function photoMessageDto(count: number, caption: string | null): Record<string, unknown> {
    const attachments = Array.from({ length: count }, (_, i) => ({
        ROWID: 900 + i,
        guid: `at_${i}_6F1C2A9E-4B3D-4E5F-8A9B-0C1D2E3F${String(4000 + i)}`,
        uti: "public.heic",
        mime_type: "image/heic",
        transfer_name: `IMG_${4800 + i}.HEIC`,
        total_bytes: 2_345_678 + i,
        is_sticker: 0,
        hide_attachment: 0
    }));
    const dto = serializeMessage(
        {
            ROWID: 41_234,
            guid: "5D2C7B1A-9E8F-4A3B-8C7D-6E5F4A3B2C1D",
            text: `${"￼".repeat(count)}${caption ?? ""}`,
            handle_id: 7,
            service: "iMessage",
            date: 784_000_000_000_000_000,
            is_from_me: 0,
            cache_has_attachments: 1
        },
        {
            chats: [
                {
                    ROWID: 12,
                    guid: "any;-;+15551234567",
                    chat_identifier: "+15551234567",
                    service_name: "iMessage",
                    style: 45
                }
            ],
            handle: { ROWID: 7, id: "+15551234567", service: "iMessage" },
            attachments
        }
    );
    return { ...dto, chatGuid: "any;-;+15551234567" };
}
