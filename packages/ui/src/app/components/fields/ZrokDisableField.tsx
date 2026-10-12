import React, { useId, useRef, useState } from 'react';
import { Box, Text, ActionIcon, Tooltip } from '@mantine/core';
import type { ActivateLanResult } from '@bluebubbles/admin-contract';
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

interface LanFocusHandoffOwner {
    token: symbol;
    focusOrigin: Element | null;
    target: HTMLSelectElement | null;
}

let lanFocusHandoffOwner: LanFocusHandoffOwner | null = null;

const ownsLanFocusHandoff = (owner: LanFocusHandoffOwner): boolean => lanFocusHandoffOwner?.token === owner.token;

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
        const activeElement = document.activeElement;
        const confirmationRoot = alertRef.current?.closest('[role="dialog"]');
        const candidate = document.getElementById(PROXY_SERVICE_SELECT_ID);
        const focusOwner: LanFocusHandoffOwner = {
            token: Symbol('zrok disable LAN focus handoff'),
            focusOrigin:
                activeElement !== null &&
                (activeElement === alertRef.current || confirmationRoot?.contains(activeElement) === true)
                    ? activeElement
                    : null,
            target:
                candidate instanceof HTMLSelectElement && candidate.isConnected && candidate.value === 'zrok'
                    ? candidate
                    : null
        };
        lanFocusHandoffOwner = focusOwner;

        let result: ActivateLanResult;
        try {
            result = await dispatch(selectLanProxy());
        } catch (error) {
            if (ownsLanFocusHandoff(focusOwner)) lanFocusHandoffOwner = null;
            throw error;
        }
        // This field unmounts as soon as the confirmed LAN mode reaches Redux, so the
        // dialog cannot return focus to its now-removed Disable Zrok opener. Wait for
        // that render to commit, then hand focus to the persistent mode selector.
        if (ownsLanFocusHandoff(focusOwner)) {
            try {
                window.requestAnimationFrame(() => {
                    if (!ownsLanFocusHandoff(focusOwner)) return;
                    try {
                        const currentActiveElement = document.activeElement;
                        if (
                            currentActiveElement !== null &&
                            currentActiveElement !== document.body &&
                            currentActiveElement !== focusOwner.focusOrigin
                        ) {
                            return;
                        }
                        const connectionMode = focusOwner.target;
                        if (
                            !connectionMode ||
                            !connectionMode.isConnected ||
                            connectionMode.id !== PROXY_SERVICE_SELECT_ID ||
                            connectionMode.value !== 'lan-url'
                        ) {
                            return;
                        }
                        connectionMode.focus({ preventScroll: true });
                    } catch {
                        // Focus restoration is best-effort and must not surface a detached DOM error.
                    } finally {
                        if (ownsLanFocusHandoff(focusOwner)) lanFocusHandoffOwner = null;
                    }
                });
            } catch {
                if (ownsLanFocusHandoff(focusOwner)) {
                    lanFocusHandoffOwner = null;
                }
            }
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
