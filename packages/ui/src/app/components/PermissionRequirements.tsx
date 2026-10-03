import React from 'react';
import { Button, Group, Loader, Stack, Text } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../hooks';
import {
    checkPermissions,
    openAccessibilityPrefs,
    openAutomationPrefs,
    openContactsPrefs,
    openFullDiskPrefs,
    openNotificationPrefs
} from '../utils/IpcUtils';
import { replacePermissions, type RequirementStatus } from '../slices/RuntimeStatusSlice';
import { BsGear } from 'app/components/UiIcon';
import { RequirementsCard } from './RequirementsCard';

export interface PermissionRequirementsProps {
    headingLevel?: 2 | 3;
}

const permissionSettings = [
    { name: 'Full Disk Access', open: openFullDiskPrefs },
    { name: 'Accessibility', open: openAccessibilityPrefs },
    { name: 'Contacts', open: openContactsPrefs },
    { name: 'Automation', open: openAutomationPrefs },
    { name: 'Notifications', open: openNotificationPrefs }
] as const;

export const PermissionRequirements = ({ headingLevel = 2 }: PermissionRequirementsProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const permissions: RequirementStatus[] = useAppSelector(state => state.runtimeStatus.permissions);
    const [showProgress, setShowProgress] = React.useState(false);
    const [openingPermission, setOpeningPermission] = React.useState<
        (typeof permissionSettings)[number]['name'] | null
    >(null);
    const [actionError, setActionError] = React.useState<string | null>(null);
    const settingsOperationInFlight = React.useRef(false);
    const cardBusy = showProgress || openingPermission !== null;

    const refreshRequirements = async (): Promise<void> => {
        setShowProgress(true);
        setActionError(null);
        try {
            const refreshedPermissions = await checkPermissions();
            if (Array.isArray(refreshedPermissions)) {
                dispatch(replacePermissions(refreshedPermissions));
            }
        } catch {
            setActionError('Unable to check macOS permissions.');
        } finally {
            setShowProgress(false);
        }
    };

    const openPermissionSettings = async (setting: (typeof permissionSettings)[number]): Promise<void> => {
        if (settingsOperationInFlight.current) return;

        settingsOperationInFlight.current = true;
        setOpeningPermission(setting.name);
        setActionError(null);
        try {
            await setting.open();
        } catch {
            setActionError(`Unable to open ${setting.name} settings.`);
        } finally {
            settingsOperationInFlight.current = false;
            setOpeningPermission(null);
        }
    };

    return (
        <RequirementsCard
            title='macOS Permissions'
            headingLevel={headingLevel}
            maxWidth='350px'
            items={permissions}
            busy={cardBusy}
            refreshing={showProgress}
            error={actionError}
            refreshLabel='Refresh macOS permissions'
            onRefresh={() => void refreshRequirements()}
            solutionFallback='Review this permission in System Settings.'
            notice={(
                <Stack gap='xs' mt={8}>
                    <Text fz='sm'>These shortcuts open System Settings; they do not grant access.</Text>
                    <Group gap='xs' role='group' aria-label='Permission settings shortcuts'>
                        {permissionSettings.map(setting => (
                            <Button
                                key={setting.name}
                                type='button'
                                variant='subtle'
                                size='compact-sm'
                                aria-label={`Open ${setting.name} settings`}
                                aria-busy={openingPermission === setting.name}
                                aria-disabled={openingPermission !== null}
                                disabled={openingPermission !== null && openingPermission !== setting.name}
                                onClick={() => void openPermissionSettings(setting)}
                                leftSection={openingPermission === setting.name
                                    ? <Loader size='xs' aria-hidden={true} />
                                    : <BsGear aria-hidden={true} />}
                            >
                                {setting.name} settings
                            </Button>
                        ))}
                    </Group>
                </Stack>
            )}
        />
    );
};
