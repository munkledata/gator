import React, { useEffect, useId, useRef } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

export interface IMessageRestoredFeaturesFieldProps {
    helpText?: string;
}

/**
 * FP-006 owner switch (`imessage_restored_features_enabled`, default off). The server reads it on
 * every check, so saving it needs no restart. It is only one of three conditions: the restored
 * features also need the approved Messages helper build, connected right now.
 */
export const IMessageRestoredFeaturesField = ({ helpText }: IMessageRestoredFeaturesFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = useAppSelector(state => state.config.imessage_restored_features_enabled) ?? false;
    const mutationStatus = useAppSelector(state => state.configMutations.imessage_restored_features_enabled?.status);
    const pendingValueRef = useRef<boolean | null>(null);
    const helpId = useId();
    const boundaryId = useId();

    useEffect(() => {
        if (mutationStatus !== 'pending') pendingValueRef.current = null;
    }, [mutationStatus]);

    const onChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        const nextValue = event.currentTarget.checked;
        if (pendingValueRef.current === nextValue) return;

        pendingValueRef.current = nextValue;
        dispatch(setConfig({ name: 'imessage_restored_features_enabled', value: nextValue }));
    };

    return (
        <Box role="group" aria-label="Restored iMessage features setting" aria-busy={mutationStatus === 'pending'}>
            <Checkbox
                id="imessage_restored_features_enabled"
                checked={enabled}
                onChange={onChange}
                label="Restored iMessage features"
                aria-describedby={`${helpId} ${boundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        When enabled, paired apps can use the restored iMessage group reactions, replies, edits,
                        unsends, effects and richer attachments sent through the Messages helper.
                    </Text>
                )}
            </Text>
            <Text id={boundaryId} fz="xs" c="dimmed">
                These features work only while the approved Messages helper is connected. The change applies
                right away; no restart is needed.
            </Text>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Restored iMessage features setting…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Restored iMessage features setting saved.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The Restored iMessage features setting could not be confirmed. This page restored the previous
                    confirmed value, but the server may already have saved the change. Reload the dashboard to see
                    the saved value.
                </Text>
            )}
        </Box>
    );
};
