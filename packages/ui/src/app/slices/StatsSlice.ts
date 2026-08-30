import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type { StatsRangeV1, StatsSnapshotV1 } from '@bluebubbles/protocol';

export interface StatsState {
    requestedRange: StatsRangeV1;
    snapshot: StatsSnapshotV1 | null;
    loading: boolean;
    error: string | null;
}

const initialState: StatsState = {
    requestedRange: '30-days',
    snapshot: null,
    loading: false,
    error: null
};

export const StatsSlice = createSlice({
    name: 'stats',
    initialState,
    reducers: {
        startStatsRequest: (state, action: PayloadAction<StatsRangeV1>) => {
            state.requestedRange = action.payload;
            state.snapshot = null;
            state.loading = true;
            state.error = null;
        },
        receiveStatsSnapshot: (state, action: PayloadAction<StatsSnapshotV1>) => {
            // A slower response for the previous dropdown selection must never replace the newer
            // selection. This also guarantees every visible card belongs to one snapshot/range.
            if (action.payload.range !== state.requestedRange) return;
            state.snapshot = action.payload;
            state.loading = false;
            state.error = null;
        },
        failStatsRequest: (
            state,
            action: PayloadAction<{ range: StatsRangeV1; message: string }>
        ) => {
            if (action.payload.range !== state.requestedRange) return;
            state.snapshot = null;
            state.loading = false;
            state.error = action.payload.message;
        }
    }
});

export const { startStatsRequest, receiveStatsSnapshot, failStatsRequest } = StatsSlice.actions;

export default StatsSlice.reducer;
