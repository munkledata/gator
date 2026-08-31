import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
    Button,
    Box,
    Divider,
    Flex,
    Stack,
    Text,
    ActionIcon,
    Popover,
    TextInput,
    List,
    Skeleton,
    Tooltip
} from '@mantine/core';
import { encode } from 'uqr';
import {
    AiFillEye,
    AiFillEyeInvisible,
    AiOutlineInfoCircle,
    AiOutlineQrcode,
    BiCopy,
    IoIosWarning
} from 'app/components/UiIcon';

import { useAppSelector } from '../../hooks';
import { buildQrData, copyToClipboard } from '../../utils/GenericUtils';
import { StatsSnapshotCards } from 'app/components/stats';
import { TimeframeDropdownField } from 'app/components/fields/TimeframeDropdownField';
import type { StatsRangeV1 } from '@bluebubbles/protocol';
import type { EnvironmentInfo, RuntimeIdentityResult } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { PageTitle, SectionTitle } from '../../components/PageHeading';
import { CapabilityMatrixPanel } from '../../components/CapabilityMatrixPanel';
import { ServiceHealthPanel } from '../../components/ServiceHealthPanel';

const insecureConnectionWarning =
    'Your connection is not secure! Connecting to any server over HTTP could compromise your data! ' +
    'Your messages could be intercepted by a man-in-the-middle attack. Consider setting up an SSL ' +
    'certificate or changing your setup.';

const IDENTITY_REQUEST_TIMEOUT_MS = 4000;
const ENVIRONMENT_REQUEST_TIMEOUT_MS = 4000;

const withIdentityDeadline = (request: Promise<RuntimeIdentityResult>): Promise<RuntimeIdentityResult> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
            reject(new Error('Runtime identity request deadline exceeded'));
        }, IDENTITY_REQUEST_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]).finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
};

const withEnvironmentDeadline = (request: Promise<EnvironmentInfo>): Promise<EnvironmentInfo> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => {
            reject(new Error('Environment request deadline exceeded'));
        }, ENVIRONMENT_REQUEST_TIMEOUT_MS);
    });
    return Promise.race([request, timeout]).finally(() => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    });
};

type ConnectionQrCodeData = {
    moduleCount: number;
    darkPath: string;
};

// qrcode-generator selected a mask after scoring a test matrix whose format/version cells were
// blank. Reproduce that scoring boundary so the smaller encoder keeps the dashboard's established
// QR matrices instead of changing their pixels solely because two libraries rank masks differently.
const scoreLegacyQrMask = (sourceModules: ReadonlyArray<ReadonlyArray<boolean>>): number => {
    const modules = sourceModules.map(row => [...row]);
    const moduleCount = modules.length;

    for (let index = 0; index < 15; index += 1) {
        if (index < 6) modules[index][8] = false;
        else if (index < 8) modules[index + 1][8] = false;
        else modules[moduleCount - 15 + index][8] = false;

        if (index < 8) modules[8][moduleCount - index - 1] = false;
        else if (index < 9) modules[8][15 - index] = false;
        else modules[8][14 - index] = false;
    }
    modules[moduleCount - 8][8] = false;

    const version = (moduleCount - 17) / 4;
    if (version >= 7) {
        for (let index = 0; index < 18; index += 1) {
            modules[Math.floor(index / 3)][index % 3 + moduleCount - 11] = false;
            modules[index % 3 + moduleCount - 11][Math.floor(index / 3)] = false;
        }
    }

    let score = 0;
    for (let row = 0; row < moduleCount; row += 1) {
        for (let column = 0; column < moduleCount; column += 1) {
            let sameCount = 0;
            const dark = modules[row][column];
            for (let rowOffset = -1; rowOffset <= 1; rowOffset += 1) {
                if (row + rowOffset < 0 || row + rowOffset >= moduleCount) continue;
                for (let columnOffset = -1; columnOffset <= 1; columnOffset += 1) {
                    if (column + columnOffset < 0 || column + columnOffset >= moduleCount) continue;
                    if (rowOffset === 0 && columnOffset === 0) continue;
                    if (dark === modules[row + rowOffset][column + columnOffset]) sameCount += 1;
                }
            }
            if (sameCount > 5) score += 3 + sameCount - 5;
        }
    }

    for (let row = 0; row < moduleCount - 1; row += 1) {
        for (let column = 0; column < moduleCount - 1; column += 1) {
            const darkCount = Number(modules[row][column])
                + Number(modules[row + 1][column])
                + Number(modules[row][column + 1])
                + Number(modules[row + 1][column + 1]);
            if (darkCount === 0 || darkCount === 4) score += 3;
        }
    }

    for (let row = 0; row < moduleCount; row += 1) {
        for (let column = 0; column < moduleCount - 6; column += 1) {
            if (modules[row][column]
                && !modules[row][column + 1]
                && modules[row][column + 2]
                && modules[row][column + 3]
                && modules[row][column + 4]
                && !modules[row][column + 5]
                && modules[row][column + 6]) score += 40;
        }
    }
    for (let column = 0; column < moduleCount; column += 1) {
        for (let row = 0; row < moduleCount - 6; row += 1) {
            if (modules[row][column]
                && !modules[row + 1][column]
                && modules[row + 2][column]
                && modules[row + 3][column]
                && modules[row + 4][column]
                && !modules[row + 5][column]
                && modules[row + 6][column]) score += 40;
        }
    }

    let darkCount = 0;
    for (const row of modules) {
        for (const dark of row) darkCount += Number(dark);
    }
    const darkRatio = Math.abs(100 * darkCount / moduleCount / moduleCount - 50) / 5;
    return score + darkRatio * 10;
};

const createConnectionQrCode = (value: string): ConnectionQrCodeData => {
    const bytes = Array.from(new TextEncoder().encode(value));
    const encodeMask = (maskPattern: number) => encode(bytes, {
        border: 0,
        boostEcc: false,
        ecc: 'L',
        maskPattern
    });
    let qr = encodeMask(0);
    let bestScore = scoreLegacyQrMask(qr.data);
    for (let maskPattern = 1; maskPattern < 8; maskPattern += 1) {
        const candidate = encodeMask(maskPattern);
        const candidateScore = scoreLegacyQrMask(candidate.data);
        if (candidateScore < bestScore) {
            qr = candidate;
            bestScore = candidateScore;
        }
    }
    const moduleCount = qr.size;
    const darkPath: string[] = [];
    for (let row = 0; row < moduleCount; row += 1) {
        for (let column = 0; column < moduleCount; column += 1) {
            if (qr.data[row][column]) {
                darkPath.push(`M ${column} ${row} l 1 0 0 1 -1 0 Z`);
            }
        }
    }

    return { moduleCount, darkPath: darkPath.join(' ') };
};

const ConnectionQrCode = ({ moduleCount, darkPath }: ConnectionQrCodeData): React.JSX.Element => {
    return (
        <svg
            aria-label="Server connection QR code"
            height={256}
            role="img"
            shapeRendering="crispEdges"
            viewBox={`0 0 ${moduleCount} ${moduleCount}`}
            width={256}
            xmlns="http://www.w3.org/2000/svg"
        >
            <rect fill="#FFFFFF" height={moduleCount} width={moduleCount} />
            <path d={darkPath} fill="#000000" />
        </svg>
    );
};

export const HomeLayout = (): React.JSX.Element => {
    const address = useAppSelector(state => state.config.server_address) ?? '';
    const addressAvailable = address.length > 0;
    const port = useAppSelector(state => state.config.socket_port);
    const statsLoading = useAppSelector(state => state.statistics.loading);
    const [statsRange, setStatsRange] = useState<StatsRangeV1>('30-days');
    const [runtimeIdentity, setRuntimeIdentity] = useState<RuntimeIdentityResult | null>(null);
    const [identityReadState, setIdentityReadState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [serverVersion, setServerVersion] = useState<string | null>(null);
    const [versionReadState, setVersionReadState] = useState<'loading' | 'ready' | 'error'>('loading');
    const [qrOpened, setQrOpened] = useState(false);
    const [qrAddress, setQrAddress] = useState<string | null>(null);
    const [qrPassword, setQrPassword] = useState('');
    const [qrPasswordVisible, setQrPasswordVisible] = useState(false);
    const [qrCode, setQrCode] = useState<(ConnectionQrCodeData & { address: string }) | null>(null);
    const [qrPasswordError, setQrPasswordError] = useState('');
    const qrPasswordRef = useRef<HTMLInputElement>(null);
    const qrCloseRef = useRef<HTMLButtonElement>(null);
    const qrTriggerRef = useRef<HTMLButtonElement>(null);
    const qrPanelRef = useRef<HTMLDivElement>(null);
    const qrAddressRegionRef = useRef<HTMLDivElement>(null);
    const qrPanelOwnsFocusRef = useRef(false);
    const qrHeadingId = useId();
    const identityRegionRef = useRef<HTMLDivElement>(null);
    const identityErrorRef = useRef<HTMLParagraphElement>(null);
    const identityMountedRef = useRef(false);
    const identityRequestGenerationRef = useRef(0);
    const manualIdentityErrorFocusGenerationRef = useRef<number | null>(null);
    const identityRequestRef = useRef<Promise<RuntimeIdentityResult> | null>(null);
    const versionRegionRef = useRef<HTMLDivElement>(null);
    const versionMountedRef = useRef(false);
    const versionRequestGenerationRef = useRef(0);
    const versionRequestRef = useRef<Promise<EnvironmentInfo> | null>(null);
    const qrIsCurrent = qrOpened && addressAvailable && qrAddress === address;
    const currentQrCode = qrCode?.address === address ? qrCode : null;

    const getIdentityRequest = useCallback((): Promise<RuntimeIdentityResult> => {
        const inFlight = identityRequestRef.current;
        if (inFlight) return inFlight;

        // The current transport cannot cancel a physical request, but the visible panel must not
        // remain busy forever. Retain the raced promise as the single-flight lease so Strict Mode
        // still coalesces, then allow an explicit retry after its bounded visible deadline.
        const request = withIdentityDeadline(adminContractClient.getRuntimeIdentity());
        identityRequestRef.current = request;
        const clearRequest = (): void => {
            if (identityRequestRef.current === request) identityRequestRef.current = null;
        };
        void request.then(clearRequest, clearRequest);
        return request;
    }, []);

    const refreshIdentity = useCallback((manual = false): void => {
        const generation = ++identityRequestGenerationRef.current;
        manualIdentityErrorFocusGenerationRef.current = manual ? generation : null;
        if (manual) identityRegionRef.current?.focus({ preventScroll: true });
        setIdentityReadState('loading');
        void getIdentityRequest()
            .then(identity => {
                if (!identityMountedRef.current || generation !== identityRequestGenerationRef.current) return;
                manualIdentityErrorFocusGenerationRef.current = null;
                setRuntimeIdentity(identity);
                setIdentityReadState('ready');
            })
            .catch(() => {
                if (!identityMountedRef.current || generation !== identityRequestGenerationRef.current) return;
                setRuntimeIdentity(null);
                setIdentityReadState('error');
            });
    }, [getIdentityRequest]);

    const getVersionRequest = useCallback((): Promise<EnvironmentInfo> => {
        const inFlight = versionRequestRef.current;
        if (inFlight) return inFlight;

        const request = withEnvironmentDeadline(adminContractClient.getEnvironment());
        versionRequestRef.current = request;
        const clearRequest = (): void => {
            if (versionRequestRef.current === request) versionRequestRef.current = null;
        };
        void request.then(clearRequest, clearRequest);
        return request;
    }, []);

    const refreshVersion = useCallback((manual = false): void => {
        const generation = ++versionRequestGenerationRef.current;
        if (manual) versionRegionRef.current?.focus({ preventScroll: true });
        setServerVersion(null);
        setVersionReadState('loading');
        void getVersionRequest()
            .then(environment => {
                if (!versionMountedRef.current || generation !== versionRequestGenerationRef.current) return;
                setServerVersion(environment.version);
                setVersionReadState('ready');
            })
            .catch(() => {
                if (!versionMountedRef.current || generation !== versionRequestGenerationRef.current) return;
                setServerVersion(null);
                setVersionReadState('error');
            });
    }, [getVersionRequest]);

    useEffect(() => {
        identityMountedRef.current = true;
        refreshIdentity();
        return () => {
            identityMountedRef.current = false;
            identityRequestGenerationRef.current += 1;
            manualIdentityErrorFocusGenerationRef.current = null;
        };
    }, [refreshIdentity]);

    useEffect(() => {
        versionMountedRef.current = true;
        refreshVersion();
        return () => {
            versionMountedRef.current = false;
            versionRequestGenerationRef.current += 1;
        };
    }, [refreshVersion]);

    useEffect(() => {
        if (
            identityReadState !== 'error' ||
            manualIdentityErrorFocusGenerationRef.current !== identityRequestGenerationRef.current
        ) {
            return;
        }
        manualIdentityErrorFocusGenerationRef.current = null;
        identityErrorRef.current?.focus({ preventScroll: true });
    }, [identityReadState]);

    const restoreQrFocus = useCallback((): void => {
        const focusIsInside = qrPanelRef.current?.contains(document.activeElement) ?? false;
        if (!focusIsInside && !qrPanelOwnsFocusRef.current) return;
        qrPanelOwnsFocusRef.current = false;
        const focusTarget = addressAvailable ? qrTriggerRef.current : qrAddressRegionRef.current;
        focusTarget?.focus({ preventScroll: true });
    }, [addressAvailable]);

    const setQrPopoverOpen = (opened: boolean): void => {
        if (opened && !addressAvailable) return;
        setQrOpened(opened);
        if (opened) setQrAddress(address);
        if (!opened) {
            restoreQrFocus();
            // The entered password and generated payload both contain the reusable server secret.
            // Keep them only for the lifetime of the explicitly opened QR popover.
            setQrPassword('');
            setQrPasswordVisible(false);
            setQrCode(null);
            setQrPasswordError('');
            setQrAddress(null);
        }
    };

    const generateQrCode = (): void => {
        if (!qrIsCurrent) {
            setQrPopoverOpen(false);
            return;
        }
        if (qrPassword.length === 0) {
            setQrPasswordError('Enter your current server password to generate the QR code.');
            qrPasswordRef.current?.focus();
            return;
        }
        let connectionQrCode: ConnectionQrCodeData;
        try {
            connectionQrCode = createConnectionQrCode(buildQrData(qrPassword, address));
        } catch {
            setQrCode(null);
            setQrPasswordError(
                'The server address and password are too long to fit in a QR code. Shorten one of them and try again.'
            );
            qrPasswordRef.current?.focus();
            return;
        }
        setQrCode({ address, ...connectionQrCode });
        setQrPassword('');
        setQrPasswordError('');
    };

    useEffect(() => {
        if (qrIsCurrent && currentQrCode) qrCloseRef.current?.focus();
    }, [currentQrCode, qrIsCurrent]);

    useEffect(() => {
        // Connection data and the reusable password belong to one exact authoritative address.
        // Render gating above hides stale content immediately; this effect then erases it.
        restoreQrFocus();
        setQrOpened(false);
        setQrAddress(null);
        setQrPassword('');
        setQrPasswordVisible(false);
        setQrCode(null);
        setQrPasswordError('');
    }, [address, restoreQrFocus]);

    // Only warn if the URL is http://, and not a private IP
    const shouldWarnUrl =
        address &&
        address.startsWith('http://') &&
        // Private IP Space
        !address.startsWith('http://192.168.') &&
        !address.startsWith('http://10.') &&
        !address.startsWith('http://172.16.') &&
        // Localhost
        !address.startsWith('http://localhost') &&
        !address.startsWith('http://127.0.0.1');

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Flex style={{ flexDirection: 'column' }}>
                <Stack p={20}>
                    <Flex style={{ flexDirection: 'row', justifyContent: 'flex-start', alignItems: 'center' }}>
                        <PageTitle>Server Information</PageTitle>
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon
                                    type="button"
                                    variant="subtle"
                                    ml={8}
                                    size="md"
                                    aria-label="About server information"
                                >
                                    <AiOutlineInfoCircle size="20px" aria-hidden="true" focusable="false" />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        This page shows your current connection details, including the server address
                                        and local port.
                                    </Text>
                                    <br />
                                    <List>
                                        <List.Item>
                                            <strong>Server Address:</strong> The address clients use to connect.
                                        </List.Item>
                                        <List.Item>
                                            <strong>Local Port:</strong> This is the port used by Gator's local HTTP
                                            server. If you configure Dynamic DNS and port forwarding, forward this
                                            port from your router.
                                        </List.Item>
                                    </List>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                    </Flex>
                    <Divider orientation="horizontal" />
                    <Box style={{ flex: 1 }} />
                    <Stack>
                        <Flex
                            ref={qrAddressRegionRef}
                            align="center"
                            wrap="wrap"
                            rowGap="xs"
                            role="group"
                            aria-label="Server connection address"
                            tabIndex={-1}
                        >
                            <Text fz="md" fw="bold" mr={8}>
                                Server URL:{' '}
                            </Text>
                            {!address ? (
                                <Skeleton height={8} radius="sm" />
                            ) : (
                                <Text fz="md" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                                    {address}
                                </Text>
                            )}
                            {shouldWarnUrl ? (
                                <Popover position="bottom" withArrow>
                                    <Popover.Target>
                                        <ActionIcon
                                            type="button"
                                            variant="subtle"
                                            mr={4}
                                            ml={12}
                                            size="md"
                                            aria-label="Show insecure connection warning"
                                        >
                                            <IoIosWarning
                                                color="orange"
                                                aria-hidden="true"
                                                focusable="false"
                                            />
                                        </ActionIcon>
                                    </Popover.Target>
                                    <Popover.Dropdown>
                                        <Text fw={600} mb="xs">Connection security warning</Text>
                                        <Text>{insecureConnectionWarning}</Text>
                                    </Popover.Dropdown>
                                </Popover>
                            ) : null}
                            <Tooltip label={addressAvailable ? 'Copy Address' : 'Server address unavailable'} withArrow>
                                <ActionIcon
                                    type="button"
                                    variant="subtle"
                                    ml={12}
                                    size="md"
                                    disabled={!addressAvailable}
                                    aria-label={addressAvailable
                                        ? 'Copy Address'
                                        : 'Copy Address (server address unavailable)'}
                                    onClick={() => {
                                        if (!addressAvailable) return;
                                        void copyToClipboard(address);
                                    }}
                                >
                                    <BiCopy size="22px" aria-hidden="true" focusable="false" />
                                </ActionIcon>
                            </Tooltip>
                            <Popover
                                position="bottom"
                                withArrow
                                returnFocus={false}
                                opened={qrIsCurrent}
                                onChange={setQrPopoverOpen}
                            >
                                <Popover.Target>
                                    <ActionIcon
                                        ref={qrTriggerRef}
                                        type="button"
                                        variant="subtle"
                                        ml={12}
                                        size="md"
                                        disabled={!addressAvailable}
                                        aria-label={addressAvailable
                                            ? 'Show QR Code'
                                            : 'Show QR Code (server address unavailable)'}
                                        onClick={() => {
                                            if (!addressAvailable) return;
                                            setQrPopoverOpen(!qrIsCurrent);
                                        }}
                                    >
                                        <AiOutlineQrcode size="24px" aria-hidden="true" focusable="false" />
                                    </ActionIcon>
                                </Popover.Target>
                                {qrIsCurrent ? (
                                    <Popover.Dropdown
                                        ref={qrPanelRef}
                                        role="dialog"
                                        aria-labelledby={qrHeadingId}
                                        onFocusCapture={() => {
                                            qrPanelOwnsFocusRef.current = true;
                                        }}
                                        onBlurCapture={event => {
                                            const nextFocus = event.relatedTarget;
                                            if (
                                                nextFocus instanceof Node &&
                                                !event.currentTarget.contains(nextFocus)
                                            ) {
                                                qrPanelOwnsFocusRef.current = false;
                                            }
                                        }}
                                    >
                                        <Text component="h2" id={qrHeadingId} fw={600} mb="xs">
                                            QR Code
                                        </Text>
                                        <Box>
                                            <Flex
                                                style={{
                                                    justifyContent: 'center',
                                                    flexDirection: 'column',
                                                    alignItems: 'center'
                                                }}
                                            >
                                                {currentQrCode ? (
                                                    <>
                                                        <Text>
                                                            This QR code contains your server address and reusable
                                                            password. Keep it <strong>private</strong> and close this
                                                            panel when the client finishes scanning it.
                                                        </Text>
                                                        <Box
                                                            mt={16}
                                                            h="266px"
                                                            w="266px"
                                                            mb={12}
                                                            style={{
                                                                border: '5px solid white',
                                                                borderRadius: 'var(--mantine-radius-md)'
                                                            }}
                                                        >
                                                            <ConnectionQrCode
                                                                moduleCount={currentQrCode.moduleCount}
                                                                darkPath={currentQrCode.darkPath}
                                                            />
                                                        </Box>
                                                        <Button
                                                            ref={qrCloseRef}
                                                            type="button"
                                                            fullWidth
                                                            onClick={() => setQrPopoverOpen(false)}
                                                        >
                                                            Close QR code
                                                        </Button>
                                                    </>
                                                ) : (
                                                    <Box
                                                        component="form"
                                                        w="100%"
                                                        onSubmit={event => {
                                                            event.preventDefault();
                                                            generateQrCode();
                                                        }}
                                                    >
                                                        <TextInput
                                                            ref={qrPasswordRef}
                                                            type={qrPasswordVisible ? 'text' : 'password'}
                                                            label="Current server password"
                                                            description="Enter it only to create this QR code. Gator does not read the saved password, and this entry is cleared when the QR panel closes."
                                                            autoComplete="off"
                                                            value={qrPassword}
                                                            aria-invalid={qrPasswordError.length > 0}
                                                            error={qrPasswordError || undefined}
                                                            errorProps={{ role: 'alert' }}
                                                            rightSectionPointerEvents="all"
                                                            rightSection={(
                                                                <ActionIcon
                                                                    type="button"
                                                                    variant="subtle"
                                                                    color="gray"
                                                                    aria-label={qrPasswordVisible
                                                                        ? 'Hide password'
                                                                        : 'Show password'}
                                                                    onClick={() => setQrPasswordVisible(
                                                                        visible => !visible
                                                                    )}
                                                                >
                                                                    {qrPasswordVisible
                                                                        ? <AiFillEye aria-hidden={true} focusable="false" />
                                                                        : <AiFillEyeInvisible aria-hidden={true} focusable="false" />}
                                                                </ActionIcon>
                                                            )}
                                                            onChange={event => {
                                                                if (qrPasswordError) setQrPasswordError('');
                                                                setQrPassword(event.currentTarget.value);
                                                            }}
                                                        />
                                                        <Button type="submit" mt="md" fullWidth>
                                                            Generate QR code
                                                        </Button>
                                                    </Box>
                                                )}
                                            </Flex>
                                        </Box>
                                    </Popover.Dropdown>
                                ) : null}
                            </Popover>
                        </Flex>
                        <Flex wrap="wrap">
                            <Text fz="md" fw="bold" mr={8}>
                                Local Port:{' '}
                            </Text>
                            {!port ? <Skeleton height={8} radius="sm" /> : <Text fz="md">{port}</Text>}
                        </Flex>
                        <Box
                            ref={versionRegionRef}
                            role="region"
                            aria-label="Current Gator version"
                            aria-busy={versionReadState === 'loading'}
                            tabIndex={-1}
                        >
                            <Flex pt={8} wrap="wrap" align="center">
                                <Text fz="md" fw="bold" mr={8}>
                                    Gator Version:{' '}
                                </Text>
                                {versionReadState === 'loading' ? (
                                    <Skeleton height={8} radius="sm" />
                                ) : versionReadState === 'ready' && serverVersion !== null ? (
                                    <Text fz="md" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                                        {serverVersion}
                                    </Text>
                                ) : (
                                    <Flex align="center" gap="sm" wrap="wrap">
                                        <Text role="alert" c="red.4">Version unavailable.</Text>
                                        <Button
                                            type="button"
                                            variant="default"
                                            size="compact-sm"
                                            onClick={() => refreshVersion(true)}
                                        >
                                            Retry version check
                                        </Button>
                                    </Flex>
                                )}
                            </Flex>
                        </Box>
                        <Box
                            ref={identityRegionRef}
                            role="region"
                            aria-label="Current server identity"
                            aria-busy={identityReadState === 'loading'}
                            tabIndex={-1}
                        >
                            {identityReadState === 'error' ? (
                                <Stack gap="xs" pt={8} align="flex-start">
                                    <Text ref={identityErrorRef} role="alert" tabIndex={-1} c="red.4">
                                        Could not load current server identity. Try again.
                                    </Text>
                                    <Button type="button" variant="default" onClick={() => refreshIdentity(true)}>
                                        Retry identity check
                                    </Button>
                                </Stack>
                            ) : (
                                <>
                                    <Flex pt={8} wrap="wrap">
                                        <Text fz="md" fw="bold" mr={8}>
                                            iMessage Account:{' '}
                                        </Text>
                                        {identityReadState === 'loading' || runtimeIdentity == null ? (
                                            <Skeleton height={8} radius="sm" />
                                        ) : (
                                            <Text fz="md" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                                                {runtimeIdentity.imessageAccount.status === 'detected'
                                                    ? runtimeIdentity.imessageAccount.address
                                                    : runtimeIdentity.imessageAccount.status === 'not_detected'
                                                        ? 'Not detected'
                                                        : 'Unavailable'}
                                            </Text>
                                        )}
                                    </Flex>
                                    <Flex pt={8} wrap="wrap">
                                        <Text fz="md" fw="bold" mr={8}>
                                            Computer ID:{' '}
                                        </Text>
                                        {identityReadState === 'loading' || runtimeIdentity == null ? (
                                            <Skeleton height={8} radius="sm" />
                                        ) : (
                                            <Text fz="md" style={{ overflowWrap: 'anywhere', minWidth: 0 }}>
                                                {runtimeIdentity.computerId}
                                            </Text>
                                        )}
                                    </Flex>
                                </>
                            )}
                        </Box>
                    </Stack>
                </Stack>
                <ServiceHealthPanel />
                <CapabilityMatrixPanel />
                <Stack pl={20} pr={20} pb={20} pt={8}>
                    <Flex
                        direction={{ base: 'column', sm: 'row' }}
                        justify="space-between"
                        align={{ base: 'stretch', sm: 'center' }}
                        gap="sm"
                    >
                        <Flex justify="flex-start" align="center" wrap="wrap">
                            <SectionTitle miw="fit-content">
                                iMessage Highlights
                            </SectionTitle>
                            <Popover withArrow>
                                <Popover.Target>
                                    <ActionIcon
                                        type="button"
                                        variant="subtle"
                                        ml={8}
                                        size="md"
                                        aria-label="About iMessage highlights"
                                    >
                                        <AiOutlineInfoCircle size="20px" aria-hidden="true" focusable="false" />
                                    </ActionIcon>
                                </Popover.Target>
                                <Popover.Dropdown>
                                    <Text fw={600} mb="xs">
                                        Information
                                    </Text>
                                    <Box>
                                        <Text>
                                            These statistics provide a quick snapshot of your local iMessage history on
                                            this Mac. They do not include messages stored only on Apple's servers.
                                        </Text>
                                    </Box>
                                </Popover.Dropdown>
                            </Popover>
                        </Flex>
                        <TimeframeDropdownField onChange={setStatsRange} selectedRange={statsRange} />
                    </Flex>
                    <Divider orientation="horizontal" />
                    <Box style={{ flex: 1 }} />
                    <Box
                        className="gator-responsive-three-column-grid"
                        role="region"
                        aria-label="iMessage statistics"
                        aria-busy={statsLoading}
                    >
                        <StatsSnapshotCards range={statsRange} />
                    </Box>
                </Stack>
            </Flex>
        </Box>
    );
};
