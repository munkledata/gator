import React, { useRef, useState } from 'react';
import {
    Box,
    Divider,
    Stack,
    Button,
    Text
} from '@mantine/core';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import {
    eraseAllLocalData,
    resetApp,
    toggleTutorialCompleted
} from '../../../actions/GeneralActions';
import { ConfirmationDialog } from '../../../components/modals/ConfirmationDialog';
import { useAppDispatch } from '../../../hooks';
import { clear as clearLogs } from '../../../slices/LogsSlice';
import { SectionTitle } from '../../../components/PageHeading';
import { showSuccessToast } from '../../../utils/ToastUtils';

type ConfirmationAction = 'resetTutorial' | 'resetApp' | 'eraseAllLocalData';

const RESET_TUTORIAL_ERROR = 'Could not reset the tutorial. Try again.';
const RESET_APP_ERROR = (
    'Configuration reset was not completed. ' +
    'If Gator reported an error, restart it before trying again.'
);
const ERASE_LOCAL_DATA_ERROR = (
    'The local-data erase was not completed. ' +
    'If Gator quit, reopen it so the committed erase can retry; persistent failures require operator review.'
);

const confirmationMessages: Record<ConfirmationAction, string> = {
    resetTutorial: (
        'Are you sure you want to reset the tutorial?<br /><br />' +
        'You will be locked out of your settings until you re-complete ' +
        'the tutorial steps.'
    ),
    resetApp: (
        'Are you sure you want to reset the saved Gator configuration?<br /><br />' +
        'This returns Gator to first-run setup and restarts the app. ' +
        'The following system confirmation lists exactly what is deleted and what remains.'
    ),
    eraseAllLocalData: (
        'Are you sure you want to erase all local data owned by Gator?<br /><br />' +
        'Gator will stop its server and quit. A system confirmation will list exactly what is ' +
        'deleted and what remains. This is separate from resetting configuration and cannot be undone.'
    )
};

export const ResetSettings = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const desktopBridgeAvailable = isAdminRouteBridgeAvailable();
    const alertRef = useRef<HTMLElement | null>(null);
    const [requiresConfirmation, confirm] = useState<ConfirmationAction | null>(null);

    const resetTutorial = async (): Promise<void> => {
        await dispatch(toggleTutorialCompleted(false));
        dispatch(clearLogs());
        showSuccessToast({
            id: 'logs',
            description: 'Successfully cleared logs!'
        });
    };

    const acceptConfirmation = (): void | Promise<void> => {
        if (requiresConfirmation === 'resetTutorial') return resetTutorial();
        if (requiresConfirmation === 'resetApp') return resetApp();
        if (requiresConfirmation === 'eraseAllLocalData') return eraseAllLocalData();
    };

    return (
        <Stack p={20}>
            <SectionTitle>Danger Zone</SectionTitle>
            <Divider orientation='horizontal' />
            <Box style={{ flex: 1 }} />
            <Button
                type='button'
                onClick={() => confirm('resetTutorial')}
            >
                Reset Tutorial
            </Button>
            <Button
                type='button'
                color={'red'}
                disabled={!desktopBridgeAvailable}
                onClick={() => confirm('resetApp')}
            >
                Reset App
            </Button>
            <Button
                type='button'
                color={'red'}
                variant='filled'
                disabled={!desktopBridgeAvailable}
                onClick={() => confirm('eraseAllLocalData')}
            >
                Erase All Local Gator Data
            </Button>
            {!desktopBridgeAvailable ? (
                <Text fz='xs' c='dimmed' role='status'>
                    Open this dashboard in the Gator desktop app to reset or erase local data.
                </Text>
            ) : null}

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={() => confirm(null)}
                body={requiresConfirmation ? confirmationMessages[requiresConfirmation] : undefined}
                acceptError={requiresConfirmation === 'resetTutorial'
                    ? RESET_TUTORIAL_ERROR
                    : requiresConfirmation === 'resetApp'
                        ? RESET_APP_ERROR
                        : requiresConfirmation === 'eraseAllLocalData'
                            ? ERASE_LOCAL_DATA_ERROR
                            : undefined}
                onAccept={acceptConfirmation}
                isOpen={requiresConfirmation !== null}
            />
        </Stack>
    );
};
