import React, { useEffect, useRef, useState } from 'react';
import { Box, Button, Checkbox, Group, Modal, Radio, Text, TextInput } from '@mantine/core';
import { isPublicHttpsUrl } from '@bluebubbles/admin-contract';
import { webhookEventOptions } from '../../constants';
import { webhookEventValueToLabel } from '../../utils/GenericUtils';
import type {
    CreateWebhookInput,
    UpdateWebhookInput,
    WebhookItem
} from '../../utils/WebhooksApi';

type FocusableElement = HTMLElement;
type SecretMode = 'keep' | 'replace' | 'remove';
const WEBHOOK_SAVE_ERROR = 'The server did not accept the request. Please try again.';
const WEBHOOK_PUBLIC_HTTPS_ERROR = 'Enter a public HTTPS webhook URL.';

interface AddWebhookDialogProps {
    onCancel?: () => void;
    isOpen: boolean;
    modalRef: React.RefObject<FocusableElement | null>;
    onClose: () => void;
    onExitTransitionEnd?: () => void;
    editingWebhook?: WebhookItem | null;
    onCreate: (input: CreateWebhookInput) => Promise<void>;
    onUpdate: (id: string, input: UpdateWebhookInput) => Promise<void>;
}

export const AddWebhookDialog = ({
    onCancel,
    isOpen,
    modalRef,
    onClose,
    onExitTransitionEnd,
    editingWebhook = null,
    onCreate,
    onUpdate
}: AddWebhookDialogProps): React.JSX.Element => {
    const [url, setUrl] = useState('');
    const [selectedEvents, setSelectedEvents] = useState<string[]>(['*']);
    const [eventQuery, setEventQuery] = useState('');
    const [secretMode, setSecretMode] = useState<SecretMode>('keep');
    const [secret, setSecret] = useState('');
    const [urlError, setUrlError] = useState('');
    const [eventsError, setEventsError] = useState('');
    const [secretError, setSecretError] = useState('');
    const [submitError, setSubmitError] = useState('');
    const [isSubmitting, setIsSubmitting] = useState(false);
    const urlRef = useRef<HTMLInputElement>(null);
    const eventsRef = useRef<HTMLInputElement>(null);
    const secretRef = useRef<HTMLInputElement>(null);
    const submitErrorRef = useRef<HTMLParagraphElement>(null);
    const submissionOwnerRef = useRef<symbol | null>(null);
    const isEditing = editingWebhook !== null;

    useEffect(() => {
        if (!isOpen || submissionOwnerRef.current !== null) return;
        setUrl(editingWebhook?.url ?? '');
        setSelectedEvents(editingWebhook ? [...editingWebhook.events] : ['*']);
        setEventQuery('');
        setSecretMode('keep');
        // Signing material is intentionally never returned by the daemon, so edit mode always
        // starts blank and asks what to do instead of pretending to display the current value.
        setSecret('');
        setUrlError('');
        setEventsError('');
        setSecretError('');
        setSubmitError('');
        setIsSubmitting(false);
    }, [editingWebhook, isOpen]);

    const normalizedEventQuery = eventQuery.trim().toLocaleLowerCase();
    // A saved webhook can hold an event this menu does not offer: one removed because it never
    // reaches a webhook, or a name an outside tool saved. Show each as its own checked box, so it
    // stays saved unless the user unchecks it.
    const savedOnlyEventOptions = [...new Set(editingWebhook?.events ?? [])]
        .filter(value => !webhookEventOptions.some(option => option.value === value))
        .map(value => ({ label: webhookEventValueToLabel(value), value }));
    const visibleEventOptions = [...webhookEventOptions, ...savedOnlyEventOptions].filter(option =>
        selectedEvents.includes(option.value) || option.label.toLocaleLowerCase().includes(normalizedEventQuery)
    );

    const setEventSelected = (value: string, selected: boolean): void => {
        setEventsError('');
        setSubmitError('');
        setSelectedEvents(current => {
            if (selected) return current.includes(value) ? current : [...current, value];
            return current.filter(event => event !== value);
        });
    };

    useEffect(() => {
        if (submitError) submitErrorRef.current?.focus();
    }, [submitError]);

    const submit = async (): Promise<void> => {
        if (!isOpen || submissionOwnerRef.current !== null) return;
        const normalizedUrl = url.trim();
        if (!normalizedUrl) {
            setUrlError('Please enter a webhook URL!');
            urlRef.current?.focus();
            return;
        }
        if (!isPublicHttpsUrl(normalizedUrl)) {
            setUrlError(WEBHOOK_PUBLIC_HTTPS_ERROR);
            urlRef.current?.focus();
            return;
        }
        if (selectedEvents.length === 0) {
            setEventsError('Please select at least 1 event to subscribe to!');
            eventsRef.current?.focus();
            return;
        }
        if (isEditing && secretMode === 'replace' && secret.length === 0) {
            setSecretError('Please enter a replacement signing secret!');
            secretRef.current?.focus();
            return;
        }

        const owner = Symbol('webhook submission');
        submissionOwnerRef.current = owner;
        setIsSubmitting(true);
        setSubmitError('');
        try {
            if (editingWebhook) {
                const input: UpdateWebhookInput = {
                    url: normalizedUrl,
                    events: selectedEvents
                };
                if (secretMode === 'replace') input.secret = secret;
                else if (secretMode === 'remove') input.secret = null;
                await onUpdate(editingWebhook.id, input);
            } else {
                await onCreate({
                    url: normalizedUrl,
                    events: selectedEvents,
                    ...(secret ? { secret } : {})
                });
            }
            if (submissionOwnerRef.current === owner) onClose();
        } catch {
            if (submissionOwnerRef.current === owner) setSubmitError(WEBHOOK_SAVE_ERROR);
        } finally {
            if (submissionOwnerRef.current === owner) {
                submissionOwnerRef.current = null;
                setIsSubmitting(false);
            }
        }
    };

    return (
        <Modal
            opened={isOpen}
            onClose={() => {
                if (isOpen && submissionOwnerRef.current === null) onClose();
            }}
            onExitTransitionEnd={onExitTransitionEnd}
            returnFocus={onExitTransitionEnd === undefined}
            closeOnClickOutside={!isSubmitting}
            closeOnEscape={!isSubmitting}
            title={isEditing ? 'Edit Webhook' : 'Add a new Webhook'}
            withCloseButton={false}
        >
            <Box
                component="form"
                aria-label={isEditing ? 'Edit webhook' : 'Create webhook'}
                aria-busy={isSubmitting}
                onSubmit={event => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <Text>
                    Enter a public HTTPS URL to receive a POST request when a subscribed event occurs.
                </Text>
                <Box mt={20}>
                    <TextInput
                        ref={urlRef}
                        label="URL"
                        type="url"
                        value={url}
                        placeholder="https://example.com/webhook"
                        error={urlError || undefined}
                        errorProps={urlError ? { role: 'alert' } : undefined}
                        onChange={event => {
                            setUrlError('');
                            setSubmitError('');
                            setUrl(event.currentTarget.value);
                        }}
                    />
                </Box>
                <Box mt={20}>
                    <TextInput
                        ref={eventsRef}
                        label="Event Subscriptions"
                        size="md"
                        type="text"
                        placeholder="Search events"
                        value={eventQuery}
                        error={eventsError || undefined}
                        errorProps={eventsError ? { role: 'alert' } : undefined}
                        onKeyDown={event => {
                            // Match the former multi-select's empty-search Backspace behavior so
                            // keyboard users can remove the most recent choice without leaving the field.
                            if (event.key !== 'Backspace' || eventQuery.length > 0 || selectedEvents.length === 0) {
                                return;
                            }
                            event.preventDefault();
                            setEventsError('');
                            setSubmitError('');
                            setSelectedEvents(current => current.slice(0, -1));
                        }}
                        onChange={event => {
                            setEventQuery(event.currentTarget.value);
                            setEventsError('');
                            setSubmitError('');
                        }}
                    />
                    <Text size="xs" c="dimmed" mt="xs" aria-live="polite">
                        {selectedEvents.length} selected
                    </Text>
                    <Box
                        role="group"
                        aria-label="Event subscription choices"
                        mt="xs"
                        p="xs"
                        style={{
                            display: 'grid',
                            gap: 'var(--mantine-spacing-xs)',
                            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
                            maxHeight: 240,
                            overflowY: 'auto'
                        }}
                    >
                        {visibleEventOptions.length === 0 ? (
                            <Text size="sm" c="dimmed">No matching events.</Text>
                        ) : visibleEventOptions.map(option => (
                            <Checkbox
                                key={option.value}
                                label={option.label}
                                checked={selectedEvents.includes(option.value)}
                                onChange={event => setEventSelected(option.value, event.currentTarget.checked)}
                            />
                        ))}
                    </Box>
                </Box>

                {isEditing ? (
                    <Box mt={20}>
                        <Radio.Group
                            label="Signing secret"
                            description={editingWebhook.secretConfigured
                                ? 'A signing secret is configured. Its value is hidden and cannot be prefilled.'
                                : 'No signing secret is currently configured.'}
                            value={secretMode}
                            onChange={value => {
                                if (value === 'keep' || value === 'replace' || value === 'remove') {
                                    setSecretMode(value);
                                    setSecret('');
                                    setSecretError('');
                                    setSubmitError('');
                                }
                            }}
                        >
                            <Group mt="xs">
                                <Radio
                                    value="keep"
                                    label={editingWebhook.secretConfigured
                                        ? 'Keep existing secret'
                                        : 'Keep without a secret'}
                                />
                                <Radio value="replace" label="Replace secret" />
                                <Radio value="remove" label="Remove secret" />
                            </Group>
                        </Radio.Group>
                        {secretMode === 'replace' ? (
                            <TextInput
                                ref={secretRef}
                                mt="sm"
                                label="New signing secret"
                                type="password"
                                value={secret}
                                error={secretError || undefined}
                                errorProps={secretError ? { role: 'alert' } : undefined}
                                onChange={event => {
                                    setSecret(event.currentTarget.value);
                                    setSecretError('');
                                    setSubmitError('');
                                }}
                            />
                        ) : null}
                    </Box>
                ) : (
                    <Box mt={20}>
                        <TextInput
                            label="Signing Secret (optional)"
                            description="The server stores this value for HMAC-SHA256 signing but will not return it later."
                            type="password"
                            value={secret}
                            placeholder="Used to sign each delivery"
                            onChange={event => {
                                setSecret(event.currentTarget.value);
                                setSubmitError('');
                            }}
                        />
                    </Box>
                )}

                {submitError ? (
                    <Text ref={submitErrorRef} role="alert" tabIndex={-1} c="red" mt="md">
                        Could not save webhook: {submitError}
                    </Text>
                ) : null}

                <Group justify="flex-end" mt="md">
                    <Button
                        ref={modalRef as React.Ref<HTMLButtonElement>}
                        type="button"
                        disabled={isSubmitting}
                        onClick={() => {
                            if (!isOpen || submissionOwnerRef.current !== null) return;
                            onCancel?.();
                            onClose();
                        }}
                    >
                        Cancel
                    </Button>
                    <Button
                        type="submit"
                        ml={12}
                        bg="brand"
                        loading={isSubmitting}
                    >
                        {isEditing ? 'Save' : 'Add Webhook'}
                    </Button>
                </Group>
            </Box>
        </Modal>
    );
};
