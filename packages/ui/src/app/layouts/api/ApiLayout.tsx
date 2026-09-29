import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ActionIcon, Box, Button, Divider, Flex, Loader, Menu, Paper, Popover, Stack, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { AiOutlineInfoCircle, AiOutlinePlus, BsChevronDown } from 'app/components/UiIcon';
import { ConfirmationDialog } from '../../components/modals/ConfirmationDialog';
import { AddWebhookDialog } from '../../components/modals/AddWebhookDialog';
import { WebhooksTable } from '../../components/tables/WebhooksTable';
import { PageTitle, SectionTitle } from '../../components/PageHeading';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { useFocusReturn } from '../../hooks/UseFocusReturn';
import { remove, replaceAll, upsert } from '../../slices/WebhooksSlice';
import { showSuccessToast } from '../../utils/ToastUtils';
import { apiClient, isAdminRouteBridgeAvailable } from '../../../lib/apiClient';
import { DARK_SEMANTIC_COLORS } from '../../../theme';
import {
    createWebhook,
    deleteWebhook,
    listWebhooks,
    updateWebhook,
    type CreateWebhookInput,
    type UpdateWebhookInput,
    type WebhookItem
} from '../../utils/WebhooksApi';

interface OwnDataRecord {
    value: object;
    descriptors: PropertyDescriptorMap;
}

export const API_READ_VISIBLE_TIMEOUT_MS = 4_000;
const API_READ_VISIBLE_TIMEOUT = new Error('API read visible timeout');

/** Release read-only UI state without retrying or pretending the physical request was cancelled. */
const withApiReadVisibleTimeout = async <T,>(request: Promise<T>): Promise<T> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            request,
            new Promise<never>((_resolve, reject) => {
                timeoutId = setTimeout(() => reject(API_READ_VISIBLE_TIMEOUT), API_READ_VISIBLE_TIMEOUT_MS);
            })
        ]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

/** Inspect one plain object without invoking any of its properties or reflecting rejected values. */
const ownDataRecord = (value: unknown): OwnDataRecord | null => {
    try {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null) return null;
        const descriptors = Object.getOwnPropertyDescriptors(value);
        Object.setPrototypeOf(descriptors, null);
        for (const key of Reflect.ownKeys(descriptors)) {
            const descriptor = Object.getOwnPropertyDescriptor(descriptors, key)?.value;
            if (!descriptor || !Object.hasOwn(descriptor, 'value')) return null;
        }
        // JSON.stringify invokes callable `toJSON` properties. Reject that escape hatch without
        // reading it, including a polluted Object.prototype inherited by an otherwise plain record.
        if (
            typeof descriptors.toJSON?.value === 'function' ||
            (prototype === Object.prototype && Object.getOwnPropertyDescriptor(Object.prototype, 'toJSON'))
        )
            return null;
        return { value, descriptors };
    } catch {
        return null;
    }
};

/** Admit only the bounded OpenAPI root shape needed before serializing the downloaded document. */
const admittedOpenApiDocument = (value: unknown): object | null => {
    const root = ownDataRecord(value);
    if (!root) return null;
    const openapi = root.descriptors.openapi;
    const info = root.descriptors.info;
    const paths = root.descriptors.paths;
    if (
        !openapi?.enumerable ||
        openapi.value !== '3.0.3' ||
        !info?.enumerable ||
        !paths?.enumerable ||
        !ownDataRecord(info.value) ||
        !ownDataRecord(paths.value)
    )
        return null;
    return root.value;
};

export const ApiLayout = (): React.JSX.Element => {
    const desktopBridgeAvailable = isAdminRouteBridgeAvailable();
    const dispatch = useAppDispatch();
    const webhooks = useAppSelector(state => state.webhookStore.webhooks);
    const dialogRef = useRef<HTMLElement | null>(null);
    const confirmationRef = useRef<HTMLElement | null>(null);
    const manageButtonRef = useRef<HTMLButtonElement | null>(null);
    const webhooksRegionRef = useRef<HTMLDivElement | null>(null);
    const loadErrorRef = useRef<HTMLParagraphElement | null>(null);
    const docsRegionRef = useRef<HTMLDivElement | null>(null);
    const docsErrorRef = useRef<HTMLParagraphElement | null>(null);
    const loadGenerationRef = useRef(0);
    const manualFailureFocusGenerationRef = useRef<number | null>(null);
    const [dialogOpen, setDialogOpen] = useDisclosure();
    const [editingWebhook, setEditingWebhook] = useState<WebhookItem | null>(null);
    const [pendingDelete, setPendingDelete] = useState<WebhookItem | null>(null);
    const [deletingId, setDeletingId] = useState<string | null>(null);
    const [isLoading, setIsLoading] = useState(true);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [docsLoading, setDocsLoading] = useState(false);
    const [docsError, setDocsError] = useState<string | null>(null);
    const webhooksHeadingId = useId();
    const webhooksBusy = isLoading || deletingId !== null;
    const dialogFocus = useFocusReturn(manageButtonRef);
    const deleteFocus = useFocusReturn(manageButtonRef);

    const openWebhookDialog = (webhook: WebhookItem | null): void => {
        dialogFocus.captureFocus();
        setEditingWebhook(webhook);
        setDialogOpen.open();
    };

    const closeWebhookDialog = (): void => {
        setDialogOpen.close();
        setEditingWebhook(null);
    };

    const openDeleteConfirmation = (webhook: WebhookItem): void => {
        deleteFocus.captureFocus();
        setPendingDelete(webhook);
    };

    const load = useCallback(
        async (manual = false): Promise<void> => {
            const generation = ++loadGenerationRef.current;
            manualFailureFocusGenerationRef.current = manual ? generation : null;
            if (manual) webhooksRegionRef.current?.focus({ preventScroll: true });
            setIsLoading(true);
            setLoadError(null);
            try {
                const result = await withApiReadVisibleTimeout(listWebhooks());
                if (loadGenerationRef.current !== generation) return;
                dispatch(replaceAll(result));
                manualFailureFocusGenerationRef.current = null;
            } catch {
                if (loadGenerationRef.current !== generation) return;
                setLoadError('Webhooks could not be loaded. Please try again.');
            } finally {
                if (loadGenerationRef.current === generation) setIsLoading(false);
            }
        },
        [dispatch]
    );

    useEffect(() => {
        if (!desktopBridgeAvailable) return;
        void load();
        return () => {
            loadGenerationRef.current += 1;
            manualFailureFocusGenerationRef.current = null;
        };
    }, [desktopBridgeAvailable, load]);

    useEffect(() => {
        if (isLoading || !loadError || manualFailureFocusGenerationRef.current !== loadGenerationRef.current) {
            return;
        }
        manualFailureFocusGenerationRef.current = null;
        loadErrorRef.current?.focus({ preventScroll: true });
    }, [isLoading, loadError]);

    useEffect(() => {
        if (docsLoading || !docsError) return;
        docsErrorRef.current?.focus({ preventScroll: true });
    }, [docsLoading, docsError]);

    if (!desktopBridgeAvailable) {
        return (
            <Box p={12} style={{ borderRadius: 10 }}>
                <Stack p={20}>
                    <PageTitle>API &amp; Webhooks</PageTitle>
                    <Divider orientation="horizontal" />
                    <Text>
                        API documentation and webhook administration are available only in the Gator desktop app on the
                        server Mac. Remote browsers and clients cannot list, create, update, or delete webhooks. Stored
                        signing secrets are never retrievable; the desktop app shows only whether one is configured.
                        Open Gator on the Mac to manage these integrations.
                    </Text>
                </Stack>
            </Box>
        );
    }

    const onCreate = async (input: CreateWebhookInput): Promise<void> => {
        try {
            const created = await createWebhook(input);
            dispatch(upsert(created));
            showSuccessToast({ id: 'webhooks', description: 'Successfully created webhook!' });
        } catch {
            throw new Error('The server did not accept the request. Please try again.');
        }
    };

    const onUpdate = async (id: string, input: UpdateWebhookInput): Promise<void> => {
        try {
            const updated = await updateWebhook(id, input);
            dispatch(upsert(updated));
            showSuccessToast({ id: 'webhooks', description: 'Successfully updated webhook!' });
        } catch {
            throw new Error('The server did not accept the request. Please try again.');
        }
    };

    const onDelete = async (id: string): Promise<void> => {
        setDeletingId(id);
        try {
            await deleteWebhook(id);
            dispatch(remove(id));
            showSuccessToast({ id: 'webhooks', description: 'Successfully deleted webhook!' });
        } finally {
            setDeletingId(null);
        }
    };

    const downloadOpenApi = async (): Promise<void> => {
        docsRegionRef.current?.focus({ preventScroll: true });
        setDocsLoading(true);
        setDocsError(null);
        let objectUrl: string | null = null;
        try {
            const response = await withApiReadVisibleTimeout(apiClient.requestJsonDocument('/api/v1/openapi.json'));
            const contract = admittedOpenApiDocument(response);
            if (!contract) throw new Error('invalid OpenAPI document');
            const serialized = JSON.stringify(contract, null, 2);
            if (typeof serialized !== 'string') throw new Error('invalid OpenAPI document');
            objectUrl = URL.createObjectURL(new Blob([`${serialized}\n`], { type: 'application/json' }));
            const link = document.createElement('a');
            link.href = objectUrl;
            link.download = 'gator-openapi.json';
            link.click();
        } catch {
            setDocsError('The local API document could not be downloaded. Please try again.');
        } finally {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            setDocsLoading(false);
        }
    };

    const emptyContent = (() => {
        if (isLoading) return <Loader role="status" aria-label="Loading webhooks" />;
        if (loadError) {
            return (
                <Stack align="center" gap="xs">
                    <Text ref={loadErrorRef} tabIndex={-1} role="alert" c={DARK_SEMANTIC_COLORS.error}>
                        {loadError}
                    </Text>
                    <Button type="button" variant="default" onClick={() => void load(true)}>
                        Retry loading webhooks
                    </Button>
                </Stack>
            );
        }
        if (webhooks.length === 0) return <Text>No webhooks are registered.</Text>;
        return null;
    })();

    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Flex direction="column">
                <Stack p={20}>
                    <Flex direction="row" justify="flex-start" align="center">
                        <PageTitle>API</PageTitle>
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon
                                    type="button"
                                    ml={8}
                                    variant="subtle"
                                    color="gray"
                                    aria-label="API information"
                                >
                                    <AiOutlineInfoCircle aria-hidden={true} />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        Learn how you can interact with the API to automate and orchestrate
                                        iMessage-related actions. Our REST API gives you access to the underlying
                                        iMessage API in a more succinct and easy to digest way. We also offer webhooks
                                        so you can receive callbacks from the server.
                                    </Text>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                    </Flex>
                    <Divider orientation="horizontal" />
                    <Text>
                        Gator offers a high-level REST API to interact with the server, as well as iMessage itself. With
                        the API, you'll be able to send messages, fetch messages, filter chats, and more! To see what
                        else you can do in the API, please see the documentation below:
                    </Text>
                    <Box style={{ flex: 1 }} />
                    <Paper
                        className="gator-card-surface"
                        ref={docsRegionRef}
                        withBorder
                        radius="md"
                        p="md"
                        maw={520}
                        role="region"
                        aria-label="Local API documentation"
                        aria-busy={docsLoading}
                        tabIndex={-1}
                    >
                        <Text fw={600} fz="lg">
                            Current local API contract
                        </Text>
                        <Text fz="sm" c="dimmed" my="xs">
                            Download the OpenAPI 3.0 document generated by this running server. It includes the registry
                            operations and reviewed binary, multipart, health, and OAuth routes, and is available only
                            inside this packaged local admin UI.
                        </Text>
                        <Button
                            type="button"
                            variant="default"
                            loading={docsLoading}
                            onClick={() => void downloadOpenApi()}
                        >
                            Download OpenAPI JSON
                        </Button>
                        {docsError ? (
                            <Text ref={docsErrorRef} role="alert" tabIndex={-1} c={DARK_SEMANTIC_COLORS.error} mt="xs">
                                {docsError}
                            </Text>
                        ) : null}
                    </Paper>
                </Stack>

                <Stack
                    ref={webhooksRegionRef}
                    tabIndex={-1}
                    p={20}
                    role="region"
                    aria-labelledby={webhooksHeadingId}
                    aria-busy={webhooksBusy}
                >
                    <Flex direction="row" justify="flex-start" align="center">
                        <SectionTitle id={webhooksHeadingId}>
                            Webhooks{!isLoading && !loadError ? ` (${webhooks.length})` : ''}
                        </SectionTitle>
                        <Popover withArrow>
                            <Popover.Target>
                                <ActionIcon
                                    type="button"
                                    ml={8}
                                    variant="subtle"
                                    color="gray"
                                    aria-label="Webhook information"
                                >
                                    <AiOutlineInfoCircle aria-hidden={true} />
                                </ActionIcon>
                            </Popover.Target>
                            <Popover.Dropdown>
                                <Text fw={600} mb="xs">
                                    Information
                                </Text>
                                <Box>
                                    <Text>
                                        Any webhooks registered here will receive a POST request whenever an iMessage
                                        event occurs. The body of the POST request will be a JSON payload containing the
                                        type of event and the event data.
                                    </Text>
                                </Box>
                            </Popover.Dropdown>
                        </Popover>
                    </Flex>
                    <Divider orientation="horizontal" />
                    <Box style={{ flex: 1 }} />
                    <Box>
                        <Menu returnFocus={!dialogOpen}>
                            <Menu.Target>
                                <Button
                                    ref={manageButtonRef}
                                    type="button"
                                    variant="default"
                                    rightSection={<BsChevronDown aria-hidden={true} />}
                                    w="12em"
                                    disabled={webhooksBusy || Boolean(loadError)}
                                >
                                    Manage
                                </Button>
                            </Menu.Target>
                            <Menu.Dropdown>
                                <Menu.Item
                                    type="button"
                                    leftSection={<AiOutlinePlus aria-hidden={true} />}
                                    onClick={() => openWebhookDialog(null)}
                                >
                                    Add Webhook
                                </Menu.Item>
                            </Menu.Dropdown>
                        </Menu>
                    </Box>
                    <Box style={{ flex: 1 }} />

                    {emptyContent ? (
                        <Flex justify="center" mt={20}>
                            {emptyContent}
                        </Flex>
                    ) : null}
                    {deletingId ? <Text role="status">Deleting webhook…</Text> : null}
                    {!isLoading && !loadError && webhooks.length > 0 ? (
                        <WebhooksTable
                            webhooks={webhooks}
                            onEdit={
                                deletingId
                                    ? undefined
                                    : webhook => {
                                          openWebhookDialog(webhook);
                                      }
                            }
                            onDelete={deletingId ? undefined : openDeleteConfirmation}
                        />
                    ) : null}
                </Stack>
            </Flex>

            <ConfirmationDialog
                modalRef={confirmationRef}
                title="Delete webhook?"
                body={
                    pendingDelete
                        ? `Delete the webhook for ${pendingDelete.url}? It will stop receiving events immediately.`
                        : ''
                }
                acceptText="Delete"
                acceptError="The webhook could not be deleted. Please try again."
                isOpen={pendingDelete !== null}
                onClose={() => setPendingDelete(null)}
                onAccept={pendingDelete ? () => onDelete(pendingDelete.id) : undefined}
                onExitTransitionEnd={deleteFocus.restoreFocus}
            />

            <AddWebhookDialog
                modalRef={dialogRef}
                isOpen={dialogOpen}
                editingWebhook={editingWebhook}
                onCreate={onCreate}
                onUpdate={onUpdate}
                onClose={closeWebhookDialog}
                onExitTransitionEnd={dialogFocus.restoreFocus}
            />
        </Box>
    );
};
