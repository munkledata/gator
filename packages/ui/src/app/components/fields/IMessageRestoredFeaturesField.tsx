import React, { useId } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';

export interface IMessageRestoredFeaturesFieldProps {
    helpText?: string;
}

/**
 * FP-006 owner switch (`imessageRestoredFeaturesEnabled`, default off). The server reads it on
 * every check, so saving it needs no restart. It is only one of three conditions: the restored
 * features also need the approved Messages helper build, connected right now.
 */
export const IMessageRestoredFeaturesField = ({ helpText }: IMessageRestoredFeaturesFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = useAppSelector(state => state.config.imessageRestoredFeaturesEnabled) ?? false;
    const mutationStatus = useAppSelector(state => state.configMutations.imessageRestoredFeaturesEnabled?.status);
    const saving = mutationStatus === 'pending';
    const rememberFocus = useSaveFocusReturn(saving);
    const helpId = useId();
    const boundaryId = useId();

    // The checkbox is disabled while it saves, so a second change cannot start before the first ends.
    const onChange = (event: React.ChangeEvent<HTMLInputElement>) => {
        rememberFocus();
        dispatch(setConfig({ name: 'imessageRestoredFeaturesEnabled', value: event.currentTarget.checked }));
    };

    return (
        <Box role="group" aria-label="Restored iMessage features setting" aria-busy={saving}>
            <Checkbox
                id="imessage_restored_features_enabled"
                disabled={saving}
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
            {saving && (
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
