import { createSlice, PayloadAction } from '@reduxjs/toolkit';
import type { DeviceSummary } from '@bluebubbles/admin-contract';

export type DeviceItem = DeviceSummary;

interface DevicesState {
    devices: Array<DeviceItem>;
}

const initialState: DevicesState = {
    devices: []
};

export const DevicesSlice = createSlice({
    name: 'devices',
    initialState,
    reducers: {
        replaceAll: (state, action: PayloadAction<Array<DeviceItem>>) => {
            state.devices = action.payload;
        },
        removeById: (state, action: PayloadAction<string>) => {
            state.devices = state.devices.filter(device => device.id !== action.payload);
        },
        clear: (state) => {
            state.devices = [];
        }
    }
});

// Action creators are generated for each case reducer function
export const { replaceAll, removeById, clear } = DevicesSlice.actions;

export default DevicesSlice.reducer;
