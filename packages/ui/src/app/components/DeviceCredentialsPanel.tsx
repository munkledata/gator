import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Badge, Box, Button, Code, Divider, Group, Stack, Table, Text, TextInput } from '@mantine/core';
import type {
    DeviceCredentialSummary,
    IssueDeviceCredentialResult,
    RevokeDeviceCredentialResult
} from '@bluebubbles/admin-contract';
import { getDeviceCredentials, issueDeviceCredential, revokeDeviceCredential } from '../utils/IpcUtils';
import { copyToClipboard } from '../utils/GenericUtils';
import { showErrorToast, showSuccessToast } from '../utils/ToastUtils';
import { TableScrollRegion } from './TableScrollRegion';
import { SectionTitle } from './PageHeading';

const LOAD_ERROR = 'Failed to load paired-client credentials.';
const ISSUE_ERROR =
    'Credential creation could not be confirmed. Revoke any unexpected Never-used entry before trying again.';
const REVOKE_ERROR = 'Failed to revoke the paired-client credential.';

// Retain the one-time bearer until the operator explicitly dismisses it. Otherwise navigating away
// while issuance is in flight could make the unrecoverable value disappear as the route unmounts.
let credentialIssueRequest: Promise<IssueDeviceCredentialResult> | null = null;
let retainedIssuedToken: string | null = null;
let credentialRevokeRequest: {
    credential: DeviceCredentialSummary;
    request: Promise<RevokeDeviceCredentialResult>;
} | null = null;
let credentialMutationGeneration = 0;

const startCredentialIssue = (name: string): Promise<IssueDeviceCredentialResult> => {
    if (credentialIssueRequest !== null) return credentialIssueRequest;
    const request = issueDeviceCredential(name);
    credentialIssueRequest = request;
    void request.then(
        result => {
            retainedIssuedToken = result.token;
            credentialMutationGeneration += 1;
            if (credentialIssueRequest === request) credentialIssueRequest = null;
        },
        () => {
            if (credentialIssueRequest === request) credentialIssueRequest = null;
        }
    );
    return request;
};

const startCredentialRevoke = (credential: DeviceCredentialSummary): Promise<RevokeDeviceCredentialResult> => {
    const request = revokeDeviceCredential(credential.id);
    credentialRevokeRequest = { credential, request };
    void request.then(
        () => {
            credentialMutationGeneration += 1;
            if (credentialRevokeRequest?.request === request) credentialRevokeRequest = null;
        },
        () => {
            if (credentialRevokeRequest?.request === request) credentialRevokeRequest = null;
        }
    );
    return request;
};

export const DeviceCredentialsPanel = (): React.JSX.Element => {
    const mounted = useRef(false);
    const refreshGeneration = useRef(0);
    const [credentials, setCredentials] = useState<DeviceCredentialSummary[] | null>(null);
    const [loading, setLoading] = useState(true);
    const [loadFailed, setLoadFailed] = useState(false);
    // A confirmed mutation remains visible even if its follow-up inventory read fails.
    const [confirmedRevocations, setConfirmedRevocations] = useState<ReadonlySet<string>>(new Set());
    const [name, setName] = useState('My phone');
    const [issuedToken, setIssuedToken] = useState<string | null>(() => retainedIssuedToken);
    const [pending, setPending] = useState(false);

    const refresh = useCallback(async (): Promise<void> => {
        if (!mounted.current) return;
        const generation = ++refreshGeneration.current;
        const mutationGeneration = credentialMutationGeneration;
        const current = (): boolean =>
            mounted.current &&
            generation === refreshGeneration.current &&
            mutationGeneration === credentialMutationGeneration;
        setLoading(true);
        setLoadFailed(false);
        try {
            const nextCredentials = await getDeviceCredentials();
            if (current()) setCredentials(nextCredentials);
        } catch {
            if (current()) setLoadFailed(true);
        } finally {
            if (current()) setLoading(false);
        }
    }, []);

    useEffect(() => {
        mounted.current = true;
        void refresh();
        const outstandingIssue = credentialIssueRequest;
        if (outstandingIssue !== null) {
            setPending(true);
            void outstandingIssue.then(
                result => {
                    if (!mounted.current) return;
                    setIssuedToken(result.token);
                    setCredentials(previous => [
                        ...(previous ?? []).filter(item => item.id !== result.credential.id),
                        result.credential
                    ]);
                    setPending(false);
                    void refresh();
                },
                () => {
                    if (!mounted.current) return;
                    setPending(false);
                    void refresh();
                    showErrorToast({ id: 'device-credentials', description: ISSUE_ERROR });
                }
            );
        }
        const outstandingRevoke = credentialRevokeRequest;
        if (outstandingRevoke !== null) {
            setPending(true);
            void outstandingRevoke.request
                .then(
                    () => {
                        if (!mounted.current) return;
                        const credential = outstandingRevoke.credential;
                        setCredentials(previous => [
                            ...(previous ?? []).filter(item => item.id !== credential.id),
                            credential
                        ]);
                        setConfirmedRevocations(previous => new Set([...previous, credential.id]));
                    },
                    () => {
                        if (mounted.current) showErrorToast({ id: 'device-credentials', description: REVOKE_ERROR });
                    }
                )
                .finally(() => {
                    if (!mounted.current) return;
                    setPending(false);
                    void refresh();
                });
        }
        return () => {
            mounted.current = false;
            refreshGeneration.current += 1;
        };
    }, [refresh]);

    const issue = async (): Promise<void> => {
        if (
            pending ||
            credentialIssueRequest !== null ||
            credentialRevokeRequest !== null ||
            retainedIssuedToken !== null ||
            name.trim().length === 0
        ) {
            return;
        }
        setPending(true);
        try {
            const result = await startCredentialIssue(name.trim());
            if (!mounted.current) return;
            setIssuedToken(result.token);
            setCredentials(previous => [
                ...(previous ?? []).filter(item => item.id !== result.credential.id),
                result.credential
            ]);
            await refresh();
            if (mounted.current) {
                showSuccessToast({
                    id: 'device-credentials',
                    description: 'Created a revocable credential. Copy it now; it cannot be shown again.'
                });
            }
        } catch {
            await refresh();
            if (mounted.current) {
                showErrorToast({ id: 'device-credentials', description: ISSUE_ERROR });
            }
        } finally {
            if (mounted.current) setPending(false);
        }
    };

    const revoke = async (credential: DeviceCredentialSummary): Promise<void> => {
        if (
            pending ||
            credentialRevokeRequest !== null ||
            credential.revokedAt !== null ||
            confirmedRevocations.has(credential.id)
        )
            return;
        setPending(true);
        try {
            const result = await startCredentialRevoke(credential);
            if (!mounted.current) return;
            setConfirmedRevocations(previous => new Set([...previous, credential.id]));
            await refresh();
            if (mounted.current) {
                showSuccessToast({
                    id: 'device-credentials',
                    description: result.deviceRemoved
                        ? 'Credential revoked and its push registration removed.'
                        : 'Credential revoked. Its stale push row will remain suppressed.'
                });
            }
        } catch {
            if (mounted.current) {
                showErrorToast({ id: 'device-credentials', description: REVOKE_ERROR });
            }
        } finally {
            if (mounted.current) setPending(false);
        }
    };

    return (
        <Stack p={20}>
            <SectionTitle>Paired Client Credentials</SectionTitle>
            <Divider orientation="horizontal" />
            <Text c="dimmed">
                Create a separate, revocable sign-in for each phone. It permits normal client features but not server
                settings, webhooks, logs, or other administrator actions. Use it only with a client version that
                supports scoped device credentials; older clients still need the shared password.
            </Text>
            <Group align="end">
                <TextInput
                    label="Device name"
                    value={name}
                    maxLength={256}
                    disabled={pending}
                    onChange={event => setName(event.currentTarget.value)}
                />
                <Button
                    type="button"
                    disabled={pending || issuedToken !== null || name.trim().length === 0}
                    onClick={() => void issue()}
                >
                    Create Credential
                </Button>
                <Button type="button" variant="default" disabled={pending} onClick={() => void refresh()}>
                    Refresh
                </Button>
            </Group>

            {issuedToken !== null ? (
                <Box role="status" aria-live="polite">
                    <Text fw={600}>Copy this credential now</Text>
                    <Text size="sm" c="dimmed">
                        Gator stores only a one-way verifier, so this value cannot be recovered after you dismiss it.
                    </Text>
                    <Code block style={{ wordBreak: 'break-all', marginTop: 8 }}>
                        {issuedToken}
                    </Code>
                    <Group mt="sm">
                        <Button type="button" onClick={() => void copyToClipboard(issuedToken)}>
                            Copy Credential
                        </Button>
                        <Button
                            type="button"
                            variant="default"
                            onClick={() => {
                                retainedIssuedToken = null;
                                setIssuedToken(null);
                            }}
                        >
                            Dismiss
                        </Button>
                    </Group>
                </Box>
            ) : null}

            {loading ? <Text role="status">Loading paired-client credentials…</Text> : null}
            {loadFailed ? (
                <Box role="alert">
                    <Text>
                        {LOAD_ERROR}{' '}
                        {credentials !== null ? 'Showing the last known inventory.' : 'The inventory is unavailable.'}
                    </Text>
                    <Button type="button" variant="default" disabled={pending} onClick={() => void refresh()}>
                        Retry loading credentials
                    </Button>
                </Box>
            ) : null}
            {credentials?.length === 0 && !loadFailed && !loading ? (
                <Text>You have not created any paired-client credentials yet.</Text>
            ) : null}
            {credentials !== null && credentials.length > 0 ? (
                <TableScrollRegion label="Paired client credentials table">
                    <Table>
                        <Table.Caption>Locally approved, revocable client credentials</Table.Caption>
                        <Table.Thead>
                            <Table.Tr>
                                <Table.Th>Name</Table.Th>
                                <Table.Th>Device ID</Table.Th>
                                <Table.Th>Access</Table.Th>
                                <Table.Th>Last used</Table.Th>
                                <Table.Th>Status</Table.Th>
                                <Table.Th>Action</Table.Th>
                            </Table.Tr>
                        </Table.Thead>
                        <Table.Tbody>
                            {credentials.map(credential => (
                                <Table.Tr key={credential.id}>
                                    <Table.Td>{credential.name}</Table.Td>
                                    <Table.Td style={{ wordBreak: 'break-all' }}>{credential.deviceId}</Table.Td>
                                    <Table.Td>{credential.scopes.join(', ')}</Table.Td>
                                    <Table.Td>
                                        {credential.lastUsedAt === null
                                            ? 'Never'
                                            : new Date(credential.lastUsedAt).toLocaleString()}
                                    </Table.Td>
                                    <Table.Td>
                                        <Badge
                                            color={
                                                credential.revokedAt === null &&
                                                !confirmedRevocations.has(credential.id)
                                                    ? 'green'
                                                    : 'gray'
                                            }
                                        >
                                            {credential.revokedAt === null && !confirmedRevocations.has(credential.id)
                                                ? 'Active'
                                                : 'Revoked'}
                                        </Badge>
                                    </Table.Td>
                                    <Table.Td>
                                        <Button
                                            type="button"
                                            color="red"
                                            variant="light"
                                            size="xs"
                                            disabled={
                                                pending ||
                                                credential.revokedAt !== null ||
                                                confirmedRevocations.has(credential.id)
                                            }
                                            onClick={() => void revoke(credential)}
                                        >
                                            Revoke
                                        </Button>
                                    </Table.Td>
                                </Table.Tr>
                            ))}
                        </Table.Tbody>
                    </Table>
                </TableScrollRegion>
            ) : null}
        </Stack>
    );
};
