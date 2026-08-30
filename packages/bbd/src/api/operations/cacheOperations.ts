import { z } from "zod";
import {
    AdminDashboardOperations,
    ATTACHMENT_CACHE_CLEAR_FIXTURE,
    ATTACHMENT_CACHE_INFO_FIXTURE
} from "@bluebubbles/admin-contract";
import { defineContractOperation, type Operation } from "../Operation";
import type { RcsMediaCache } from "../../rcs/RcsMediaCache";

const Empty = z.object({}).strict();

export interface CacheOperationDeps {
    attachmentCache: Pick<RcsMediaCache, "info" | "clear">;
}

/** First-class local-admin controls for the one attachment byte cache the daemon owns. */
export function buildCacheOperations({ attachmentCache }: CacheOperationDeps): Operation[] {
    return [
        defineContractOperation({
            ...AdminDashboardOperations.getAttachmentCacheInfo,
            auth: true,
            adminOnly: true,
            input: Empty,
            summary: "Count bytes currently held in the RCS attachment cache",
            examples: [
                {
                    name: "cache-usage",
                    input: {},
                    output: ATTACHMENT_CACHE_INFO_FIXTURE
                }
            ],
            handler: () => {
                const info = attachmentCache.info();
                return { count: info.count, size: info.size };
            }
        }),
        defineContractOperation({
            ...AdminDashboardOperations.clearAttachmentCache,
            auth: true,
            adminOnly: true,
            input: Empty,
            summary: "Remove bytes from the RCS attachment cache",
            examples: [
                {
                    name: "cleared-cache",
                    input: {},
                    output: ATTACHMENT_CACHE_CLEAR_FIXTURE
                }
            ],
            handler: () => {
                const result = attachmentCache.clear();
                return {
                    removed: result.removed,
                    bytesFreed: result.bytesFreed,
                    remaining: {
                        count: result.remaining.count,
                        size: result.remaining.size
                    }
                };
            }
        })
    ];
}
