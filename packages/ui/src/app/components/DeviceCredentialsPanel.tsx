import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
    Badge,
    Box,
    Button,
    Code,
    Divider,
    Group,
    Stack,
    Table,
    Text,
    TextInput,
} from '@mantine/core';
import type {
    DeviceCredentialSummary,
    IssueDeviceCredentialResult,
} from '@bluebubbles/admin-contract';
import {
    getDeviceCredentials,
    issueDeviceCredential,
    revokeDeviceCredential,
} from '../utils/IpcUtils';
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

const startCredentialIssue = (name: string): Promise<IssueDeviceCredentialResult> => {
    if (credentialIssueRequest !== null) return credentialIssueRequest;
    const request = issueDeviceCredential(name);
    credentialIssueRequest = request;
    void request.then(
        result => {
            retainedIssuedToken = result.token;
            if (credentialIssueRequest === request) credentialIssueRequest = null;
        },
        () => {
            if (credentialIssueRequest === request) credentialIssueRequest = null;
        },
    );
    return request;
};

export const DeviceCredentialsPanel = (): React.JSX.Element => {
    const mounted = useRef(false);
    const [credentials, setCredentials] = useState<DeviceCredentialSummary[]>([]);
    const [name, setName] = useState('My phone');
    const [issuedToken, setIssuedToken] = useState<string | null>(() => retainedIssuedToken);
    const [pending, setPending] = useState(false);

    const refresh = useCallback(async (showError = true): Promise<void> => {
        try {
            const nextCredentials = await getDeviceCredentials();
            if (mounted.current) setCredentials(nextCredentials);
        } catch {
            if (showError && mounted.current) {
                showErrorToast({ id: 'device-credentials', description: LOAD_ERROR });
            }
        }
    }, []);

    useEffect(() => {
        mounted.current = true;
        void refresh(false);
        const outstandingIssue = credentialIssueRequest;
        if (outstandingIssue !== null) {
            setPending(true);
            void outstandingIssue.then(
                result => {
                    if (!mounted.current) return;
                    setIssuedToken(result.token);
                    setPending(false);
                    void refresh(false);
                },
                () => {
                    if (!mounted.current) return;
                    setPending(false);
                    void refresh(false);
                    showErrorToast({ id: 'device-credentials', description: ISSUE_ERROR });
                },
            );
        }
        return () => {
            mounted.current = false;
        };
    }, [refresh]);

    const issue = async (): Promise<void> => {
        if (
            pending ||
            credentialIssueRequest !== null ||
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
            await refresh(false);
            if (mounted.current) {
                showSuccessToast({
                    id: 'device-credentials',
                    description: 'Created a revocable credential. Copy it now; it cannot be shown again.'
                });
            }
        } catch {
            await refresh(false);
            if (mounted.current) {
                showErrorToast({ id: 'device-credentials', description: ISSUE_ERROR });
            }
        } finally {
            if (mounted.current) setPending(false);
        }
    };

    const revoke = async (credential: DeviceCredentialSummary): Promise<void> => {
        if (pending || credential.revokedAt !== null) return;
        setPending(true);
        try {
            const result = await revokeDeviceCredential(credential.id);
            await refresh(false);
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
            <Divider orientation='horizontal' />
            <Text c='dimmed'>
                Create a separate, revocable sign-in for each phone. It permits normal client features but not
                server settings, webhooks, logs, or other administrator actions. Use it only with a client version
                that supports scoped device credentials; older clients still need the shared password.
            </Text>
            <Group align='end'>
                <TextInput
                    label='Device name'
                    value={name}
                    maxLength={256}
                    disabled={pending}
                    onChange={event => setName(event.currentTarget.value)}
                />
                <Button
                    type='button'
                    disabled={pending || issuedToken !== null || name.trim().length === 0}
                    onClick={() => void issue()}
                >
                    Create Credential
                </Button>
                <Button type='button' variant='default' disabled={pending} onClick={() => void refresh()}>
                    Refresh
                </Button>
            </Group>

            {issuedToken !== null ? (
                <Box role='status' aria-live='polite'>
                    <Text fw={600}>Copy this credential now</Text>
                    <Text size='sm' c='dimmed'>
                        Gator stores only a one-way verifier, so this value cannot be recovered after you dismiss it.
                    </Text>
                    <Code block style={{ wordBreak: 'break-all', marginTop: 8 }}>{issuedToken}</Code>
                    <Group mt='sm'>
                        <Button type='button' onClick={() => void copyToClipboard(issuedToken)}>
                            Copy Credential
                        </Button>
                        <Button
                            type='button'
                            variant='default'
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

            {credentials.length === 0 ? (
                <Text>You have not created any paired-client credentials yet.</Text>
            ) : (
                <TableScrollRegion label='Paired client credentials table'>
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
                                        <Badge color={credential.revokedAt === null ? 'green' : 'gray'}>
                                            {credential.revokedAt === null ? 'Active' : 'Revoked'}
                                        </Badge>
                                    </Table.Td>
                                    <Table.Td>
                                        <Button
                                            type='button'
                                            color='red'
                                            variant='light'
                                            size='xs'
                                            disabled={pending || credential.revokedAt !== null}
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
            )}
        </Stack>
    );
};
