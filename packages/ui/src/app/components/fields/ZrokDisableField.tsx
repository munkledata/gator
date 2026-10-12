import React, { useId, useRef, useState } from 'react';
import { Box, Text, ActionIcon, Tooltip } from '@mantine/core';
import { selectLanProxy } from '../../actions/ProxyActions';
import { showSuccessToast } from '../../utils/ToastUtils';
import { ConfirmationDialog } from '../modals/ConfirmationDialog';
import { useAppDispatch } from 'app/hooks';
import { MdDesktopAccessDisabled } from 'app/components/UiIcon';
import { useCapability } from '../../capabilities';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { PROXY_SERVICE_SELECT_ID } from './FieldIds';

export interface ZrokDisableFieldProps {
    helpText?: string;
}

const CONFIRMATION_MESSAGE =
    'Are you sure you want to stop the Zrok share and switch the connection mode to LAN URL? ' +
    'This does not remove the local Zrok profile or any old remote reservation. Clean those up separately.';
const DISABLE_ERROR =
    'The switch to LAN URL mode could not be confirmed. Zrok may already be stopped. ' +
    'Review the settings before trying again.';

export const ZrokDisableField = ({ helpText }: ZrokDisableFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const {
        status: lanCapabilityStatus,
        capability: lanCapability,
        available: lanCapabilityAvailable
    } = useCapability('remote_access.lan');
    const canActivateLan = lanCapabilityAvailable && isAdminRouteBridgeAvailable();
    const alertRef = useRef<HTMLElement | null>(null);
    const groupLabelId = useId();
    const helpId = useId();
    const [requiresConfirmation, confirm] = useState((): string | null => {
        return null;
    });

    const disable = async (): Promise<void> => {
        if (!canActivateLan) return;
        // Note these before the switch, while this dialog and the Zrok mode are still on screen:
        // where focus is (only if it is inside this dialog), and the Connection Mode select
        // (only if it still shows Zrok).
        const activeElement = document.activeElement;
        const dialog = alertRef.current?.closest('[role="dialog"]');
        const focusOrigin = dialog?.contains(activeElement) ? activeElement : null;
        const select = document.getElementById(PROXY_SERVICE_SELECT_ID);
        const connectionMode = select instanceof HTMLSelectElement && select.value === 'zrok' ? select : null;

        const result = await dispatch(selectLanProxy());

        // This field unmounts as soon as the confirmed LAN mode reaches Redux, so the
        // dialog cannot return focus to its now-removed Disable Zrok opener. Wait for
        // that render to commit, then hand focus to the persistent mode selector,
        // unless focus has already moved on to something else.
        if (connectionMode) {
            window.requestAnimationFrame(() => {
                const focused = document.activeElement;
                const focusIsFree = focused === null || focused === document.body || focused === focusOrigin;
                if (focusIsFree && connectionMode.isConnected && connectionMode.value === 'lan-url') {
                    connectionMode.focus({ preventScroll: true });
                }
            });
        }
        showSuccessToast({
            id: 'settings',
            duration: 4000,
            description: result.restartRequired
                ? 'Stopped Zrok and saved LAN URL mode. Restart Gator before other devices connect.'
                : 'Stopped Zrok and saved LAN URL mode.'
        });
    };

    return (
        <Box role="group" aria-labelledby={groupLabelId}>
            <Text id={groupLabelId} fw={500} fz="sm" mb={4}>
                Zrok Management
            </Text>
            {/* Tooltip, not Popover: an uncontrolled Popover.Target REPLACES the child's
                onClick with its own toggle, which made this button unreachable. */}
            <Tooltip
                label={canActivateLan ? 'Stop the Zrok share' : 'LAN activation is unavailable'}
                position="right"
                withArrow
            >
                <ActionIcon
                    type="button"
                    variant="subtle"
                    style={{ verticalAlign: 'top' }}
                    aria-label="Disable Zrok"
                    aria-describedby={helpId}
                    disabled={!canActivateLan}
                    onClick={() => confirm('disable')}
                >
                    <MdDesktopAccessDisabled aria-hidden={true} focusable="false" />
                </ActionIcon>
            </Tooltip>
            <Text id={helpId} fz="xs" c="dimmed">
                {!canActivateLan
                    ? lanCapabilityStatus === 'loading'
                        ? 'Checking whether LAN activation is available…'
                        : lanCapabilityStatus === 'error'
                          ? 'LAN activation is unavailable because the capability matrix could not be loaded.'
                          : lanCapability?.availability === 'unavailable'
                            ? `LAN activation is unavailable on this installation (${lanCapability.unavailableReason}).`
                            : 'Open this dashboard in the Gator desktop app to switch the Zrok share to LAN.'
                    : (helpText ?? (
                          <Text span>
                              Stop Gator&apos;s current share. Clean up the local profile and any old remote
                              reservation separately.
                          </Text>
                      ))}
            </Text>

            <ConfirmationDialog
                modalRef={alertRef}
                onClose={() => confirm(null)}
                body={CONFIRMATION_MESSAGE}
                acceptError={DISABLE_ERROR}
                onAccept={disable}
                isOpen={requiresConfirmation !== null}
            />
        </Box>
    );
};
