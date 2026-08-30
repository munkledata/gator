import React from 'react';
import { ActionIcon, Loader } from '@mantine/core';
import { useAppDispatch, useAppSelector } from '../hooks';
import { checkPermissions, openAccessibilityPrefs, openFullDiskPrefs } from '../utils/IpcUtils';
import { replacePermissions, type RequirementStatus } from '../slices/RuntimeStatusSlice';
import { BsGear } from 'app/components/UiIcon';
import { RequirementsCard } from './RequirementsCard';

export interface PermissionRequirementsProps {
    headingLevel?: 2 | 3;
}

export const PermissionRequirements = ({ headingLevel = 2 }: PermissionRequirementsProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const permissions: RequirementStatus[] = useAppSelector(state => state.runtimeStatus.permissions);
    const [showProgress, setShowProgress] = React.useState(false);
    const [openingPermission, setOpeningPermission] = React.useState<string | null>(null);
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

    const openPermissionSettings = async (name: string): Promise<void> => {
        const openPreferences = name === 'Accessibility'
            ? openAccessibilityPrefs
            : name === 'Full Disk Access'
                ? openFullDiskPrefs
                : null;
        if (!openPreferences || settingsOperationInFlight.current) return;

        settingsOperationInFlight.current = true;
        setOpeningPermission(name);
        setActionError(null);
        try {
            await openPreferences();
        } catch {
            setActionError(`Unable to open ${name} settings.`);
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
            renderAction={permission => (
                permission.name === 'Accessibility' || permission.name === 'Full Disk Access' ? (
                    <ActionIcon
                        type='button'
                        variant='subtle'
                        aria-label={`Open ${permission.name} settings`}
                        aria-busy={openingPermission === permission.name}
                        aria-disabled={openingPermission !== null}
                        disabled={openingPermission !== null && openingPermission !== permission.name}
                        onClick={() => void openPermissionSettings(permission.name)}
                    >
                        {openingPermission === permission.name ? (
                            <Loader size='xs' aria-hidden={true} />
                        ) : (
                            <BsGear aria-hidden={true} />
                        )}
                    </ActionIcon>
                ) : null
            )}
        />
    );
};
