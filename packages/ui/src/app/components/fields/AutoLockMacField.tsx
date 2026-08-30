import React from 'react';
import {
    Box,
    Checkbox,
    Text
} from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

export interface AutoLockMacFieldProps {
    helpText?: string;
}

export const AutoLockMacField = ({ helpText }: AutoLockMacFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const autoLock: boolean = (useAppSelector(state => state.config.auto_lock_mac) ?? false);
    const mutationStatus = useAppSelector(state => state.configMutations.auto_lock_mac?.status);
    const helpId = React.useId();
    const effectBoundaryId = React.useId();

    return (
        <Box role="group" aria-label="Automatic Mac lock setting" aria-busy={mutationStatus === 'pending'}>
            <Checkbox
                id='auto_lock_mac'
                checked={autoLock}
                onChange={event => {
                    dispatch(setConfig({
                        name: 'auto_lock_mac',
                        value: event.currentTarget.checked
                    }));
                }}
                label='Lock Mac When Gator Starts'
                aria-describedby={`${helpId} ${effectBoundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        When enabled, Gator asks macOS to lock the server Mac once each time the desktop app starts.
                    </Text>
                )}
            </Text>
            <Text id={effectBoundaryId} fz="xs" c="dimmed">
                This saves a startup preference. It does not lock the server Mac now; the next Gator launch asks
                macOS to lock once.
            </Text>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving automatic-lock preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Automatic-lock preference saved. The next Gator launch will ask macOS to lock once.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The automatic-lock preference could not be confirmed. This page restored the previous confirmed
                    value, but the server may already have saved the change. Reload the dashboard before relying on
                    the next Gator launch.
                </Text>
            )}
        </Box>
    );
};
