import React, { useEffect, useRef, useState } from 'react';
import { Box, Input, ActionIcon, Flex } from '@mantine/core';
import { CONFIG_PORT_MAX, SOCKET_PORT_MIN } from '@bluebubbles/admin-contract';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { showSuccessToast } from '../../utils/ToastUtils';
import { setConfig } from '../../slices/ConfigSlice';
import { AiOutlineSave } from 'app/components/UiIcon';

const PORT_RANGE_ERROR =
    `Port must be between ${SOCKET_PORT_MIN.toLocaleString('en-US')} and ${CONFIG_PORT_MAX.toLocaleString('en-US')}`;

export interface LocalPortFieldProps {
    helpText?: string;
}

export const LocalPortField = ({ helpText }: LocalPortFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const portInputRef = useRef<HTMLInputElement>(null);
    const activeSavePortRef = useRef<number | null>(null);

    const port: number = useAppSelector(state => state.config.socketPort) ?? 1234;
    const portMutation = useAppSelector(state => state.configMutations.socketPort);
    const [newPort, setNewPort] = useState(port);
    const [portError, setPortError] = useState('');
    const [saveAttemptActive, setSaveAttemptActive] = useState(false);
    // Also after a remount while this page's earlier save is still pending.
    const saving = saveAttemptActive || portMutation?.status === 'pending';
    const hasPortError: boolean = (portError ?? '').length > 0;

    useEffect(() => {
        setNewPort(port);
    }, [port]);

    useEffect(() => {
        if (activeSavePortRef.current === null || !saveAttemptActive) return;
        if (portMutation?.status !== 'confirmed' && portMutation?.status !== 'failed') return;

        const submittedPort = activeSavePortRef.current;
        activeSavePortRef.current = null;
        setSaveAttemptActive(false);
        if (portMutation.status === 'confirmed') {
            if (port === submittedPort) {
                showSuccessToast({
                    id: 'settings',
                    duration: 4000,
                    description: 'Saved the new port. Restart Gator to use it.'
                });
            }
            return;
        }

        setPortError(portMutation.error ?? 'The setting could not be confirmed. The previous confirmed value is shown.');
    }, [port, portMutation?.error, portMutation?.status, saveAttemptActive]);

    const showPortError = (message: string): void => {
        setPortError(message);
        portInputRef.current?.focus();
    };

    /**
     * A handler & validator for saving a new port.
     *
     * @param theNewPort - The new port to save
     */
    const savePort = (theNewPort: number): void => {
        if (activeSavePortRef.current !== null || saving) return;

        // Validate the port
        if (Number.isNaN(theNewPort) || theNewPort < SOCKET_PORT_MIN || theNewPort > CONFIG_PORT_MAX) {
            showPortError(PORT_RANGE_ERROR);
            return;
        } else if (theNewPort === port) {
            showPortError('You have not changed the port since your last save!');
            return;
        }

        activeSavePortRef.current = theNewPort;
        portInputRef.current?.focus({ preventScroll: true });
        setSaveAttemptActive(true);
        setPortError('');
        dispatch(setConfig({ name: 'socketPort', value: theNewPort }));
    };

    return (
        <Box
            component="form"
            aria-label="Local Port setting"
            aria-busy={saving}
            noValidate
            onSubmit={event => {
                event.preventDefault();
                savePort(newPort);
            }}
        >
            <Input.Wrapper
                id="socket_port"
                label="Local Port"
                description={
                    hasPortError ? undefined : (helpText ?? 'Enter the local port for the socket server to run on')
                }
                error={hasPortError ? portError : undefined}
                errorProps={{ role: 'alert' }}
                inputWrapperOrder={['label', 'input', 'description', 'error']}
            >
                <Flex direction="row" justify="flex-start" align="center">
                    <Input
                        ref={portInputRef}
                        type="number"
                        maw="5em"
                        error={hasPortError}
                        readOnly={saving}
                        value={Number.isNaN(newPort) ? '' : newPort}
                        onChange={event => {
                            if (hasPortError) setPortError('');
                            setNewPort(Number.parseInt(event.currentTarget.value));
                        }}
                    />
                    <ActionIcon
                        type="submit"
                        ml={12}
                        variant="subtle"
                        style={{ verticalAlign: 'top' }}
                        aria-label="Save port"
                        disabled={saving}
                    >
                        <AiOutlineSave aria-hidden={true} focusable="false" />
                    </ActionIcon>
                </Flex>
            </Input.Wrapper>
        </Box>
    );
};
