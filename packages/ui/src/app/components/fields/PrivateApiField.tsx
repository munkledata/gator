import React, { useEffect, useId, useRef, useState } from 'react';
import {
    Checkbox,
    Text,
    Box,
    Stack,
    Group
} from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { PrivateApiRequirements } from '../PrivateApiRequirements';
import { PrivateApiStatus, type PrivateApiStatusSnapshot } from '../PrivateApiStatus';

export interface PrivateApiFieldProps {
    helpTextMessages?: string;
    helpTextFaceTime?: string;
}

const DEFAULT_MESSAGES_HELP = (
    'The legacy all-purpose Messages Private API switch is retired. This build uses a reviewed Messages helper only ' +
    'for separately approved features. Turning off an older saved switch does not disable those reviewed features.'
);

const DEFAULT_FACETIME_HELP = (
    'The legacy all-purpose FaceTime Private API switch is retired, and no reviewed FaceTime helper is included. ' +
    'You can turn off an older saved switch.'
);

export const PrivateApiField = ({ helpTextMessages, helpTextFaceTime }: PrivateApiFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const privateApi: boolean = (useAppSelector(state => state.config.enablePrivateApi) ?? false);
    const ftPrivateApi: boolean = (useAppSelector(state => state.config.enableFtPrivateApi) ?? false);
    const privateApiMutationStatus = useAppSelector(state => state.configMutations.enablePrivateApi?.status);
    const ftPrivateApiMutationStatus = useAppSelector(state => state.configMutations.enableFtPrivateApi?.status);
    const savePending = privateApiMutationStatus === 'pending' || ftPrivateApiMutationStatus === 'pending';
    const saveFailed = !savePending && (
        privateApiMutationStatus === 'failed' || ftPrivateApiMutationStatus === 'failed'
    );
    const saveConfirmed = !savePending && !saveFailed && (
        privateApiMutationStatus === 'confirmed' || ftPrivateApiMutationStatus === 'confirmed'
    );
    const failedPreference = privateApiMutationStatus === 'failed'
        ? ftPrivateApiMutationStatus === 'failed'
            ? 'Legacy Messages and FaceTime Private API preferences remain'
            : 'The legacy Messages Private API preference remains'
        : 'The legacy FaceTime Private API preference remains';
    const [availability, setAvailability] = useState({
        messages: false,
        facetime: false,
        messagesEnabled: false,
        facetimeEnabled: false,
        confirmed: false
    });
    const saveAdmissionRef = useRef(false);
    const saveOriginRef = useRef<HTMLInputElement | null>(null);
    const saveDisablesOriginRef = useRef(false);
    const preferenceGroupRef = useRef<HTMLDivElement>(null);
    const messagesHelpId = useId();
    const faceTimeHelpId = useId();

    const onConfirmedStatus = (status: PrivateApiStatusSnapshot): void => {
        setAvailability({
            messages: status.available === true,
            facetime: status.ft_available === true,
            messagesEnabled: status.enabled === true,
            facetimeEnabled: status.ft_enabled === true,
            confirmed: true
        });
    };

    const effectivePrivateApi = privateApi || availability.messagesEnabled;
    const effectiveFtPrivateApi = ftPrivateApi || availability.facetimeEnabled;

    useEffect(() => {
        if (savePending) return;

        if (privateApiMutationStatus === 'confirmed' || ftPrivateApiMutationStatus === 'confirmed') {
            setAvailability(current => ({
                ...current,
                ...(privateApiMutationStatus === 'confirmed' ? { messagesEnabled: false } : {}),
                ...(ftPrivateApiMutationStatus === 'confirmed' ? { facetimeEnabled: false } : {})
            }));
        }

        saveAdmissionRef.current = false;
        const origin = saveOriginRef.current;
        const shouldMoveToGroup = saveConfirmed && saveDisablesOriginRef.current;
        saveOriginRef.current = null;
        saveDisablesOriginRef.current = false;
        if (!origin) return;

        const activeElement = document.activeElement;
        if (!activeElement || activeElement === document.body || activeElement === origin) {
            if (shouldMoveToGroup || origin.disabled) preferenceGroupRef.current?.focus();
            else origin.focus();
        }
    }, [ftPrivateApiMutationStatus, privateApiMutationStatus, saveConfirmed, savePending]);

    const savePreference = (
        name: 'enablePrivateApi' | 'enableFtPrivateApi',
        event: React.ChangeEvent<HTMLInputElement>
    ): void => {
        const nextValue = event.currentTarget.checked;
        if ((saveAdmissionRef.current || savePending) && nextValue) {
            return;
        }

        saveAdmissionRef.current = true;
        saveOriginRef.current = document.activeElement === event.currentTarget ? event.currentTarget : null;
        saveDisablesOriginRef.current = !nextValue;
        dispatch(setConfig({ name, value: nextValue }));
    };

    return (
        <Box mt={4}>
            <Group>
                <PrivateApiRequirements />
                <PrivateApiStatus onConfirmedStatus={onConfirmedStatus} />
            </Group>
            <Box
                ref={preferenceGroupRef}
                mt={20}
                role='group'
                tabIndex={-1}
                aria-label='Legacy Private API preferences'
                aria-busy={savePending}
            >
                <Stack>
                    <Checkbox
                        id='enable_private_api'
                        checked={effectivePrivateApi}
                        onChange={event => savePreference('enablePrivateApi', event)}
                        disabled={privateApiMutationStatus === 'pending' || (!effectivePrivateApi && (
                            savePending || !availability.confirmed || !availability.messages
                        ))}
                        label='Legacy all-purpose Messages API'
                        aria-describedby={messagesHelpId}
                    />
                    <Text id={messagesHelpId} fz="xs" c="dimmed">
                        {helpTextMessages ?? DEFAULT_MESSAGES_HELP}
                    </Text>
                    <Checkbox
                        id='enable_ft_private_api'
                        checked={effectiveFtPrivateApi}
                        onChange={event => savePreference('enableFtPrivateApi', event)}
                        disabled={ftPrivateApiMutationStatus === 'pending' || (!effectiveFtPrivateApi && (
                            savePending || !availability.confirmed || !availability.facetime
                        ))}
                        label='Legacy all-purpose FaceTime API'
                        aria-describedby={faceTimeHelpId}
                    />
                    <Text id={faceTimeHelpId} fz="xs" c="dimmed">
                        {helpTextFaceTime ?? DEFAULT_FACETIME_HELP}
                    </Text>
                    {savePending && (
                        <Text role='status' fz='xs'>
                            Saving legacy Private API preference…
                        </Text>
                    )}
                    {saveConfirmed && (
                        <Text role='status' fz='xs'>
                            Legacy Private API preference saved. Separately approved Messages features are unchanged.
                        </Text>
                    )}
                    {saveFailed && (
                        <Text role='alert' fz='xs' c='red'>
                            {failedPreference} unconfirmed. This page restored the previous confirmed value for each
                            failed preference, but the server may already have saved or applied the change. Reload
                            the dashboard and refresh legacy Private API status before trying again.
                        </Text>
                    )}
                </Stack>
            </Box>
        </Box>
    );
};
