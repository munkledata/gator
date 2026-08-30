import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { WebhookItem } from '../utils/WebhooksApi';

export type { WebhookItem } from '../utils/WebhooksApi';

export interface WebhooksState {
    webhooks: WebhookItem[];
}

const initialState: WebhooksState = {
    webhooks: []
};

/**
 * Webhook state transitions only. Network calls and user notifications belong to the layout so a
 * failed mutation cannot make Redux claim the daemon changed when it did not.
 */
export const WebhooksSlice = createSlice({
    name: 'webhooks',
    initialState,
    reducers: {
        replaceAll: (state, action: PayloadAction<WebhookItem[]>) => {
            state.webhooks = action.payload;
        },
        upsert: (state, action: PayloadAction<WebhookItem>) => {
            const index = state.webhooks.findIndex(webhook => webhook.id === action.payload.id);
            if (index === -1) state.webhooks.push(action.payload);
            else state.webhooks[index] = action.payload;
        },
        remove: (state, action: PayloadAction<string>) => {
            state.webhooks = state.webhooks.filter(webhook => webhook.id !== action.payload);
        }
    }
});

export const { replaceAll, upsert, remove } = WebhooksSlice.actions;

export default WebhooksSlice.reducer;
