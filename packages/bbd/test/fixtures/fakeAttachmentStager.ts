import path from "node:path";
import type {
    AttachmentStager,
    AttachmentStagingLease
} from "../../src/messaging/MessageSender";

export interface FakeStagedAttachment {
    name: string;
    data: Buffer;
    prepared: boolean;
    preserved: boolean;
    discarded: boolean;
}
/** Minimal lifecycle-aware test double; production tests cover the real secure disk stager. */
export class FakeAttachmentStager implements AttachmentStager {
    readonly staged: FakeStagedAttachment[] = [];

    async stage(name: string, data: Buffer): Promise<AttachmentStagingLease> {
        const record: FakeStagedAttachment = {
            name,
            data: Buffer.from(data),
            prepared: false,
            preserved: false,
            discarded: false
        };
        this.staged.push(record);
        return {
            filePath: path.join("/test-secure-staging", name),
            prepareForHandoff: async () => {
                record.prepared = true;
            },
            preserve: async () => {
                record.preserved = true;
            },
            discard: async () => {
                record.discarded = true;
            }
        };
    }
}
