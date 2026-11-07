import React, { useEffect, useId, useRef, useState } from 'react';
import type { CloudflareDdnsSyncResult } from '@bluebubbles/admin-contract';
import {
    Box,
    Text,
    TextInput,
    Switch,
    Button,
    Group,
    Code
} from '@mantine/core';
import { adminContractClient } from 'lib/adminContractClient';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { setConfig } from '../../slices/ConfigSlice';
import { useSaveFocusReturn } from '../../hooks/UseSaveFocusReturn';
import { showSuccessToast, showErrorToast } from '../../utils/ToastUtils';
import { configItem, type ConfigKey, type ConfigValueMap } from '../../configContract';

const DNS_SYNC_UNCONFIRMED =
    'DNS sync outcome could not be confirmed. The record may already have changed. Check Cloudflare before trying again.';
const DNS_SYNC_PROGRESS = 'DNS update in progress…';
const CONFIG_SAVE_PROGRESS = 'Finish editing and wait for the Cloudflare settings to save before updating DNS.';
const CONFIG_SAVE_ERROR =
    'A Cloudflare setting update could not be confirmed. Retry or reload these settings before updating DNS.';
const MAX_DDNS_INTERVAL_SECONDS = 2_147_483;
const INTERVAL_ERROR = 'Enter a whole number of seconds from 60 to 2,147,483. The saved interval was kept.';
const CLOUDFLARE_CONFIG_KEYS = [
    'cloudflareDdnsEnabled',
    'cloudflareDdnsApiToken',
    'cloudflareDdnsRecord',
    'cloudflareDdnsProxied',
    'cloudflareDdnsIntervalSeconds'
] as const satisfies readonly ConfigKey[];

type CloudflareDdnsSyncOutcome =
    | { kind: 'resolved'; result: CloudflareDdnsSyncResult }
    | { kind: 'unconfirmed' };

interface CloudflareDdnsSyncTask {
    promise: Promise<CloudflareDdnsSyncOutcome>;
    acknowledged: boolean;
    isSettled: () => boolean;
}

// Manual sync can outlive either the walkthrough or Settings route. Keep one loaded-renderer task
// until a mounted field applies its sanitized outcome, so remounting cannot admit a duplicate DNS
// mutation or lose the result that explains what happened.
let activeCloudflareDdnsSyncTask: CloudflareDdnsSyncTask | null = null;

const acquireCloudflareDdnsSyncTask = (): CloudflareDdnsSyncTask => {
    if (activeCloudflareDdnsSyncTask) return activeCloudflareDdnsSyncTask;

    let settled = false;
    const outcome = Promise.resolve()
        .then(() => adminContractClient.syncCloudflareDdns())
        .then(
            result => ({ kind: 'resolved', result } as const),
            () => ({ kind: 'unconfirmed' } as const)
        );
    const task: CloudflareDdnsSyncTask = {
        acknowledged: false,
        isSettled: () => settled,
        promise: outcome.then(result => {
            settled = true;
            return result;
        })
    };
    activeCloudflareDdnsSyncTask = task;
    return task;
};

/**
 * Cloudflare dynamic DNS — for a home/dynamic-IP server on a custom domain.
 * Keeps a subdomain's A record pointed at the server's current public IP via the
 * Cloudflare API. The bbd `cloudflare-ddns` service does the actual syncing; this just
 * persists its config (flat camelCase keys) and exposes a manual "update now".
 */
export const CloudflareDdnsField = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const enabled: boolean = (useAppSelector(s => s.config.cloudflareDdnsEnabled) ?? false);
    const apiToken: string = (useAppSelector(s => s.config.cloudflareDdnsApiToken) ?? '');
    const record: string = (useAppSelector(s => s.config.cloudflareDdnsRecord) ?? '');
    const proxied: boolean = (useAppSelector(s => s.config.cloudflareDdnsProxied) ?? false);
    const interval: number = (useAppSelector(s => s.config.cloudflareDdnsIntervalSeconds) ?? 300);
    const configMutations = useAppSelector(s => s.configMutations);
    const configSavePending = CLOUDFLARE_CONFIG_KEYS.some(
        key => configMutations[key]?.status === 'pending'
    );
    const configSaveFailed = CLOUDFLARE_CONFIG_KEYS.some(
        key => configMutations[key]?.status === 'failed'
    );
    // Each control is disabled while its own setting saves.
    const saving = (key: ConfigKey): boolean => configMutations[key]?.status === 'pending';
    const rememberFocus = useSaveFocusReturn(configSavePending);
    const inheritedSyncTask = activeCloudflareDdnsSyncTask;

    const [token, setToken] = useState(apiToken);
    const [rec, setRec] = useState(record);
    const [intervalInput, setIntervalInput] = useState(String(interval));
    const [intervalError, setIntervalError] = useState('');
    const [publicIp, setPublicIp] = useState<string | null>(null);
    const [publicIpLoading, setPublicIpLoading] = useState(true);
    const [syncing, setSyncing] = useState(inheritedSyncTask !== null);
    const [syncMessage, setSyncMessage] = useState<string | null>(
        inheritedSyncTask ? DNS_SYNC_PROGRESS : null
    );
    const [recordError, setRecordError] = useState('');
    const recordRef = useRef<HTMLInputElement>(null);
    const cloudflareRegionRef = useRef<HTMLDivElement | null>(null);
    const publicIpVersion = useRef(0);
    const syncPredatesPublicIpReadRef = useRef(false);
    const syncTaskRef = useRef<CloudflareDdnsSyncTask | null>(inheritedSyncTask);
    const syncMountedRef = useRef(false);
    const configSaveAdmittedRef = useRef(false);
    const enabledHelpId = useId();
    const proxiedHelpId = useId();

    useEffect(() => { setToken(apiToken); }, [apiToken]);
    useEffect(() => { setIntervalInput(String(interval)); }, [interval]);
    useEffect(() => {
        setRec(record);
        if (record.trim().length > 0) setRecordError('');
    }, [record]);
    useEffect(() => {
        let active = true;
        const syncTaskAtReadAdmission = syncTaskRef.current ?? activeCloudflareDdnsSyncTask;
        if (syncTaskAtReadAdmission) syncTaskRef.current = syncTaskAtReadAdmission;
        syncPredatesPublicIpReadRef.current = syncTaskAtReadAdmission?.isSettled() ?? false;
        const version = ++publicIpVersion.current;
        setPublicIpLoading(true);
        adminContractClient.getPublicIp()
            .then(result => {
                if (active && version === publicIpVersion.current) setPublicIp(result.ip);
            })
            .catch(() => {
                if (active && version === publicIpVersion.current) setPublicIp(null);
            })
            .finally(() => {
                if (active) setPublicIpLoading(false);
            });
        return () => { active = false; };
    }, []);

    const observeSyncTask = React.useCallback((task: CloudflareDdnsSyncTask): void => {
        setSyncing(true);
        setSyncMessage(DNS_SYNC_PROGRESS);
        void task.promise.then(outcome => {
            if (!syncMountedRef.current || syncTaskRef.current !== task) return;

            syncTaskRef.current = null;
            setSyncing(false);
            const shouldAnnounce = !task.acknowledged;
            if (shouldAnnounce) {
                task.acknowledged = true;
                if (activeCloudflareDdnsSyncTask === task) activeCloudflareDdnsSyncTask = null;
            }

            if (outcome.kind === 'unconfirmed') {
                setSyncMessage(DNS_SYNC_UNCONFIRMED);
                if (shouldAnnounce) {
                    showErrorToast({ id: 'ddns', duration: 6000, description: DNS_SYNC_UNCONFIRMED });
                }
                return;
            }

            const result = outcome.result;
            if ('ip' in result && !syncPredatesPublicIpReadRef.current) {
                publicIpVersion.current += 1;
                setPublicIp(result.ip);
                setPublicIpLoading(false);
            }
            setSyncMessage(result.message);
            if (!shouldAnnounce) return;
            if (result.ok) {
                showSuccessToast({ id: 'ddns', duration: 5000, description: result.message });
            } else {
                showErrorToast({ id: 'ddns', duration: 6000, description: result.message });
            }
        });
    }, []);

    useEffect(() => {
        syncMountedRef.current = true;
        const task = syncTaskRef.current ?? activeCloudflareDdnsSyncTask;
        if (task) {
            syncTaskRef.current = task;
            observeSyncTask(task);
        }
        return () => {
            syncMountedRef.current = false;
        };
    }, [observeSyncTask]);

    const save = <K extends ConfigKey>(name: K, value: ConfigValueMap[K]): void => {
        rememberFocus();
        configSaveAdmittedRef.current = true;
        dispatch(setConfig(configItem(name, value)));
        // The listener publishes `pending` synchronously from this action. Retain this separate
        // same-turn fence until the current JavaScript stack unwinds so another handler cannot
        // start a sync from the render that predates that Redux update.
        queueMicrotask(() => {
            configSaveAdmittedRef.current = false;
        });
    };

    const hasUnsavedConfigDraft = token.trim().length > 0 ||
        rec.trim() !== record ||
        intervalInput !== String(interval);
    const configSaveInProgress = configSavePending ||
        hasUnsavedConfigDraft;
    const configBlocksSync = configSaveInProgress || configSaveFailed;

    const syncNow = (): void => {
        if (syncTaskRef.current || activeCloudflareDdnsSyncTask) return;
        if (rec.trim().length === 0) {
            const message = 'Enter the Cloudflare subdomain to update.';
            setRecordError(message);
            recordRef.current?.focus();
            return;
        }
        if (configSaveAdmittedRef.current || configSaveInProgress) {
            return;
        }
        if (configSaveFailed) return;

        const task = acquireCloudflareDdnsSyncTask();
        syncPredatesPublicIpReadRef.current = false;
        syncTaskRef.current = task;
        cloudflareRegionRef.current?.focus({ preventScroll: true });
        observeSyncTask(task);
    };

    return (
        <Box
            ref={cloudflareRegionRef}
            role='region'
            aria-label='Cloudflare DDNS status and settings'
            aria-busy={publicIpLoading || syncing || configSavePending}
            tabIndex={-1}
        >
            <Switch
                checked={enabled}
                disabled={saving('cloudflareDdnsEnabled')}
                onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('cloudflareDdnsEnabled', e.target.checked)}
                label='Keep a Cloudflare DNS record pointed at this server'
                aria-describedby={enabledHelpId}
            />
            <Text id={enabledHelpId} fz='xs' c='dimmed' mt={4}>
                For a home / dynamic-IP server on a custom domain. Gator updates your subdomain&apos;s
                <Code>A</Code> record to this server&apos;s current public IP.
            </Text>
            <Box role='status' aria-live='polite' aria-atomic={true}>
                <Text fz='xs' c='dimmed' mt={4}>
                    Current public IP: {publicIpLoading ? 'Checking…' : publicIp ?? 'Unavailable'}
                </Text>
                {syncMessage ? <Text fz='xs' c='dimmed' mt={4}>{syncMessage}</Text> : null}
                {!syncing && configSaveInProgress ? (
                    <Text fz='xs' c='dimmed' mt={4}>{CONFIG_SAVE_PROGRESS}</Text>
                ) : null}
            </Box>
            {configSaveFailed ? <Text role='alert' fz='xs' c='red.4' mt={4}>{CONFIG_SAVE_ERROR}</Text> : null}

            {enabled ? (
                <Box mt={12}>
                    <TextInput
                        id='cloudflare_ddns_api_token'
                        label='Cloudflare API token'
                        description='Stored tokens are never displayed. Leave this blank to keep the current token, or enter a replacement scoped to Zone · DNS · Edit.'
                        type='password'
                        maw='24em'
                        value={token}
                        disabled={saving('cloudflareDdnsApiToken')}
                        placeholder='Token scoped to Zone · DNS · Edit'
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => setToken(e.target.value)}
                        onBlur={() => {
                            const replacement = token.trim();
                            if (replacement.length > 0) save('cloudflareDdnsApiToken', replacement);
                        }}
                    />
                    <TextInput
                        ref={recordRef}
                        id='cloudflare_ddns_record'
                        label='Cloudflare subdomain'
                        description='The fully qualified hostname whose A record should point to this server, for example bb.example.com.'
                        error={recordError || undefined}
                        errorProps={{ role: 'alert' }}
                        mt={12}
                        maw='24em'
                        value={rec}
                        disabled={saving('cloudflareDdnsRecord')}
                        placeholder='bb.example.com'
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                            setRecordError('');
                            setRec(e.target.value);
                        }}
                        onBlur={() => {
                            const trimmed = rec.trim();
                            if (trimmed.length === 0) {
                                setRecordError('Enter the Cloudflare subdomain to update.');
                                return;
                            }
                            setRecordError('');
                            if (trimmed !== record || configMutations.cloudflareDdnsRecord?.status === 'failed') {
                                save('cloudflareDdnsRecord', trimmed);
                            }
                        }}
                    />

                    <Group mt={12} align='flex-end'>
                        <TextInput
                            label='Check every (seconds)'
                            type='number'
                            maw='11em'
                            min={60}
                            max={MAX_DDNS_INTERVAL_SECONDS}
                            step={1}
                            value={intervalInput}
                            disabled={saving('cloudflareDdnsIntervalSeconds')}
                            error={intervalError || undefined}
                            errorProps={{ role: 'alert' }}
                            onChange={event => {
                                setIntervalError('');
                                setIntervalInput(event.currentTarget.value);
                            }}
                            onKeyDown={event => {
                                if (event.key === 'Enter') event.currentTarget.blur();
                            }}
                            onBlur={() => {
                                // Save once, when the box is left. An empty or out-of-range entry is
                                // refused (never replaced by a default or clamped) and the saved
                                // interval comes back.
                                const text = intervalInput.trim();
                                const parsed = Number(text);
                                if (
                                    text === '' ||
                                    !Number.isSafeInteger(parsed) ||
                                    parsed < 60 ||
                                    parsed > MAX_DDNS_INTERVAL_SECONDS
                                ) {
                                    setIntervalInput(String(interval));
                                    setIntervalError(INTERVAL_ERROR);
                                    return;
                                }
                                setIntervalError('');
                                setIntervalInput(String(parsed));
                                if (
                                    parsed !== interval ||
                                    configMutations.cloudflareDdnsIntervalSeconds?.status === 'failed'
                                ) {
                                    save('cloudflareDdnsIntervalSeconds', parsed);
                                }
                            }}
                        />
                        <Switch
                            mb={8}
                            checked={proxied}
                            disabled={saving('cloudflareDdnsProxied')}
                            onChange={(e: React.ChangeEvent<HTMLInputElement>) => save('cloudflareDdnsProxied', e.target.checked)}
                            label='Proxy through Cloudflare'
                            aria-describedby={proxiedHelpId}
                        />
                    </Group>
                    <Text id={proxiedHelpId} fz='xs' c='dimmed' mt={4}>
                        Leave the proxy off (DNS-only) so clients reach the server directly on its port —
                        Cloudflare&apos;s proxy can&apos;t forward arbitrary ports.
                    </Text>

                    <Button
                        type='button'
                        mt={16}
                        variant='default'
                        loading={syncing}
                        disabled={syncing || configBlocksSync}
                        onClick={syncNow}
                    >
                        Update DNS now
                    </Button>
                </Box>
            ) : null}
        </Box>
    );
};
