import { createSlice, PayloadAction } from '@reduxjs/toolkit';

export interface NotificationItem {
    id: string | number;
    message: string;
    type: string;
    timestamp: Date;
    read?: boolean;
}

interface NotificationState {
    max: number;
    notifications: Array<NotificationItem>;
}

const initialState: NotificationState = {
    max: 25,
    notifications: []
};

export const NotificationsSlice = createSlice({
    name: 'notifications',
    initialState,
    reducers: {
        add: (state, action: PayloadAction<NotificationItem>) => {
            const exists = state.notifications.find(e => e.id === action.payload.id);
            if (!exists) {
                state.notifications.push(action.payload);
                // Newest-first, then cap — so a full list drops the OLDEST, never the new arrival.
                state.notifications.sort((a, b) => a.timestamp > b.timestamp ? -1 : 1);
                state.notifications = state.notifications.slice(0, state.max);
            }
        },
        addAll: (state, action: PayloadAction<Array<NotificationItem>>) => {
            let added = 0;
            for (const i of action.payload) {
                const exists = state.notifications.find(e => e.id === i.id);
                if (!exists) {
                    state.notifications.push(i);
                    added += 1;
                }
                
            }
            
            if (added > 0) {
                // Newest-first, then cap — so a full list drops the OLDEST, never the new arrivals.
                state.notifications.sort((a, b) => a.timestamp > b.timestamp ? -1 : 1);
                state.notifications = state.notifications.slice(0, state.max);
            }
        },
        clear: state => {
            state.notifications = [];
        },
        markReadLocally: (state, action: PayloadAction<Array<string | number>>) => {
            const alertIds = new Set(action.payload);
            for (const notification of state.notifications) {
                if (alertIds.has(notification.id)) {
                    notification.read = true;
                }
            }
        }
    }
});

// Action creators are generated for each case reducer function
export const { add, addAll, clear, markReadLocally } = NotificationsSlice.actions;

export default NotificationsSlice.reducer;
