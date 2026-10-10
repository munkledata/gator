import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ChatV1 } from '@bluebubbles/protocol';
import { ApiError } from 'lib/apiClient';
import {
    Modal,
    Box,
    Group,
    Text,
    Button,
    TextInput,
    Radio,
    NativeSelect
} from '@mantine/core';
type FocusableElement = HTMLElement;
import FilePicker from '../FilePicker';
import { intervalTypeOpts, scheduleTypeOptions } from 'app/constants';
import {
    listChatsForScheduling,
    type CreateScheduledMessageInput,
    type ScheduledMessage,
    type ScheduledMessageSchedule,
    type UpdateScheduledMessageInput
} from 'app/utils/ScheduledMessagesApi';

/** Read a File's bytes as base64 (without the `data:...;base64,` prefix) for the create payload. */
const fileToBase64 = (file: File): Promise<string> =>
    new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const result = String(reader.result ?? '');
            const comma = result.indexOf(',');
            resolve(comma >= 0 ? result.slice(comma + 1) : result);
        };
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
    });


interface ScheduledMessageDialogProps {
    onCancel?: () => void;
    onCreate?: (message: CreateScheduledMessageInput) => void | Promise<void>;
    onUpdate?: (messageId: string, patch: UpdateScheduledMessageInput) => Promise<void>;
    onClose: () => void;
    onExitTransitionEnd?: () => void;
    isOpen: boolean;
    modalRef: React.RefObject<FocusableElement | null>;
    editingMessage?: ScheduledMessage | null;
}

type ChatType = 'dm' | 'group';
type ScheduleType = ScheduledMessageSchedule['type'];
type IntervalType = NonNullable<ScheduledMessageSchedule['intervalType']>;
type GroupLoadState = 'loading' | 'ready' | 'error';

interface GroupOption {
    label: string;
    value: string;
}

interface SubmissionOwner {
    token: symbol;
    dialogGeneration: number;
}

const GROUP_LOAD_ERROR = 'Could not load group chats. Try again.';
const SAVE_ERROR = 'The scheduled message could not be saved. Try again.';
const CREATE_RESULT_ERROR =
    'The create result could not be confirmed. Review Scheduled Messages before creating it again.';
const CREATE_CLOSE_ERROR =
    'The scheduled message was created, but this dialog could not close. Review Scheduled Messages before creating another.';
const CREATE_HANDOFF_ERROR =
    'The earlier scheduled message was created. Review Scheduled Messages before creating another.';
const UPDATE_CLOSE_ERROR =
    'The scheduled message was saved, but this dialog could not close. Close it before saving again.';
const ATTACHMENT_READ_ERROR = 'Could not read the attachment. Choose a readable file and try again.';
const ATTACHMENT_SIZE_ERROR = 'Attachments must contain data and be no larger than 768 KiB.';
const ATTACHMENT_MAX_RAW_BYTES = 786_432;
const ATTACHMENT_MAX_BASE64_CODE_UNITS = 1_048_576;

const actionError = (error: unknown, checkedPrefix: string, fallback: string): string =>
    error instanceof ApiError ? `${checkedPrefix}${error.message}` : fallback;

const groupOption = (chat: ChatV1): GroupOption => {
    const displayName = chat.displayName?.trim();
    const participantNames = (chat.participants ?? [])
        .map(participant => participant.address.trim())
        .filter(address => address.length > 0);
    return {
        label: displayName || participantNames.join(', ') || 'Unnamed group',
        value: chat.guid
    };
};

const toLocalIsoString = (date: Date | null) => {
    if (!date) return '';

    const pad = (num: number) => {
        return (num < 10 ? '0' : '') + num;
    };

    return date.getFullYear() +
        '-' + pad(date.getMonth() + 1) +
        '-' + pad(date.getDate()) +
        'T' + pad(date.getHours()) +
        ':' + pad(date.getMinutes()) +
        ':' + pad(date.getSeconds());
};

export const ScheduledMessageDialog = ({
    onCancel,
    onCreate,
    onUpdate,
    onClose,
    onExitTransitionEnd,
    isOpen,
    modalRef,
    editingMessage = null,
}: ScheduledMessageDialogProps): React.JSX.Element => {
    const [message, setMessage] = useState('');
    const [attachmentName, setAttachmentName] = useState('');
    const [attachmentData, setAttachmentData] = useState(''); // base64, no data: prefix
    const [removeExistingAttachment, setRemoveExistingAttachment] = useState(false);
    const [chatType, setChatType] = useState<ChatType>('dm');
    const [directChatGuid, setDirectChatGuid] = useState('');
    const [selectedGroupGuid, setSelectedGroupGuid] = useState<string | null>(null);
    const [scheduledFor, setScheduledFor] = useState<Date | null>(null);
    const [groups, setGroups] = useState<GroupOption[]>([]);
    const [groupLoadState, setGroupLoadState] = useState<GroupLoadState>('loading');
    const [groupLoadError, setGroupLoadError] = useState<string | null>(null);
    const [scheduleType, setScheduleType] = useState<ScheduleType>('once');
    const [intervalType, setIntervalType] = useState<IntervalType>('hourly');
    const [interval, setIntervalValue] = useState(1);
    const [messageError, setMessageError] = useState('');
    const [guidError, setGuidError] = useState('');
    const [dateError, setDateError] = useState('');
    const [intervalError, setIntervalError] = useState('');
    const [attachmentError, setAttachmentError] = useState('');
    const [submitError, setSubmitError] = useState('');
    const [submitErrorRevision, setSubmitErrorRevision] = useState(0);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isAttachmentReading, setIsAttachmentReading] = useState(false);
    const [attachmentPickerKey, setAttachmentPickerKey] = useState(0);
    const [isSubmissionRetryBlocked, setIsSubmissionRetryBlocked] = useState(false);
    const directChatRef = useRef<HTMLInputElement>(null);
    const groupChatRef = useRef<HTMLSelectElement>(null);
    const messageRef = useRef<HTMLInputElement>(null);
    const attachmentRef = useRef<HTMLInputElement>(null);
    const scheduledForRef = useRef<HTMLInputElement>(null);
    const intervalRef = useRef<HTMLInputElement>(null);
    const submitErrorRef = useRef<HTMLParagraphElement>(null);
    const submitOwnerRef = useRef<SubmissionOwner | null>(null);
    const isOpenRef = useRef(isOpen);
    const dialogGenerationRef = useRef(0);
    const editTargetIdRef = useRef<string | null>(editingMessage?.id ?? null);
    const attachmentReadGenerationRef = useRef(0);
    const attachmentReadPendingRef = useRef(false);
    const submissionRetryBlockedGenerationRef = useRef<number | null>(null);
    const isEditing = editingMessage !== null;
    const attachmentUnavailableReason = isEditing
        ? editingMessage.method === 'apple-script'
            ? 'Attachments cannot be replaced for an AppleScript scheduled message.'
            : 'Attachments cannot be replaced in this scheduling screen.'
        : 'Attachments are not available in this scheduling screen.';

    const editTargetId = editingMessage?.id ?? null;

    useLayoutEffect(() => {
        dialogGenerationRef.current += 1;
        isOpenRef.current = isOpen;
        editTargetIdRef.current = editTargetId;
        if (!isOpen) {
            attachmentReadGenerationRef.current += 1;
            attachmentReadPendingRef.current = false;
        }
        return () => {
            dialogGenerationRef.current += 1;
            isOpenRef.current = false;
            attachmentReadGenerationRef.current += 1;
            attachmentReadPendingRef.current = false;
        };
    }, [editTargetId, isOpen]);

    useEffect(() => {
        attachmentReadGenerationRef.current += 1;
        attachmentReadPendingRef.current = false;
        setIsAttachmentReading(false);
        setAttachmentPickerKey(key => key + 1);
        if (!isOpen) return;
        const submitOwner = submitOwnerRef.current;
        const retryBlocked = submissionRetryBlockedGenerationRef.current === dialogGenerationRef.current;
        if (submitOwner === null || submitOwner.dialogGeneration !== dialogGenerationRef.current) {
            const existingSchedule = editingMessage?.schedule;
            setMessage(editingMessage?.text ?? '');
            setAttachmentName('');
            setAttachmentData('');
            setRemoveExistingAttachment(false);
            setChatType('dm');
            setDirectChatGuid(editingMessage?.chatGuid ?? '');
            setSelectedGroupGuid(null);
            setScheduledFor(editingMessage ? new Date(editingMessage.scheduledFor) : null);
            setScheduleType(existingSchedule?.type ?? 'once');
            setIntervalType(existingSchedule?.intervalType ?? 'hourly');
            setIntervalValue(existingSchedule?.interval ?? 1);
            setMessageError('');
            setGuidError('');
            setDateError('');
            setIntervalError('');
            setAttachmentError('');
            if (!retryBlocked) setSubmitError('');
            if (!retryBlocked) submissionRetryBlockedGenerationRef.current = null;
            setIsSubmissionRetryBlocked(retryBlocked);
        }
        setIsSubmitting(submitOwner !== null);
        return () => {
            attachmentReadGenerationRef.current += 1;
            attachmentReadPendingRef.current = false;
        };
    }, [editingMessage, isOpen]);

    useEffect(() => {
        if (isOpen && submitError) submitErrorRef.current?.focus();
    }, [isOpen, submitError, submitErrorRevision]);

    useEffect(() => {
        if (attachmentError) attachmentRef.current?.focus();
    }, [attachmentError]);

    useEffect(() => {
        if (attachmentUnavailableReason === null) return;
        attachmentReadGenerationRef.current += 1;
        attachmentReadPendingRef.current = false;
        setIsAttachmentReading(false);
        setAttachmentPickerKey(key => key + 1);
        setAttachmentName('');
        setAttachmentData('');
        setRemoveExistingAttachment(false);
        setAttachmentError('');
    }, [attachmentUnavailableReason]);

    useEffect(() => {
        if (!isOpen) return;
        let active = true;
        setGroups([]);
        setGroupLoadState('loading');
        setGroupLoadError(null);
        void listChatsForScheduling()
            .then(chats => {
                if (!active) return;
                const options = chats
                    // The scheduler sends through Messages on this Mac, so skip RCS chats (rows with a providerEpoch).
                    .filter(chat => chat.style === 43 && chat.providerEpoch === undefined)
                    .map(groupOption)
                    .sort((left, right) => left.label.localeCompare(right.label));
                setGroups(options);
                if (editingMessage && options.some(option => option.value === editingMessage.chatGuid)) {
                    setChatType('group');
                    setSelectedGroupGuid(editingMessage.chatGuid);
                }
                setGroupLoadState('ready');
            })
            .catch(error => {
                if (!active) return;
                setGroupLoadError(actionError(error, 'Could not load group chats: ', GROUP_LOAD_ERROR));
                setGroupLoadState('error');
            });
        return () => {
            active = false;
        };
    }, [editingMessage, isOpen]);

    const invalidateAttachmentRead = (): void => {
        attachmentReadGenerationRef.current += 1;
        attachmentReadPendingRef.current = false;
        setIsAttachmentReading(false);
    };

    const showSubmitError = (message: string): void => {
        setSubmitError(message);
        setSubmitErrorRevision(revision => revision + 1);
    };

    const blockSubmissionRetry = (message: string): void => {
        submissionRetryBlockedGenerationRef.current = dialogGenerationRef.current;
        setIsSubmissionRetryBlocked(true);
        showSubmitError(message);
    };

    const ownsSubmission = (owner: SubmissionOwner): boolean =>
        submitOwnerRef.current?.token === owner.token;

    const ownsCurrentDialog = (owner: SubmissionOwner): boolean =>
        isOpenRef.current &&
        ownsSubmission(owner) &&
        owner.dialogGeneration === dialogGenerationRef.current;

    const closeDialog = (owner: SubmissionOwner | null = null, beforeClose?: () => void): boolean => {
        if (
            !isOpenRef.current ||
            (owner === null ? submitOwnerRef.current !== null : !ownsSubmission(owner)) ||
            (owner !== null && owner.dialogGeneration !== dialogGenerationRef.current)
        ) return false;

        const admittedGeneration = dialogGenerationRef.current;
        isOpenRef.current = false;
        try {
            beforeClose?.();
            if (dialogGenerationRef.current !== admittedGeneration) return true;
            onClose();
        } catch {
            if (dialogGenerationRef.current === admittedGeneration) isOpenRef.current = true;
            return false;
        }
        if (dialogGenerationRef.current !== admittedGeneration) return true;

        invalidateAttachmentRead();
        setAttachmentPickerKey(key => key + 1);
        setMessage('');
        setAttachmentName('');
        setAttachmentData('');
        setRemoveExistingAttachment(false);
        setChatType('dm');
        setGroups([]);
        setDirectChatGuid('');
        setSelectedGroupGuid(null);
        setScheduledFor(null);
        setScheduleType('once');
        setIntervalType('hourly');
        setIntervalValue(1);
        setMessageError('');
        setGuidError('');
        setDateError('');
        setIntervalError('');
        setAttachmentError('');
        setSubmitError('');
        submissionRetryBlockedGenerationRef.current = null;
        setIsSubmitting(false);
        setIsSubmissionRetryBlocked(false);
        return true;
    };

    const submit = async (): Promise<void> => {
        if (
            !isOpenRef.current ||
            submitOwnerRef.current !== null ||
            attachmentReadPendingRef.current ||
            submissionRetryBlockedGenerationRef.current === dialogGenerationRef.current
        ) return;

        const recipientGuid = chatType === 'dm'
            ? directChatGuid.trim()
            : selectedGroupGuid ?? '';
        if (recipientGuid.length === 0) {
            setGuidError(chatType === 'dm'
                ? 'Please enter a phone number or chat GUID!'
                : 'Please select a group chat!');
            (chatType === 'dm' ? directChatRef : groupChatRef).current?.focus();
            return;
        }

        let guid = recipientGuid;
        if (chatType === 'dm' && !guid.includes(';-;')) {
            guid = `iMessage;-;${guid}`;
        }

        const convertsLegacyPrivateApi = isEditing && editingMessage.method !== 'apple-script';
        const keepsExistingAttachment = isEditing &&
            Boolean(editingMessage.attachmentName) &&
            !removeExistingAttachment;
        if (
            convertsLegacyPrivateApi &&
            (
                Boolean(editingMessage.subject) ||
                Boolean(editingMessage.effectId) ||
                Boolean(editingMessage.selectedMessageGuid) ||
                editingMessage.partIndex !== undefined
            )
        ) {
            showSubmitError(
                'This legacy scheduled message uses Private API-only options. Delete it and create a new plain-text schedule.'
            );
            return;
        }
        if (convertsLegacyPrivateApi && keepsExistingAttachment) {
            showSubmitError('Remove the existing attachment before converting this message to AppleScript.');
            return;
        }
        if (isEditing && removeExistingAttachment && message.length === 0 && attachmentData.length === 0) {
            setMessageError('Please enter a message before removing the existing attachment!');
            messageRef.current?.focus();
            return;
        }
        if (message.length === 0 && attachmentData.length === 0 && !keepsExistingAttachment) {
            setMessageError('Please enter a message!');
            messageRef.current?.focus();
            return;
        }
        if (attachmentError) {
            attachmentRef.current?.focus();
            return;
        }

        const now = Date.now();
        if (!scheduledFor || scheduledFor.getTime() <= now) {
            setDateError('Please enter a date in the future!');
            scheduledForRef.current?.focus();
            return;
        }

        if (scheduleType === 'recurring') {
            if (!interval || Number.isNaN(interval)) {
                setIntervalError('Please enter a valid interval!');
                intervalRef.current?.focus();
                return;
            } else if (interval < 1) {
                setIntervalError('Interval must be > 0!');
                intervalRef.current?.focus();
                return;
            }
        }

        const attachmentPatch = isEditing && removeExistingAttachment
            ? { attachmentName: null, attachmentData: null }
            : {};

        if (isEditing) {
            if (!onUpdate) {
                showSubmitError('Scheduled-message editing is unavailable.');
                return;
            }
            const patch: UpdateScheduledMessageInput = {
                chatGuid: guid,
                text: message,
                scheduledFor: scheduledFor.getTime(),
                // `once` must be explicit on update so a recurring record actually stops repeating.
                schedule: scheduleType === 'recurring'
                    ? { type: 'recurring', interval, intervalType }
                    : { type: 'once' },
                ...(convertsLegacyPrivateApi ? { method: 'apple-script' as const } : {}),
                ...attachmentPatch
                // A compatible legacy row is deliberately converted to AppleScript. Unchanged
                // attachments remain omitted; two nulls are sent only after explicit removal.
            };
            const owner: SubmissionOwner = {
                token: Symbol('scheduled message update'),
                dialogGeneration: dialogGenerationRef.current
            };
            submitOwnerRef.current = owner;
            setIsSubmitting(true);
            setSubmitError('');
            try {
                try {
                    await onUpdate(editingMessage.id, patch);
                } catch (error) {
                    if (ownsCurrentDialog(owner)) {
                        showSubmitError(actionError(error, 'Could not save: ', SAVE_ERROR));
                    }
                    return;
                }
                if (ownsCurrentDialog(owner)) {
                    const closed = closeDialog(owner);
                    if (!closed && ownsCurrentDialog(owner)) {
                        blockSubmissionRetry(UPDATE_CLOSE_ERROR);
                    }
                }
            } finally {
                if (ownsSubmission(owner)) {
                    submitOwnerRef.current = null;
                    if (isOpenRef.current) setIsSubmitting(false);
                }
            }
            return;
        }

        if (!onCreate) {
            showSubmitError('Scheduled-message creation is unavailable.');
            return;
        }

        const input: CreateScheduledMessageInput = {
            chatGuid: guid,
            text: message,
            method: 'apple-script',
            scheduledFor: scheduledFor.getTime(),
            ...(scheduleType === 'recurring'
                ? {
                    schedule: {
                        type: 'recurring',
                        interval,
                        intervalType
                    }
                }
                : {}),
        };

        const owner: SubmissionOwner = {
            token: Symbol('scheduled message create'),
            dialogGeneration: dialogGenerationRef.current
        };
        submitOwnerRef.current = owner;
        setIsSubmitting(true);
        setSubmitError('');
        try {
            try {
                await onCreate(input);
            } catch {
                if (
                    ownsSubmission(owner) &&
                    isOpenRef.current &&
                    editTargetIdRef.current === null
                ) {
                    // A rejected create can still have reached the daemon. Require reviewing the
                    // reconciled list before another attempt so this dialog cannot create a duplicate.
                    blockSubmissionRetry(CREATE_RESULT_ERROR);
                }
                return;
            }
            if (ownsCurrentDialog(owner)) {
                if (!closeDialog(owner) && ownsCurrentDialog(owner)) {
                    blockSubmissionRetry(CREATE_CLOSE_ERROR);
                }
            } else if (
                ownsSubmission(owner) &&
                isOpenRef.current &&
                editTargetIdRef.current === null
            ) {
                blockSubmissionRetry(CREATE_HANDOFF_ERROR);
            }
        } finally {
            if (ownsSubmission(owner)) {
                submitOwnerRef.current = null;
                if (isOpenRef.current) setIsSubmitting(false);
            }
        }
    };

    return (
        <Modal
            opened={isOpen}
            onClose={() => closeDialog()}
            onExitTransitionEnd={onExitTransitionEnd}
            returnFocus={onExitTransitionEnd === undefined}
            closeOnClickOutside={!isSubmitting}
            closeOnEscape={!isSubmitting}
            title={isEditing ? 'Edit Scheduled Message' : 'Schedule a Message'}
            withCloseButton={false}
        >
            <Box
                component='form'
                aria-label='Scheduled message'
                aria-busy={isSubmitting || isAttachmentReading}
                onSubmit={event => {
                    event.preventDefault();
                    void submit();
                }}
            >
                <Box mt={20}>
                    <Radio.Group
                        label='Recipient type'
                        onChange={value => {
                            if (value === 'dm' || value === 'group') setChatType(value);
                            setGuidError('');
                        }}
                        value={chatType}
                    >
                        <Group>
                            <Radio value='dm' label='Direct Message' />
                            <Radio value='group' label='Group Chat' />
                        </Group>
                    </Radio.Group>
                </Box>
                {chatType === 'dm' ? (
                    <Box mt={20}>
                        <TextInput
                            ref={directChatRef}
                            id='chatGuid'
                            label='Phone Number / Chat GUID'
                            type='text'
                            value={directChatGuid}
                            placeholder=''
                            error={guidError || undefined}
                            errorProps={guidError ? { role: 'alert' } : undefined}
                            onChange={event => {
                                setGuidError('');
                                setDirectChatGuid(event.currentTarget.value);
                            }}
                        />
                    </Box>
                ) : null}
                {chatType === 'group' ? (
                    <Box mt={20}>
                        <NativeSelect
                            ref={groupChatRef}
                            label='Select Group Chat'
                            size='md'
                            data={[
                                {
                                    label: groupLoadState === 'loading'
                                        ? 'Loading group chats…'
                                        : 'Choose a group',
                                    value: ''
                                },
                                ...groups
                            ]}
                            value={selectedGroupGuid ?? ''}
                            description={groupLoadState === 'ready' && groups.length === 0
                                ? 'No group chats are available.'
                                : undefined}
                            error={groupLoadState === 'error'
                                ? groupLoadError ?? GROUP_LOAD_ERROR
                                : guidError || undefined}
                            errorProps={groupLoadState === 'error' || guidError ? { role: 'alert' } : undefined}
                            disabled={groupLoadState !== 'ready' || groups.length === 0}
                            onChange={event => {
                                setGuidError('');
                                const value = event.currentTarget.value;
                                if (value === '') {
                                    setSelectedGroupGuid(null);
                                } else if (groups.some(group => group.value === value)) {
                                    setSelectedGroupGuid(value);
                                }
                            }}
                        />
                    </Box>
                ) : null}
                <Box mt={20}>
                    <TextInput
                        ref={messageRef}
                        id='message'
                        label='Message'
                        type='text'
                        value={message}
                        placeholder='Good morning :)'
                        error={messageError || undefined}
                        errorProps={messageError ? { role: 'alert' } : undefined}
                        onChange={event => {
                            setMessageError('');
                            setMessage(event.currentTarget.value);
                        }}
                    />
                </Box>
                <Box mt={20}>
                    {attachmentUnavailableReason ? (
                        <TextInput
                            label='Attachment (optional)'
                            disabled
                            description={attachmentUnavailableReason}
                        />
                    ) : (
                        <FilePicker
                            key={attachmentPickerKey}
                            placeholder='Choose a file to attach'
                            disabled={isSubmitting}
                            visibleInputRef={attachmentRef}
                            inputProps={{
                                id: 'scheduledAttachment',
                                label: 'Attachment (optional)',
                                error: attachmentError || undefined,
                                errorProps: attachmentError ? { role: 'alert' } : undefined
                            }}
                            clearButtonLabel={isEditing && editingMessage.attachmentName
                                ? 'Clear replacement'
                                : 'Clear'}
                            onFileChange={async (files) => {
                                if (!isOpenRef.current || submitOwnerRef.current !== null) return;
                                const file = files[0];
                                if (!file) return;
                                const dialogGeneration = dialogGenerationRef.current;
                                const generation = attachmentReadGenerationRef.current + 1;
                                attachmentReadGenerationRef.current = generation;
                                const ownsRead = (): boolean =>
                                    isOpenRef.current &&
                                    dialogGenerationRef.current === dialogGeneration &&
                                    attachmentReadGenerationRef.current === generation;
                                attachmentReadPendingRef.current = false;
                                setIsAttachmentReading(false);
                                setMessageError('');
                                setAttachmentError('');
                                setAttachmentName('');
                                setAttachmentData('');
                                if (
                                    !Number.isSafeInteger(file.size) ||
                                    file.size < 1 ||
                                    file.size > ATTACHMENT_MAX_RAW_BYTES
                                ) {
                                    setAttachmentError(ATTACHMENT_SIZE_ERROR);
                                    return;
                                }
                                attachmentReadPendingRef.current = true;
                                setIsAttachmentReading(true);
                                try {
                                    // Set the name only after the bytes are read, so both land together.
                                    const data = await fileToBase64(file);
                                    if (!ownsRead()) return;
                                    if (
                                        data.length === 0 ||
                                        data.length > ATTACHMENT_MAX_BASE64_CODE_UNITS
                                    ) {
                                        setAttachmentError(ATTACHMENT_SIZE_ERROR);
                                        return;
                                    }
                                    setAttachmentName(file.name);
                                    setAttachmentData(data);
                                    setRemoveExistingAttachment(false);
                                } catch {
                                    if (!ownsRead()) return;
                                    setAttachmentName('');
                                    setAttachmentData('');
                                    setAttachmentError(ATTACHMENT_READ_ERROR);
                                } finally {
                                    if (attachmentReadGenerationRef.current === generation) {
                                        attachmentReadPendingRef.current = false;
                                        if (ownsRead()) setIsAttachmentReading(false);
                                    }
                                }
                            }}
                            onClear={() => {
                                if (submitOwnerRef.current !== null) return;
                                invalidateAttachmentRead();
                                setAttachmentName('');
                                setAttachmentData('');
                                setAttachmentError('');
                            }}
                        />
                    )}
                    {isAttachmentReading ? (
                        <Text fz="xs" c="dimmed" mt={4} role="status">
                            Reading attachment…
                        </Text>
                    ) : attachmentName ? (
                        <Text fz="xs" c="dimmed" mt={4}>
                            {isEditing ? 'Replacement attachment' : 'Attached'}: {attachmentName}
                        </Text>
                    ) : isEditing && editingMessage.attachmentName ? (
                        <Group gap="xs" mt={4} align="center">
                            <Text fz="xs" c="dimmed" role="status">
                                {removeExistingAttachment
                                    ? `Existing attachment ${editingMessage.attachmentName} will be removed.`
                                    : `Existing attachment: ${editingMessage.attachmentName}. It will be kept unless you replace or remove it.`}
                            </Text>
                            {removeExistingAttachment ? (
                                <Button
                                    type="button"
                                    size="xs"
                                    variant="subtle"
                                    disabled={isSubmitting}
                                    aria-label={`Keep existing attachment ${editingMessage.attachmentName}`}
                                    onClick={() => {
                                        if (submitOwnerRef.current !== null) return;
                                        invalidateAttachmentRead();
                                        setAttachmentPickerKey(key => key + 1);
                                        setRemoveExistingAttachment(false);
                                        setMessageError('');
                                    }}
                                >
                                    Keep existing attachment
                                </Button>
                            ) : (
                                <Button
                                    type="button"
                                    size="xs"
                                    variant="subtle"
                                    color="red"
                                    disabled={isSubmitting}
                                    aria-label={`Remove existing attachment ${editingMessage.attachmentName}`}
                                    onClick={() => {
                                        if (submitOwnerRef.current !== null) return;
                                        invalidateAttachmentRead();
                                        setAttachmentPickerKey(key => key + 1);
                                        setRemoveExistingAttachment(true);
                                        setAttachmentName('');
                                        setAttachmentData('');
                                        setAttachmentError('');
                                    }}
                                >
                                    Remove existing attachment
                                </Button>
                            )}
                        </Group>
                    ) : null}
                </Box>
                <Box mt={20}>
                    <NativeSelect
                        label='Schedule Type'
                        size='md'
                        data={scheduleTypeOptions}
                        value={scheduleType}
                        onChange={event => {
                            const value = event.currentTarget.value;
                            if (value === 'once' || value === 'recurring') setScheduleType(value);
                            setIntervalError('');
                        }}
                    />
                </Box>
                <Box mt={20}>
                    <TextInput
                        ref={scheduledForRef}
                        id='scheduledFor'
                        label='Scheduled For'
                        type='datetime-local'
                        value={toLocalIsoString(scheduledFor)}
                        error={dateError || undefined}
                        errorProps={dateError ? { role: 'alert' } : undefined}
                        onChange={event => {
                            setDateError('');
                            const value = event.currentTarget.value;
                            if (value.length === 0) {
                                setScheduledFor(null);
                                return;
                            }
                            const date = new Date(value);
                            if (Number.isNaN(date.getTime())) {
                                setDateError('Invalid date');
                                setScheduledFor(null);
                                return;
                            }
                            setScheduledFor(date);
                        }}
                    />
                </Box>
                {scheduleType === 'recurring' ? (
                    <>
                        <Box mt={20}>
                            <TextInput
                                ref={intervalRef}
                                id='scheduleInterval'
                                label='Every'
                                type='number'
                                value={Number.isNaN(interval) ? '' : interval}
                                error={intervalError || undefined}
                                errorProps={intervalError ? { role: 'alert' } : undefined}
                                onChange={event => {
                                    setIntervalError('');
                                    setIntervalValue(Number.parseInt(event.currentTarget.value, 10));
                                }}
                            />
                        </Box>
                        <Box mt={20}>
                            <NativeSelect
                                label='Interval unit'
                                size='md'
                                data={intervalTypeOpts}
                                value={intervalType}
                                onChange={event => {
                                    const value = event.currentTarget.value;
                                    if (
                                        value === 'hourly' ||
                                        value === 'daily' ||
                                        value === 'weekly' ||
                                        value === 'monthly' ||
                                        value === 'yearly'
                                    ) {
                                        setIntervalType(value);
                                    }
                                }}
                            />
                        </Box>
                    </>
                ) : null}
                {submitError ? (
                    <Text ref={submitErrorRef} tabIndex={-1} role="alert" c="red" mt="md">
                        {submitError}
                    </Text>
                ) : null}

                <Group justify="flex-end" mt="md">
                    <Button
                        type='button'
                        disabled={isSubmitting}
                        onClick={() => {
                            closeDialog(null, onCancel);
                        }}
                    >
                        Cancel
                    </Button>
                    <Button
                        type='submit'
                        ml={12}
                        bg='brand'
                        disabled={isSubmitting || isAttachmentReading || isSubmissionRetryBlocked}
                        loading={isSubmitting}
                        ref={modalRef as React.Ref<HTMLButtonElement>}
                    >
                        {isEditing ? 'Save' : 'Create'}
                    </Button>
                </Group>
            </Box>
        </Modal>
    );
};
