import React, { useEffect, useId, useRef } from 'react';
import { Box, Checkbox, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';

export interface AppleScreeningFieldProps {
    helpText?: string;
}

/**
 * Owner switch for Apple's Messages screening marks (`expose_apple_screening`, default off). While it
 * is on, chats carry `isFiltered` and messages `isSpam`, and server info advertises
 * `supports_apple_screening`, so paired apps can sort out filtered chats and spam. The server reads it
 * on every request, so saving it needs no restart.
 */
export const AppleScreeningField = ({ helpText }: AppleScreeningFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = useAppSelector(state => state.config.expose_apple_screening) ?? false;
    const mutationStatus = useAppSelector(state => state.configMutations.expose_apple_screening?.status);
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
        dispatch(setConfig({ name: 'expose_apple_screening', value: nextValue }));
    };

    return (
        <Box role="group" aria-label="Apple spam screening setting" aria-busy={mutationStatus === 'pending'}>
            <Checkbox
                id="expose_apple_screening"
                checked={enabled}
                onChange={onChange}
                label="Apple spam screening"
                aria-describedby={`${helpId} ${boundaryId}`}
            />
            <Text id={helpId} fz="xs" c="dimmed">
                {helpText ?? (
                    <Text span>
                        When enabled, paired apps also receive the marks Apple&apos;s Messages app keeps: which chats
                        it filtered and which messages it flagged as spam, so the apps can sort them out.
                    </Text>
                )}
            </Text>
            <Text id={boundaryId} fz="xs" c="dimmed">
                Gator only passes on Apple&apos;s own marks; it does not judge messages itself. The change applies
                right away; no restart is needed.
            </Text>
            {mutationStatus === 'pending' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Saving Apple spam screening setting…
                </Text>
            )}
            {mutationStatus === 'confirmed' && (
                <Text role="status" aria-live="polite" fz="xs">
                    Apple spam screening setting saved.
                </Text>
            )}
            {mutationStatus === 'failed' && (
                <Text role="alert" fz="xs" c="red">
                    The Apple spam screening setting could not be confirmed. This page restored the previous
                    confirmed value, but the server may already have saved the change. Reload the dashboard to see
                    the saved value.
                </Text>
            )}
        </Box>
    );
};
