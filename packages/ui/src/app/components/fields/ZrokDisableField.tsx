import React, { useRef, useState } from 'react';
import {
    Box,
    Text,
    ActionIcon,
    Tooltip
} from '@mantine/core';
import { ConfirmationItems, showSuccessToast } from '../../utils/ToastUtils';
import { disableZrok, saveLanUrl } from 'app/utils/IpcUtils';
import { setConfig } from 'app/slices/ConfigSlice';
import { ConfirmationDialog } from '../modals/ConfirmationDialog';
import { store } from 'app/store';
import { MdDesktopAccessDisabled } from 'react-icons/md';


export interface ZrokDisableFieldProps {
    helpText?: string;
}

const confirmationActions: ConfirmationItems = {
    disable: {
        message: (
            'Are you sure you want to disable Zrok? This will unregister your Zrok environment and set your proxy service to LAN URL.'
        ),
        func: async () => {
            await disableZrok();
            await saveLanUrl();
            store.dispatch(setConfig({ name: 'proxy_service', value: 'lan-url' }));
            showSuccessToast({
                id: 'settings',
                duration: 4000,
                description: 'Successfully disabled Zrok! Switching to LAN URL Mode...'
            });
        }
    }
};

export const ZrokDisableField = ({ helpText }: ZrokDisableFieldProps): JSX.Element => {
    const alertRef = useRef(null);
    const [requiresConfirmation, confirm] = useState((): string | null => {
        return null;
    });

    return (
        <Box>
            <Text component="label" fw={500} fz="sm" mb={4} htmlFor='zrok_disable'>Zrok Management</Text>
            {/* Tooltip, not Popover: an uncontrolled Popover.Target REPLACES the child's
                onClick with its own toggle, which made this button unreachable. */}
            <Tooltip label='Disable Your Zrok Environment' position='right' withArrow>
                <ActionIcon
                    variant="subtle"
                    style={{ verticalAlign: 'top' }}
                    aria-label='Disable Zrok'
                    onClick={() => confirm('disable')}
                >
                    <MdDesktopAccessDisabled />
                </ActionIcon>
            </Tooltip>
            <Text fz="xs" c="dimmed">
                {helpText ?? (
                    <Text>
                        If you are having issues with your Zrok environment, you can disable it using this button.
                    </Text>
                )}
            </Text>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={() => confirm(null)}
                body={confirmationActions[requiresConfirmation as string]?.message}
                onAccept={() => {
                    confirmationActions[requiresConfirmation as string].func();
                }}
                isOpen={requiresConfirmation !== null}
            />
        </Box>
    );
};