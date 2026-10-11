/** Additive negotiated synchronization for the Apple Messages source, including SMS. */
export const MESSAGE_STATE_SYNC_VERSION = 1 as const;
export const MESSAGE_STATE_PAGE_LIMIT = 500;
/** Most message GUIDs one presence request may name. */
export const MESSAGE_STATE_PRESENCE_LIMIT = 500;
export const MESSAGE_STATE_CURSOR_MAX_LENGTH = 2048;

interface MessageStateEventIdentity {
    /** Canonical unsigned decimal; never convert a sequence to a JavaScript number. */
    sequence: string;
    guid: string;
    chatGuid: string | null;
}

export type MessageStateEventV1 = MessageStateEventIdentity & (
    | { kind: "deleted"; dateDeleted: number }
    | { kind: "restored"; dateDeleted: null }
);

export interface MessageStateIdentityV1 {
    provider: "imessage";
    providerEpoch: string;
    ledgerEpoch: string;
}

export interface MessageStatePageV1 extends MessageStateIdentityV1 {
    version: 1;
    events: MessageStateEventV1[];
    cursor: string;
    hasMore: boolean;
    sequence: string;
    boundary: string;
    /** Last discarded sequence. A checkpoint at this exact floor is still resumable. */
    prunedThrough: string;
}

/** Realtime entity ordering never advances the client's contiguous REST checkpoint. */
export type MessageStateChangedV1 = MessageStateIdentityV1 & MessageStateEventV1 & { version: 1 };

export type ProviderRepairRequestV2 =
    | { version: 2; action: "begin"; provider: "imessage" }
    | { version: 2; action: "finish" | "cancel"; provider: "imessage"; token: string };

export type ProviderRepairResultV2 =
    | (MessageStateIdentityV1 & {
          version: 2;
          action: "begin";
          token: string;
          expiresAt: number;
          /** Exact immutable stream boundary captured before the first repair page. */
          checkpoint: string;
          sequence: string;
      })
    | (MessageStateIdentityV1 & {
          version: 2;
          action: "finish";
          stable: true;
          checkpoint: string;
          sequence: string;
      })
    | { version: 2; action: "cancel"; provider: "imessage"; cancelled: boolean };
