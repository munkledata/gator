import { createSlice, type PayloadAction } from '@reduxjs/toolkit';
import type {
    PermissionStatus,
    PermissionsResult,
    PrivateApiRequirement,
    PrivateApiRequirementsResult
} from '@bluebubbles/admin-contract';

export type RequirementStatus = PermissionStatus;
export type PrivateApiRequirementStatus = PrivateApiRequirement;

/**
 * Live host observations are intentionally separate from persisted configuration. They can be
 * refreshed or become unavailable without ever being sent through `set-config`.
 */
export interface RuntimeStatusState {
    permissions: PermissionsResult;
    privateApiRequirements: PrivateApiRequirementsResult;
}

export const initialRuntimeStatusState: RuntimeStatusState = {
    permissions: [],
    privateApiRequirements: []
};

const RuntimeStatusSlice = createSlice({
    name: 'runtimeStatus',
    initialState: initialRuntimeStatusState,
    reducers: {
        replacePermissions: (state, action: PayloadAction<PermissionsResult>) => {
            state.permissions = action.payload;
        },
        replacePrivateApiRequirements: (
            state,
            action: PayloadAction<PrivateApiRequirementsResult>
        ) => {
            state.privateApiRequirements = action.payload;
        }
    }
});

export const { replacePermissions, replacePrivateApiRequirements } = RuntimeStatusSlice.actions;

export default RuntimeStatusSlice.reducer;
