import React, { useId } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';

export interface HideDockIconFieldProps {
    helpText?: string;
}

export const HideDockIconField = ({ helpText }: HideDockIconFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const hideDockIcon: boolean = (useAppSelector(state => state.config.hideDockIcon) ?? false);
    const mutationStatus = useAppSelector(state => state.configMutations.hideDockIcon?.status);
    const saving = mutationStatus === 'pending';
    const rememberFocus = useSaveFocusReturn(saving);
    const helpId = useId();
    const runtimeBoundaryId = useId();

    // The checkbox is disabled while it saves, so a second change cannot start before the first ends.
    const onHideDockIconChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        rememberFocus();
        dispatch(setConfig({ name: 'hideDockIcon', value: event.currentTarget.checked }));
    };

    return (
        <Box role="group" aria-label="Dock icon setting" aria-busy={saving}>
            <Checkbox
                id='hide_dock_icon'
                disabled={saving}
                checked={hideDockIcon}
                onChange={onHideDockIconChange}
                label="Hide Dock Icon"
                aria-describedby={`${helpId} ${runtimeBoundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        Hiding the Dock icon on the server Mac will not close Gator. You can open its window again
                        from the server Mac&apos;s status bar icon.
                    </Text>
                )}
            </Text>
            <Text id={runtimeBoundaryId} fz="xs" c="dimmed">
                Gator saves this preference, then asks its macOS desktop app to apply it live when available.
                This page does not receive final confirmation of the server Mac&apos;s Dock state.
            </Text>
            {saving && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Dock icon preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Dock icon preference saved. Final visibility on the server Mac is not confirmed here.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The Dock icon preference could not be confirmed. This page restored the previous confirmed value,
                    but the desktop app may already have applied the change. Check the server Mac&apos;s Dock before
                    trying again.
                </Text>
            )}
        </Box>
    );
};
