import React, { useRef } from 'react';
import {
    NativeSelect,
    Flex,
    Box,
    Text,
    ActionIcon,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useAppDispatch, useAppSelector } from '../../hooks';
import {
    selectDynamicDnsProxy,
    selectLanProxy,
    selectZrokProxy
} from '../../actions/ProxyActions';
import { DynamicDnsDialog } from '../modals/DynamicDnsDialog';
import { AiOutlineEdit, BiCopy } from 'app/components/UiIcon';
import { copyToClipboard } from '../../utils/GenericUtils';
import { ZrokSetupDialog } from '../modals/ZrokSetupDialog';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { useCapability } from '../../capabilities';
import { isAdminRouteBridgeAvailable } from 'lib/apiClient';
import { PROXY_SERVICE_SELECT_ID } from './FieldIds';


export interface ProxySetupFieldProps {
    helpText?: string;
    showAddress?: boolean;
}

const DEFAULT_PROXY_HELP = (
    'Choose how devices reach this server. LAN URL is limited to your local network. ' +
    'Zrok and Dynamic DNS / Custom URL can make the server reachable from the internet. ' +
    'Use a strong server password for any internet-accessible connection.'
);
const LAN_SAVE_ERROR = (
    'Could not finish selecting LAN URL. Zrok may already be stopped; review the settings and try again.'
);
const LAN_RESTART_GUIDANCE = 'Restart Gator before other devices connect using this LAN URL.';

export const ProxySetupField = ({ helpText, showAddress = true }: ProxySetupFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const {
        status: lanCapabilityStatus,
        capability: lanCapability,
        available: lanCapabilityAvailable
    } = useCapability('remote_access.lan');
    const {
        status: zrokCapabilityStatus,
        capability: zrokCapability,
        available: zrokCapabilityAvailable
    } = useCapability('remote_access.zrok');
    const adminRouteBridgeAvailable = isAdminRouteBridgeAvailable();
    const canSelectLan = lanCapabilityAvailable && adminRouteBridgeAvailable;
    const canSelectZrok = zrokCapabilityAvailable && adminRouteBridgeAvailable;
    const [lanSavePending, setLanSavePending] = React.useState(false);
    const [lanSaveError, setLanSaveError] = React.useState<string | null>(null);
    const [lanRestartRequired, setLanRestartRequired] = React.useState(false);
    const dnsRef = useRef<HTMLElement | null>(null);
    const zrokRef = useRef<HTMLElement | null>(null);
    const proxySelectRef = useRef<HTMLSelectElement | null>(null);
    const lanSaveAttemptRef = useRef(false);
    const restoreLanSelectionFocusRef = useRef(false);
    const mountedRef = useRef(true);
    const proxyService: string = (useAppSelector(state => state.config.proxy_service) ?? '').toLowerCase().replace(' ', '-');
    const address: string = useAppSelector(state => state.config.server_address) ?? '';
    const port: number = useAppSelector(state => state.config.socket_port) ?? 1234;
    const [dnsModalOpen, setDnsModalOpen] = useDisclosure();
    const [zrokModalOpen, setZrokModalOpen] = useDisclosure();
    const dnsFocus = useFocusReturn(proxySelectRef);
    const zrokFocus = useFocusReturn(proxySelectRef);

    React.useEffect(() => {
        mountedRef.current = true;
        return () => {
            mountedRef.current = false;
        };
    }, []);

    React.useEffect(() => {
        if (lanSavePending || !restoreLanSelectionFocusRef.current) return;
        restoreLanSelectionFocusRef.current = false;
        queueMicrotask(() => {
            if (!mountedRef.current) return;
            const activeElement = document.activeElement;
            if (
                !activeElement ||
                activeElement === document.body ||
                activeElement === proxySelectRef.current
            ) {
                proxySelectRef.current?.focus({ preventScroll: true });
            }
        });
    }, [lanSavePending]);

    const openDnsDialog = (): void => {
        dnsFocus.captureFocus();
        setDnsModalOpen.open();
    };

    const closeDnsDialog = (): void => {
        setDnsModalOpen.close();
    };

    const openZrokDialog = (): void => {
        if (!canSelectZrok) return;
        zrokFocus.captureFocus();
        setZrokModalOpen.open();
    };

    const closeZrokDialog = (): void => {
        setZrokModalOpen.close();
    };

    const selectLanUrl = async (): Promise<void> => {
        if (!canSelectLan || lanSaveAttemptRef.current) return;
        lanSaveAttemptRef.current = true;
        restoreLanSelectionFocusRef.current = document.activeElement === proxySelectRef.current;
        setLanSaveError(null);
        setLanRestartRequired(false);
        setLanSavePending(true);
        try {
            const lanResult = await dispatch(selectLanProxy());
            if (!mountedRef.current) return;
            setLanRestartRequired(lanResult.restartRequired);
        } catch {
            if (mountedRef.current) setLanSaveError(LAN_SAVE_ERROR);
        } finally {
            lanSaveAttemptRef.current = false;
            if (mountedRef.current) setLanSavePending(false);
        }
    };

    return (
        <Box>
            <NativeSelect
                ref={proxySelectRef}
                id={PROXY_SERVICE_SELECT_ID}
                label='Connection Mode'
                description={(
                    <>
                        {helpText ?? DEFAULT_PROXY_HELP}
                        {lanSaveError ? (
                            <Text component='span' display='block' c='red' role='alert'>
                                {LAN_SAVE_ERROR}
                            </Text>
                        ) : null}
                        {lanRestartRequired ? (
                            <Text component='span' display='block' c='yellow' role='status'>
                                {LAN_RESTART_GUIDANCE}
                            </Text>
                        ) : null}
                        {!canSelectLan ? (
                            <Text
                                component='span'
                                display='block'
                                c={lanCapabilityStatus === 'error' ? 'red' : 'dimmed'}
                                role={lanCapabilityStatus === 'error' ? 'alert' : 'status'}
                            >
                                {lanCapabilityStatus === 'loading'
                                    ? 'Checking whether LAN activation is available…'
                                    : lanCapabilityStatus === 'error'
                                        ? 'LAN activation is unavailable because the capability matrix could not be loaded.'
                                        : lanCapability?.availability === 'unavailable'
                                            ? `LAN activation is unavailable on this installation (${lanCapability.unavailableReason}).`
                                            : 'Open this dashboard in the Gator desktop app to activate a LAN URL.'}
                            </Text>
                        ) : null}
                        {!canSelectZrok ? (
                            <Text
                                component='span'
                                display='block'
                                c={zrokCapabilityStatus === 'error' ? 'red' : 'dimmed'}
                                role={zrokCapabilityStatus === 'error' ? 'alert' : 'status'}
                            >
                                {zrokCapabilityStatus === 'loading'
                                    ? 'Checking whether Zrok activation is available…'
                                    : zrokCapabilityStatus === 'error'
                                        ? 'Zrok activation is unavailable because the capability matrix could not be loaded.'
                                        : zrokCapability?.availability === 'unavailable'
                                            ? `Zrok activation is unavailable on this installation (${zrokCapability.unavailableReason}).`
                                            : 'Open this dashboard in the Gator desktop app to activate Zrok.'}
                            </Text>
                        ) : null}
                    </>
                )}
                inputWrapperOrder={['label', 'input', 'description']}
                labelProps={{ fw: 500, fz: 'sm', mb: 4 }}
                descriptionProps={{ fz: 'xs', c: 'dimmed' }}
                styles={{ wrapper: { maxWidth: '16em', marginRight: 12 } }}
                inputContainer={(input) => (
                    <Flex direction='row' justify='flex-start' align='center'>
                        {input}
                        {(proxyService === 'dynamic-dns')
                            ? (
                                <ActionIcon
                                    type='button'
                                    variant="subtle"
                                    mr={12}
                                    aria-label='Set address'
                                    onClick={openDnsDialog}
                                >
                                    <AiOutlineEdit aria-hidden={true} focusable='false' />
                                </ActionIcon>
                            ) : null}
                        {(showAddress) ? (
                            <>
                                <Text
                                    fz="md"
                                    c="dark.1"
                                    style={{ minWidth: 0, overflowWrap: 'anywhere' }}
                                >
                                    Address: {address}
                                </Text>
                                <ActionIcon
                                    type='button'
                                    variant="subtle"
                                    ml={12}
                                    aria-label='Copy address'
                                    onClick={() => copyToClipboard(address)}
                                >
                                    <BiCopy aria-hidden={true} focusable='false' />
                                </ActionIcon>
                            </>
                        ) : null}
                    </Flex>
                )}
                disabled={lanSavePending}
                aria-busy={lanSavePending}
                value={proxyService}
                onChange={(e: React.ChangeEvent<HTMLSelectElement>) => {
                    const selectedMode = e.target.value;
                    if (selectedMode === 'lan-url') {
                        // LAN-only (no tunnel). The first-class operation returns its exact saved
                        // values, and the thunk waits for boot-scoped authority before showing them.
                        void selectLanUrl();
                        return;
                    }
                    if (selectedMode === 'dynamic-dns') {
                        setLanSaveError(null);
                        setLanRestartRequired(false);
                        openDnsDialog();
                        return;
                    }
                    if (selectedMode === 'zrok') {
                        if (!canSelectZrok) return;
                        setLanSaveError(null);
                        setLanRestartRequired(false);
                        openZrokDialog();
                    }
                }}
            >
                <option value='' disabled>Select a connection mode</option>
                <option value='zrok' disabled={!canSelectZrok}>Zrok (manual enrollment required)</option>
                <option value='dynamic-dns'>Dynamic DNS / Custom URL</option>
                <option value='lan-url' disabled={!canSelectLan}>LAN URL</option>
            </NativeSelect>

            <DynamicDnsDialog
                modalRef={dnsRef}
                onConfirm={async (address) => {
                    await dispatch(selectDynamicDnsProxy(address));
                }}
                isOpen={dnsModalOpen}
                port={port as number}
                onClose={closeDnsDialog}
                onExitTransitionEnd={dnsFocus.restoreFocus}
            />

            <ZrokSetupDialog
                modalRef={zrokRef}
                onConfirm={async () => {
                    if (!canSelectZrok) return;
                    await dispatch(selectZrokProxy());
                }}
                isOpen={zrokModalOpen}
                onClose={closeZrokDialog}
                onExitTransitionEnd={zrokFocus.restoreFocus}
            />
        </Box>
    );
};
