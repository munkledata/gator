import React, { useEffect, useId, useRef, useState } from 'react';
import { Box, Text, TextInput, Switch, NativeSelect, Button, Group, Code, Badge, Alert } from '@mantine/core';
import { AiOutlineInfoCircle } from 'app/components/UiIcon';
import type { IssueLetsEncryptInput, TlsMode, TlsRuntimeStatus } from '@bluebubbles/admin-contract';
import { adminContractClient } from 'lib/adminContractClient';
import { ApiError } from 'lib/apiClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useAdminAction } from '../../hooks/UseAdminAction';
import { useConfigSaveState } from '../../hooks/UseConfigSaveState';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';
import { useStatusRead } from '../../hooks/UseStatusRead';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { configItem, type ConfigKey, type ConfigValueMap } from '../../configContract';

const MODE_OPTIONS = [
    { value: 'self-signed', label: 'Self-signed (quick, clients must trust it)' },
    { value: 'letsencrypt', label: "Let's Encrypt (trusted, auto-renew via Cloudflare)" },
    { value: 'custom', label: 'Custom certificate (your own cert/key files)' }
];

const CERTIFICATE_ISSUANCE_ERROR =
    'Certificate issuance failed. Check the TLS and Cloudflare settings, then try again.';
const CERTIFICATE_ISSUANCE_CONFLICT =
    'Another certificate request is already running. Check HTTPS status before retrying.';
const CERTIFICATE_ISSUANCE_UNCONFIRMED = 'Certificate issuance was not confirmed. Check HTTPS status before retrying.';
const CERTIFICATE_STATUS_ERROR = 'HTTPS status unavailable. Check the connection and retry.';
const TLS_SETTINGS_CHANGED = 'HTTPS settings were edited. Refresh after the save settles.';
const TLS_PORT_ERROR = 'Enter a whole number from 1 to 65535. The saved port was kept.';
const TLS_CONFIG_SAVE_PROGRESS =
    'Finish editing and wait for the HTTPS settings to save before issuing or renewing a certificate.';
const TLS_CONFIG_SAVE_CONFIRMED =
    'HTTPS settings saved. Most changes take effect after a server restart; this does not confirm what the HTTPS listener is currently serving.';
const TLS_CONFIG_SAVE_ERROR =
    'An HTTPS setting change could not be confirmed. The dashboard restored the previous confirmed value, but the server may already have saved the change. Reload or re-save the settings before issuing or renewing a certificate.';
export const TLS_STATUS_VISIBLE_TIMEOUT_MS = 4_000;
const TLS_CONFIG_KEYS = [
    'tlsEnabled',
    'tlsMode',
    'tlsPort',
    'tlsDomain',
    'acmeEmail',
    'acmeStaging',
    'tlsCertPath',
    'tlsKeyPath'
] as const satisfies readonly ConfigKey[];
// A DNS-01 certificate request can run for minutes and outlive the page, so it is one action for the
// whole page (see UseAdminAction.ts): coming back cannot send a second request or lose the answer.
const TLS_CERTIFICATE_REQUEST = 'tls-certificate-request';

const readTlsStatus = (): Promise<TlsRuntimeStatus> => adminContractClient.getTlsStatus();
const requestCertificate = (input: IssueLetsEncryptInput) => adminContractClient.issueLetsEncrypt(input);

/** Format an ISO expiry as a friendly date + an "in N days" / "expired" hint. */
function expiryLabel(iso: string | null): { text: string; known: boolean; soon: boolean; expired: boolean } {
    if (!iso) return { text: 'unknown', known: false, soon: false, expired: false };
    const d = new Date(iso);
    if (!Number.isFinite(d.getTime())) return { text: 'unknown', known: false, soon: false, expired: false };
    const remainingMs = d.getTime() - Date.now();
    const expired = remainingMs < 0;
    const days = Math[expired ? 'floor' : 'ceil'](Math.abs(remainingMs) / 86_400_000);
    return {
        text: `${d.toLocaleDateString()} ${d.toLocaleTimeString()} (${expired ? `${days} days ago` : `in ${days} days`})`,
        known: true,
        soon: !expired && remainingMs <= 1_209_600_000,
        expired
    };
}

function sourceLabel(source: TlsMode | null): string {
    if (source === 'letsencrypt') return "Let's Encrypt";
    if (source === 'self-signed') return 'Self-signed';
    if (source === 'custom') return 'Custom certificate';
    return 'None';
}

/**
 * TLS / HTTPS settings. When enabled, the daemon serves HTTPS directly on its TLS port. The
 * separate primary plain-HTTP listener is loopback by default but may also be in explicit LAN
 * mode. The cert is either self-signed, a real
 * auto-renewing Let's Encrypt cert (dns-01 via the Cloudflare token configured for DDNS),
 * or your own cert/key. Shows the certificate currently in use — domain, issuer, expiry.
 */
export const TlsField = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = useAppSelector(s => s.config.tlsEnabled) ?? false;
    const mode: string = useAppSelector(s => s.config.tlsMode) ?? 'self-signed';
    const port: number = useAppSelector(s => s.config.tlsPort) ?? 1235;
    const domain: string = useAppSelector(s => s.config.tlsDomain) ?? '';
    const acmeEmail: string = useAppSelector(s => s.config.acmeEmail) ?? '';
    const acmeStaging: boolean = useAppSelector(s => s.config.acmeStaging) ?? false;
    const certPath: string = useAppSelector(s => s.config.tlsCertPath) ?? '';
    const keyPath: string = useAppSelector(s => s.config.tlsKeyPath) ?? '';
    const configMutations = useAppSelector(s => s.configMutations);
    const configSave = useConfigSaveState(TLS_CONFIG_KEYS);
    const rememberFocus = useSaveFocusReturn(configSave.pending);
    const configSaveFailed = !configSave.pending && configSave.failed;
    const configSaveConfirmed = !configSave.pending && !configSave.failed && configSave.confirmed;

    const [domainInput, setDomainInput] = useState(domain);
    const [emailInput, setEmailInput] = useState(acmeEmail);
    const [certInput, setCertInput] = useState(certPath);
    const [keyInput, setKeyInput] = useState(keyPath);
    const [portInput, setPortInput] = useState(String(port));
    const [portError, setPortError] = useState('');
    // A TLS setting was saved since the status was last read, so the status may no longer apply.
    const [settingsEdited, setSettingsEdited] = useState(false);
    const [domainError, setDomainError] = useState('');
    const [emailError, setEmailError] = useState('');
    const hasUnsavedConfigDraft =
        enabled &&
        (portInput !== String(port) ||
            ((mode === 'letsencrypt' || mode === 'self-signed') && domainInput !== domain) ||
            (mode === 'letsencrypt' && emailInput !== acmeEmail) ||
            (mode === 'custom' && (certInput !== certPath || keyInput !== keyPath)));
    const configSaveInProgress = configSave.pending || hasUnsavedConfigDraft;
    const configBlocksCertificate = configSaveInProgress || configSaveFailed;
    const domainRef = useRef<HTMLInputElement>(null);
    const emailRef = useRef<HTMLInputElement>(null);
    const issueButtonRef = useRef<HTMLButtonElement>(null);
    const statusRegionRef = useRef<HTMLDivElement>(null);
    const restoreIssueFocusRef = useRef(false);
    // A TLS setting was saved while the certificate request ran: its answer's status may not reflect
    // that save, so it is not shown, and a failure does not read the status again.
    const savedDuringRequestRef = useRef(false);
    const enabledHelpId = useId();

    const certificateRequest = useAdminAction(TLS_CERTIFICATE_REQUEST, requestCertificate, {
        // Runs after the field has rendered, so `statusRead` below is set by then.
        onSettled: outcome => {
            if (outcome.announce) {
                if (outcome.ok) {
                    showSuccessToast({
                        id: 'tls',
                        duration: 7000,
                        description: 'Certificate issued. Check HTTPS status.'
                    });
                } else {
                    let type: string | undefined;
                    try {
                        if (outcome.error instanceof ApiError) type = outcome.error.type;
                    } catch {
                        // Hostile values are treated as an ordinary unclassified failure.
                    }
                    showErrorToast({
                        id: 'tls',
                        duration: 9000,
                        description:
                            type === 'tls_issuance_conflict'
                                ? CERTIFICATE_ISSUANCE_CONFLICT
                                : type === 'tls_issuance_unconfirmed'
                                  ? CERTIFICATE_ISSUANCE_UNCONFIRMED
                                  : CERTIFICATE_ISSUANCE_ERROR
                    });
                }
            }
            if (savedDuringRequestRef.current) return;
            setSettingsEdited(false);
            if (outcome.ok) {
                // An answer that waited for this copy to mount is replaced by the read the mount starts next.
                statusRead.accept(outcome.result.status);
            } else {
                // A failed request may still have changed something: read what is serving now.
                statusRead.refresh();
            }
        }
    });
    const statusRead = useStatusRead(readTlsStatus, { timeoutMs: TLS_STATUS_VISIBLE_TIMEOUT_MS });
    const status = statusRead.value;
    const statusError = statusRead.pending
        ? null
        : settingsEdited
          ? TLS_SETTINGS_CHANGED
          : statusRead.failed
            ? CERTIFICATE_STATUS_ERROR
            : null;

    useEffect(() => {
        setDomainInput(domain);
    }, [domain]);
    useEffect(() => {
        setEmailInput(acmeEmail);
    }, [acmeEmail]);
    useEffect(() => {
        setCertInput(certPath);
    }, [certPath]);
    useEffect(() => {
        setKeyInput(keyPath);
    }, [keyPath]);
    useEffect(() => {
        setPortInput(String(port));
    }, [port]);
    useEffect(() => {
        if (mode !== 'letsencrypt') {
            setDomainError('');
            setEmailError('');
        }
    }, [mode]);
    useEffect(() => {
        if (certificateRequest.busy || !restoreIssueFocusRef.current) return;

        restoreIssueFocusRef.current = false;
        issueButtonRef.current?.focus({ preventScroll: true });
    }, [certificateRequest.busy]);

    const save = <K extends ConfigKey>(name: K, value: ConfigValueMap[K]): void => {
        rememberFocus();
        if (certificateRequest.busyNow()) savedDuringRequestRef.current = true;
        // The status no longer says what these settings will do; a read in flight is not used.
        setSettingsEdited(true);
        statusRead.invalidate();
        dispatch(setConfig(configItem(name, value)));
    };

    // pendingNow() and busyNow() also see a save or a request started earlier in this same event.
    const refreshTlsStatus = (): void => {
        if (certificateRequest.busyNow() || configSave.pendingNow() || configSaveInProgress) return;
        // Focusing the region can blur a TLS input, and leaving an input saves it (even unchanged
        // after a failed save). A read sent now would answer from before that save.
        statusRegionRef.current?.focus({ preventScroll: true });
        if (configSave.pendingNow()) return;
        setSettingsEdited(false);
        statusRead.refresh();
    };

    const issueLetsEncrypt = (): void => {
        if (certificateRequest.busyNow() || configSave.pendingNow() || configBlocksCertificate) return;
        const missingDomain = domainInput.trim().length === 0;
        const missingEmail = emailInput.trim().length === 0;
        setDomainError(missingDomain ? 'Enter a domain.' : '');
        setEmailError(missingEmail ? 'Enter an account email.' : '');
        if (missingDomain || missingEmail) {
            showErrorToast({ id: 'tls', duration: 6000, description: 'Enter a domain and an account email first.' });
            (missingDomain ? domainRef : emailRef).current?.focus();
            return;
        }
        if (
            !certificateRequest.start({
                domain: domainInput.trim(),
                email: emailInput.trim(),
                staging: acmeStaging
            })
        )
            return;
        restoreIssueFocusRef.current = document.activeElement === issueButtonRef.current;
        savedDuringRequestRef.current = false;
        // A read in flight answers from before the certificate; the request's answer brings the status.
        statusRead.invalidate();
    };

    const certificate = status?.certificate ?? null;
    const exp = expiryLabel(certificate?.certExpiry ?? null);
    const canRenewLetsEncrypt =
        status?.serving === true && status.effectiveCertificateSource === 'letsencrypt' && !status.fallback;

    return (
        <Box>
            <Box role="group" aria-label="HTTPS settings" aria-busy={configSave.pending}>
                <Switch
                    checked={enabled}
                    disabled={configSave.saving('tlsEnabled')}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('tlsEnabled', e.target.checked)}
                    label="Serve HTTPS (TLS) for remote clients"
                    aria-describedby={enabledHelpId}
                />
                <Text id={enabledHelpId} fz="xs" c="dimmed" mt={4}>
                    Lets the server terminate TLS itself on a dedicated port, so you don&apos;t need a separate reverse
                    proxy. The local app keeps using plain HTTP on loopback.
                </Text>
                {configSaveInProgress ? (
                    <Text role="status" aria-live="polite" fz="xs" c="dimmed" mt={4}>
                        {TLS_CONFIG_SAVE_PROGRESS}
                    </Text>
                ) : configSaveFailed ? (
                    <Text role="alert" fz="xs" c="red.4" mt={4}>
                        {TLS_CONFIG_SAVE_ERROR}
                    </Text>
                ) : configSaveConfirmed ? (
                    <Text role="status" aria-live="polite" fz="xs" c="dimmed" mt={4}>
                        {TLS_CONFIG_SAVE_CONFIRMED}
                    </Text>
                ) : null}

                {enabled ? (
                    <Box mt={12}>
                        <Group align="flex-end" gap="md">
                            <Box style={{ flex: '1 1 22em', minWidth: 0 }}>
                                <NativeSelect
                                    id="tls_certificate_type"
                                    label="Certificate type"
                                    data={MODE_OPTIONS}
                                    value={mode}
                                    disabled={configSave.saving('tlsMode')}
                                    onChange={event => {
                                        const value = event.currentTarget.value;
                                        if (value === 'self-signed' || value === 'letsencrypt' || value === 'custom') {
                                            save('tlsMode', value);
                                        }
                                    }}
                                />
                            </Box>
                            <TextInput
                                label="HTTPS port"
                                type="number"
                                maw="9em"
                                min={1}
                                max={65535}
                                step={1}
                                value={portInput}
                                disabled={configSave.saving('tlsPort')}
                                error={portError || undefined}
                                errorProps={{ role: 'alert' }}
                                onChange={event => {
                                    setPortError('');
                                    setPortInput(event.currentTarget.value);
                                }}
                                onKeyDown={event => {
                                    if (event.key === 'Enter') event.currentTarget.blur();
                                }}
                                onBlur={() => {
                                    // Save once, when the box is left. An empty or out-of-range entry is
                                    // refused (never replaced by a default or clamped) and the saved port
                                    // comes back.
                                    const text = portInput.trim();
                                    const parsed = Number(text);
                                    if (text === '' || !Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
                                        setPortInput(String(port));
                                        setPortError(TLS_PORT_ERROR);
                                        return;
                                    }
                                    setPortError('');
                                    setPortInput(String(parsed));
                                    if (parsed !== port || configMutations.tlsPort?.status === 'failed') {
                                        save('tlsPort', parsed);
                                    }
                                }}
                            />
                        </Group>

                        {mode === 'letsencrypt' || mode === 'self-signed' ? (
                            <Box mt={12}>
                                <TextInput
                                    ref={domainRef}
                                    id="tls_domain"
                                    label="Domain"
                                    description="The hostname clients use to connect. Let's Encrypt requires a DNS name, not an IP address. If left blank, self-signed mode uses the server address host."
                                    error={domainError || undefined}
                                    errorProps={{ role: 'alert' }}
                                    maw="24em"
                                    value={domainInput}
                                    disabled={configSave.saving('tlsDomain')}
                                    placeholder="bb.example.com"
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                                        setDomainError('');
                                        setDomainInput(e.target.value);
                                    }}
                                    onBlur={() => {
                                        const normalized = domainInput.trim();
                                        setDomainInput(normalized);
                                        if (normalized !== domain || configMutations.tlsDomain?.status === 'failed') {
                                            save('tlsDomain', normalized);
                                        }
                                    }}
                                />
                            </Box>
                        ) : null}

                        {mode === 'letsencrypt' ? (
                            <Box
                                mt={12}
                                role="group"
                                aria-label="Let's Encrypt certificate settings"
                                aria-busy={certificateRequest.busy}
                            >
                                <Alert icon={<AiOutlineInfoCircle />} color="blue" variant="light" mb={12}>
                                    Let&apos;s Encrypt uses the <strong>DNS-01</strong> challenge via the Cloudflare API
                                    token you configured for Dynamic DNS — so it works behind NAT with no port 80. The
                                    certificate auto-renews before it expires. This built-in flow supports DNS names
                                    only; use self-signed TLS or your own custom certificate for an IP address. Make
                                    sure your Cloudflare token + zone are set under Dynamic DNS.
                                </Alert>
                                <TextInput
                                    ref={emailRef}
                                    id="acme_email"
                                    label="Account email"
                                    description="Let's Encrypt uses this address for certificate-expiry and account notices."
                                    error={emailError || undefined}
                                    errorProps={{ role: 'alert' }}
                                    maw="24em"
                                    type="email"
                                    value={emailInput}
                                    disabled={configSave.saving('acmeEmail')}
                                    placeholder="you@example.com"
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                                        setEmailError('');
                                        setEmailInput(e.target.value);
                                    }}
                                    onBlur={() => {
                                        const normalized = emailInput.trim();
                                        setEmailInput(normalized);
                                        if (
                                            normalized !== acmeEmail ||
                                            configMutations.acmeEmail?.status === 'failed'
                                        ) {
                                            save('acmeEmail', normalized);
                                        }
                                    }}
                                />
                                <Switch
                                    mt={12}
                                    checked={acmeStaging}
                                    disabled={configSave.saving('acmeStaging')}
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                                        save('acmeStaging', e.target.checked)
                                    }
                                    label="Use Let's Encrypt staging (for testing — avoids rate limits, issues untrusted certs)"
                                />
                                <Button
                                    ref={issueButtonRef}
                                    type="button"
                                    mt={16}
                                    loading={certificateRequest.busy}
                                    disabled={configBlocksCertificate}
                                    onClick={issueLetsEncrypt}
                                >
                                    {canRenewLetsEncrypt ? 'Renew certificate now' : 'Issue certificate'}
                                </Button>
                            </Box>
                        ) : null}

                        {mode === 'custom' ? (
                            <Box mt={12}>
                                <TextInput
                                    id="tls_cert_path"
                                    label="Certificate file (PEM)"
                                    maw="32em"
                                    value={certInput}
                                    disabled={configSave.saving('tlsCertPath')}
                                    placeholder="/path/to/fullchain.pem"
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setCertInput(e.target.value)}
                                    onBlur={() => {
                                        const normalized = certInput.trim();
                                        setCertInput(normalized);
                                        if (
                                            normalized !== certPath ||
                                            configMutations.tlsCertPath?.status === 'failed'
                                        ) {
                                            save('tlsCertPath', normalized);
                                        }
                                    }}
                                />
                                <TextInput
                                    id="tls_key_path"
                                    label="Private key file (PEM)"
                                    mt={12}
                                    maw="32em"
                                    value={keyInput}
                                    disabled={configSave.saving('tlsKeyPath')}
                                    placeholder="/path/to/privkey.pem"
                                    onChange={(e: React.ChangeEvent<HTMLInputElement>) => setKeyInput(e.target.value)}
                                    onBlur={() => {
                                        const normalized = keyInput.trim();
                                        setKeyInput(normalized);
                                        if (
                                            normalized !== keyPath ||
                                            configMutations.tlsKeyPath?.status === 'failed'
                                        ) {
                                            save('tlsKeyPath', normalized);
                                        }
                                    }}
                                />
                            </Box>
                        ) : null}

                        <Text fz="xs" c="dimmed" mt={12}>
                            Changes to TLS settings take effect after a server restart (issuing/renewing a Let&apos;s
                            Encrypt cert applies live if HTTPS is already running).
                        </Text>
                    </Box>
                ) : null}
            </Box>

            <Box
                ref={statusRegionRef}
                mt={20}
                p={12}
                role="region"
                aria-label="HTTPS runtime status"
                aria-busy={statusRead.pending}
                tabIndex={-1}
                style={{ border: '1px solid var(--mantine-color-dark-4)', borderRadius: 8 }}
            >
                <Group justify="space-between" mb={6}>
                    <Text fw={600} fz="sm">
                        HTTPS runtime status
                    </Text>
                    <Group gap={8}>
                        {statusRead.pending && status == null ? (
                            <Badge color="gray" variant="light">
                                Checking
                            </Badge>
                        ) : statusError && status == null ? (
                            <Badge color="red" variant="light">
                                Unavailable
                            </Badge>
                        ) : status?.serving ? (
                            <Badge
                                color={exp.expired ? 'red' : exp.soon ? 'yellow' : exp.known ? 'green' : 'blue'}
                                variant="light"
                            >
                                {exp.expired ? 'Expired' : exp.soon ? 'Expiring soon' : exp.known ? 'Valid' : 'Active'}
                            </Badge>
                        ) : (
                            <Badge color="gray" variant="light">
                                Not serving
                            </Badge>
                        )}
                        <Button
                            type="button"
                            size="xs"
                            variant="subtle"
                            loading={statusRead.pending}
                            disabled={certificateRequest.busy || configSaveInProgress}
                            onClick={refreshTlsStatus}
                        >
                            Refresh
                        </Button>
                    </Group>
                </Group>
                <Text fz="xs" c="dimmed" role="status" aria-live="polite" aria-atomic={true} mb={4}>
                    {statusRead.pending
                        ? 'Checking HTTPS status…'
                        : statusError == null
                          ? 'HTTPS status is current.'
                          : null}
                </Text>
                {statusError ? (
                    <Text fz="sm" c="red" role="alert" mb={4}>
                        {statusError}
                        {status == null ? '' : ' Snapshot may be stale.'}
                    </Text>
                ) : null}
                {status ? (
                    <Box>
                        <Text fz="sm">
                            {status.configuredEnabled
                                ? `Configured: ${sourceLabel(status.configuredCertificateSource)} on port ${status.configuredPort}`
                                : 'Configured: Disabled'}
                        </Text>
                        <Text fz="sm">
                            {status.serving
                                ? `Serving: ${sourceLabel(status.effectiveCertificateSource)} on port ${status.boundPort}`
                                : 'HTTPS is not serving.'}
                        </Text>
                        {status.fallback ? (
                            <Text fz="sm" c="yellow">
                                {status.effectiveCertificateSource !== status.configuredCertificateSource
                                    ? `Fallback: ${sourceLabel(status.effectiveCertificateSource)}; configured: ${sourceLabel(status.configuredCertificateSource)}.`
                                    : 'Degraded fallback certificate in use.'}
                            </Text>
                        ) : status.degraded ? (
                            <Text fz="sm" c="yellow">
                                {status.serving
                                    ? 'HTTPS is degraded while serving.'
                                    : 'HTTPS is degraded and not serving.'}
                            </Text>
                        ) : null}
                        {status.restartRequired ? (
                            <Text fz="sm" c="yellow">
                                Restart required for current TLS settings.
                            </Text>
                        ) : null}
                        {status.serving && certificate ? (
                            <Box mt={6}>
                                <Text fz="sm">
                                    Domain: <Code>{certificate.domain ?? '—'}</Code>
                                </Text>
                                <Text fz="sm">
                                    Issuer: <Code>{certificate.issuer ?? '—'}</Code>
                                </Text>
                                <Text fz="sm" c={exp.expired ? 'red' : exp.soon ? 'yellow' : undefined}>
                                    Expires: {exp.text}
                                </Text>
                                {certificate.subjectAltName ? (
                                    <Text fz="xs" c="dimmed" mt={4}>
                                        Covers: {certificate.subjectAltName}
                                    </Text>
                                ) : null}
                            </Box>
                        ) : null}
                    </Box>
                ) : null}
            </Box>
        </Box>
    );
};
