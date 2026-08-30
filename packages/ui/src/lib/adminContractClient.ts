import { createAdminContractClient } from '@bluebubbles/admin-contract';
import { apiClient } from './apiClient';

/** Shared dashboard client; apiClient still decides ordinary HTTP versus privileged bridge. */
export const adminContractClient = createAdminContractClient((method, path, body) => {
    return body === undefined
        ? apiClient.request(method, path)
        : apiClient.request(method, path, body);
});
