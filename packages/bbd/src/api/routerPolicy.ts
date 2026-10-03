import { RCS_ATTACHMENT_GUID_MAX_LENGTH } from "../rcs/rcsProviderIdentity";

/** All listeners must carry the longest canonical public ID without unbounded route matching. */
export const API_ROUTER_OPTIONS = Object.freeze({ maxParamLength: RCS_ATTACHMENT_GUID_MAX_LENGTH });
