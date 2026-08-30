import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
    Modal,
    Box,
    Group,
    Button,
    List,
    TextInput,
    Text
} from '@mantine/core';
type FocusableElement = HTMLElement;

const DYNAMIC_DNS_SAVE_ERROR =
    'The Dynamic DNS address could not be confirmed and may already be saved. ' +
    'Review the connection settings before trying again.';
const DYNAMIC_DNS_CLOSE_ERROR =
    'The Dynamic DNS address was saved, but this dialog could not close. Close it before saving again.';

interface ConfirmationOwner {
    token: symbol;
    dialogGeneration: number;
}

interface DynamicDnsDialogProps {
    onCancel?: () => void;
    onConfirm?: (address: string) => void | Promise<void>;
    isOpen: boolean;
    modalRef: React.RefObject<FocusableElement | null>;
    onClose: () => void;
    onExitTransitionEnd?: () => void;
    port?: number
}

export const DynamicDnsDialog = ({
    onCancel,
    onConfirm,
    isOpen,
    modalRef,
    onClose,
    onExitTransitionEnd,
    port = 1234
}: DynamicDnsDialogProps): React.JSX.Element => {
    const [address, setAddress] = useState('');
    const [error, setError] = useState<{ message: string } | null>(null);
    const [isConfirming, setIsConfirming] = useState(false);
    const [isRetryBlocked, setIsRetryBlocked] = useState(false);
    const addressRef = useRef<HTMLInputElement>(null);
    const confirmationOwnerRef = useRef<ConfirmationOwner | null>(null);
    const isOpenRef = useRef(isOpen);
    const dialogGenerationRef = useRef(0);
    const retryBlockedGenerationRef = useRef<number | null>(null);

    useLayoutEffect(() => {
        dialogGenerationRef.current += 1;
        isOpenRef.current = isOpen;
        if (isOpen) {
            const retryBlocked = retryBlockedGenerationRef.current === dialogGenerationRef.current;
            if (!retryBlocked) {
                retryBlockedGenerationRef.current = null;
                setError(null);
            }
            setIsRetryBlocked(retryBlocked);
            setIsConfirming(confirmationOwnerRef.current !== null);
        }
        return () => {
            dialogGenerationRef.current += 1;
            isOpenRef.current = false;
        };
    }, [isOpen]);

    useEffect(() => {
        if (isOpen && error && !isConfirming) addressRef.current?.focus();
    }, [error, isConfirming, isOpen]);

    const showValidationError = (message: string): void => {
        if (!isOpenRef.current) return;
        setError({ message });
        addressRef.current?.focus();
    };

    const ownsConfirmation = (owner: ConfirmationOwner): boolean =>
        confirmationOwnerRef.current?.token === owner.token;

    const ownsCurrentDialog = (owner: ConfirmationOwner): boolean =>
        isOpenRef.current &&
        ownsConfirmation(owner) &&
        owner.dialogGeneration === dialogGenerationRef.current;

    const blockRetry = (message: string): void => {
        retryBlockedGenerationRef.current = dialogGenerationRef.current;
        setIsRetryBlocked(true);
        showValidationError(message);
    };

    const close = (owner: ConfirmationOwner | null = null, beforeClose?: () => void): boolean => {
        if (
            !isOpenRef.current ||
            (owner === null ? confirmationOwnerRef.current !== null : !ownsConfirmation(owner)) ||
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
        setError(null);
        retryBlockedGenerationRef.current = null;
        setIsRetryBlocked(false);
        return true;
    };

    const confirm = async (): Promise<void> => {
        if (
            !isOpenRef.current ||
            confirmationOwnerRef.current !== null ||
            retryBlockedGenerationRef.current === dialogGenerationRef.current
        ) return;

        const trimmed = address.trim();
        if (trimmed.length === 0) {
            showValidationError('Please enter a Dynamic DNS address!');
            return;
        } else if (trimmed.startsWith('http://')) {
            showValidationError('Insecure http:// URLs are not allowed — please use https://');
            return;
        } else if (!trimmed.startsWith('https://')) {
            showValidationError('Please enter a valid URL starting with https://');
            return;
        }
        if (!onConfirm) {
            showValidationError(DYNAMIC_DNS_SAVE_ERROR);
            return;
        }

        const owner: ConfirmationOwner = {
            token: Symbol('dynamic dns confirmation'),
            dialogGeneration: dialogGenerationRef.current
        };
        confirmationOwnerRef.current = owner;
        setError(null);
        setIsConfirming(true);
        try {
            try {
                await onConfirm(trimmed);
            } catch {
                if (ownsCurrentDialog(owner)) showValidationError(DYNAMIC_DNS_SAVE_ERROR);
                return;
            }
            if (ownsCurrentDialog(owner)) {
                const closed = close(owner);
                if (!closed && ownsCurrentDialog(owner)) blockRetry(DYNAMIC_DNS_CLOSE_ERROR);
            }
        } finally {
            if (ownsConfirmation(owner)) {
                confirmationOwnerRef.current = null;
                if (isOpenRef.current) setIsConfirming(false);
            }
        }
    };

    return (
        <Modal
            opened={isOpen}
            closeOnClickOutside={!isConfirming}
            closeOnEscape={!isConfirming}
            onClose={() => close()}
            onExitTransitionEnd={onExitTransitionEnd}
            returnFocus={onExitTransitionEnd === undefined}
            title='Set Dynamic DNS / Custom URL'
            withCloseButton={false}
        >
            <Box>
                <Text>Enter your Dynamic DNS or Custom URL, including the scheme and port. The address must use <strong>https://</strong>. Here are some examples:</Text>
                <br />
                <List>
                    <List.Item>https://thequickbrownfox.ddns.net:{port}</List.Item>
                    <List.Item>https://gator.no-ip.org:{port}</List.Item>
                </List>
                <br />
                <Text>Only secure <strong>https://</strong> URLs are allowed, so make sure you have a valid TLS certificate for your domain.</Text>
                <br />
                <Box>
                    <TextInput
                        ref={addressRef}
                        id='dynamic_dns_address'
                        label='Dynamic DNS / Custom URL'
                        error={error?.message}
                        errorProps={{ role: 'alert' }}
                        type='text'
                        maw="20em"
                        value={address}
                        disabled={isConfirming}
                        readOnly={isRetryBlocked}
                        placeholder={`https://<your DNS>:${port}`}
                        onChange={(e: React.ChangeEvent<HTMLInputElement>) => {
                            if (retryBlockedGenerationRef.current === dialogGenerationRef.current) return;
                            setError(null);
                            setAddress(e.target.value);
                        }}
                    />
                </Box>

            </Box>

            <Group
                role='group'
                aria-label='Dynamic DNS actions'
                aria-busy={isConfirming}
                justify="flex-end"
                mt="md"
            >
                <Button
                    type="button"
                    ref={modalRef as React.Ref<HTMLButtonElement>}
                    disabled={isConfirming}
                    onClick={() => {
                        close(null, onCancel);
                    }}
                >
                    Cancel
                </Button>
                <Button
                    type="button"
                    ml={12}
                    bg='brand'
                    ref={modalRef as React.Ref<HTMLButtonElement>}
                    loading={isConfirming}
                    disabled={isConfirming || isRetryBlocked}
                    onClick={() => void confirm()}
                >
                    Save
                </Button>
            </Group>
        </Modal>
    );
};
