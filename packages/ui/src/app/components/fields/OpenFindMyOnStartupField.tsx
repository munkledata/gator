import React, { useEffect, useId, useRef } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

export interface OpenFindMyOnStartupFieldProps {
    helpText?: string;
}

export const OpenFindMyOnStartupField = ({ helpText }: OpenFindMyOnStartupFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const openFindMyOnStartup: boolean = (useAppSelector(state => state.config.open_findmy_on_startup) ?? false);
    const openFindMyConfigured = useAppSelector(state =>
        Object.prototype.hasOwnProperty.call(state.config, 'open_findmy_on_startup')
    );
    const mutationStatus = useAppSelector(state => state.configMutations.open_findmy_on_startup?.status);
    const savePending = mutationStatus === 'pending';
    const saveAdmissionRef = useRef(false);
    const restoreFocusRef = useRef(false);
    const checkboxRef = useRef<HTMLInputElement>(null);
    const helpId = useId();
    const effectBoundaryId = useId();

    useEffect(() => {
        if (savePending) return;

        saveAdmissionRef.current = false;
        if (!restoreFocusRef.current) return;

        restoreFocusRef.current = false;
        const activeElement = document.activeElement;
        if (!activeElement || activeElement === document.body || activeElement === checkboxRef.current) {
            checkboxRef.current?.focus();
        }
    }, [savePending]);

    const onOpenFindMyOnStartupChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        if (!openFindMyConfigured || saveAdmissionRef.current || savePending) return;

        saveAdmissionRef.current = true;
        restoreFocusRef.current = document.activeElement === event.currentTarget;
        dispatch(setConfig({ name: 'open_findmy_on_startup', value: event.currentTarget.checked }));
    };

    return (
        <Box role="group" aria-label="Open Find My on Startup setting" aria-busy={savePending}>
            <Checkbox
                ref={checkboxRef}
                id='open_findmy_on_startup'
                checked={openFindMyOnStartup}
                disabled={savePending}
                onChange={onOpenFindMyOnStartupChange}
                label='Open Find My on Startup'
                aria-describedby={`${helpId} ${effectBoundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        When enabled, Gator opens and then hides the Find My app when the server starts.
                        This prompts Find My to refresh locations so the server can cache them for clients.
                    </Text>
                )}
            </Text>
            <Text id={effectBoundaryId} fz="xs" c="dimmed">
                Saving this preference does not open Find My now. Restart Gator to use the new preference.
            </Text>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Find My startup preference…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Find My startup preference saved. Restart Gator to use it.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The Find My startup preference could not be confirmed. This page restored the previous
                    confirmed value. Reload the dashboard to check what is saved before restarting Gator.
                </Text>
            )}
        </Box>
    );
};
