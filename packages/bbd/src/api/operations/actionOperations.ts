import type { Operation } from "../Operation";
import { createActionHelpers, type ActionOperationDeps } from "./actionOperationHelpers";
import { buildSendOperations } from "./sendOperations";
import { buildIMessageSendOperations } from "./imessageSendOperations";
import { buildGroupChatOperations, buildTypingAndReadOperations } from "./chatOperations";
import { buildMessageChangeOperations, buildRetiredMessageDeleteOperations } from "./messageChangeOperations";
// Re-exported because src/index.ts and test/actionOperations.test.ts get these two from this file.
export { ACTION_OPERATION_ERROR_CAPABILITIES, UNSUPPORTED_RCS_ACTION_ERRORS } from "./actionOperationContracts";
// Re-exported because composeOperationRegistry.ts, src/index.ts and several tests get these from this file.
export type { ActionOperationDeps, ChatBackReader, RcsChatCache } from "./actionOperationHelpers";
export { buildMentionParts, type MentionRange } from "./sendOperations";

/**
 * The write/action operations — send, react, typing, mark-read, edit, unsend —
 * the legacy `actions.ts` / socket handlers, defined once on the Phase 4 layer and
 * routed through the messaging gateway. Production supports AppleScript for plain iMessage text,
 * dedicated narrow edit/unsend adapters, and the reviewed RCS sidecar where applicable. Other
 * retained helper-only compatibility actions fail closed because the broad transport is retired.
 */
export function buildActionOperations(deps: ActionOperationDeps): Operation[] {
    const helpers = createActionHelpers(deps);
    // Keep this order. It is the order of these operations in the published API document, which
    // test/openapi.test.ts pins, so chatOperations.ts and messageChangeOperations.ts each supply
    // two groups.
    return [
        ...buildSendOperations(deps, helpers),
        ...buildIMessageSendOperations(deps),
        ...buildTypingAndReadOperations(helpers),
        ...buildMessageChangeOperations(deps, helpers),
        ...buildGroupChatOperations(deps, helpers),
        ...buildRetiredMessageDeleteOperations(helpers)
    ];
}
