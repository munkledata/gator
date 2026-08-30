import React, { useEffect, useId, useRef } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

export interface StartMinimizedFieldProps {
    helpText?: string;
}

export const StartMinimizedField = ({ helpText }: StartMinimizedFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const startMinimized: boolean = useAppSelector(state => state.config.start_minimized) ?? false;
    const mutationStatus = useAppSelector(state => state.configMutations.start_minimized?.status);
    const pendingValueRef = useRef<boolean | null>(null);
    const helpId = useId();
    const effectBoundaryId = useId();

    useEffect(() => {
        if (mutationStatus !== 'pending') pendingValueRef.current = null;
    }, [mutationStatus]);

    const onStartMinimizedChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        const nextValue = event.currentTarget.checked;
        if (pendingValueRef.current === nextValue) return;

        pendingValueRef.current = nextValue;
        dispatch(setConfig({ name: 'start_minimized', value: nextValue }));
    };

    return (
        <Box role="group" aria-label="Start Minimized setting" aria-busy={mutationStatus === 'pending'}>
            <Checkbox
                id="start_minimized"
                checked={startMinimized}
                onChange={onStartMinimizedChange}
                label="Start Minimized"
                aria-describedby={`${helpId} ${effectBoundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        When enabled, Gator&apos;s macOS desktop window starts minimized on the server Mac.
                    </Text>
                )}
            </Text>
            <Text id={effectBoundaryId} fz="xs" c="dimmed">
                This setting affects only Gator&apos;s macOS desktop window on the server Mac. Saving it does not
                minimize that window now; restart the desktop app before relying on the new preference.
            </Text>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Start Minimized preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Start Minimized preference saved. Restart Gator&apos;s desktop app on the server Mac before relying
                    on it.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The Start Minimized preference could not be confirmed. This page restored the previous confirmed
                    value, but the server may already have saved the change. Reload the dashboard before restarting
                    Gator&apos;s desktop app on the server Mac.
                </Text>
            )}
        </Box>
    );
};
