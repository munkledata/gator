import React, { useEffect, useRef, useState } from 'react';
import { Modal, Box, Group, Text, Button } from '@mantine/core';
type FocusableElement = HTMLElement;

const DEFAULT_ACCEPT_ERROR = 'Could not complete this action. Try again.';


interface ConfirmationDialogProps {
    title?: string;
    body?: string;
    declineText?: string | null;
    onDecline?: () => void;
    acceptText?: string;
    acceptError?: string;
    onAccept?: (() => void) | (() => Promise<void>);
    isOpen: boolean;
    modalRef: React.RefObject<FocusableElement | null>;
    onClose: () => void;
    onExitTransitionEnd?: () => void;
}

const mapText = (text: string): React.JSX.Element[] => {
    const textSplit = text.split('<br />');
    return textSplit.map((e: string) => {
        return (
            <span key={e}>
                {e}
                <br />
            </span>
        );
    });
};

export const ConfirmationDialog = ({
    title = 'Are you sure?',
    body = 'Are you sure you want to perform this action?',
    declineText = 'No',
    acceptText = 'Yes',
    acceptError = DEFAULT_ACCEPT_ERROR,
    onDecline,
    onAccept,
    isOpen,
    modalRef,
    onClose,
    onExitTransitionEnd
}: ConfirmationDialogProps): React.JSX.Element => {
    const [isAccepting, setIsAccepting] = useState(false);
    const [acceptFailure, setAcceptFailure] = useState<{ message: string } | null>(null);
    const acceptOwnerRef = useRef<symbol | null>(null);
    const acceptFailureRef = useRef<HTMLParagraphElement | null>(null);
    const bodyTxt = mapText(body);

    useEffect(() => {
        if (acceptFailure) acceptFailureRef.current?.focus();
    }, [acceptFailure]);

    const close = (): void => {
        if (!isOpen || acceptOwnerRef.current !== null) return;
        setAcceptFailure(null);
        onClose();
    };

    const failAccept = (owner: symbol): void => {
        if (acceptOwnerRef.current !== owner) return;
        acceptOwnerRef.current = null;
        setIsAccepting(false);
        setAcceptFailure({ message: acceptError });
    };

    const finishAccept = (owner: symbol): void => {
        if (acceptOwnerRef.current !== owner) return;
        setIsAccepting(false);
        try {
            // Keep ownership through the external close callback so synchronous re-entry is inert.
            onClose();
        } catch {
            failAccept(owner);
            return;
        }
        if (acceptOwnerRef.current === owner) acceptOwnerRef.current = null;
    };

    const accept = (): void => {
        if (!isOpen || acceptOwnerRef.current !== null) return;
        const owner = Symbol('confirmation accept');
        acceptOwnerRef.current = owner;
        setAcceptFailure(null);
        setIsAccepting(true);

        let result: void | Promise<void>;
        try {
            result = onAccept?.();
        } catch {
            failAccept(owner);
            return;
        }

        if (result === undefined) {
            finishAccept(owner);
            return;
        }
        try {
            void Promise.resolve(result).then(
                () => finishAccept(owner),
                () => failAccept(owner)
            );
        } catch {
            failAccept(owner);
        }
    };

    return (
        <Modal
            opened={isOpen}
            closeOnClickOutside={!isAccepting}
            closeOnEscape={!isAccepting}
            onClose={close}
            onExitTransitionEnd={onExitTransitionEnd}
            returnFocus={onExitTransitionEnd === undefined}
            withCloseButton={false}
            title={<Text span fw='bold' fz='lg'>{title}</Text>}
        >
            <Box>
                {bodyTxt}
            </Box>

            {acceptFailure ? (
                <Text ref={acceptFailureRef} role='alert' tabIndex={-1} c='red' mt='md'>
                    {acceptFailure.message}
                </Text>
            ) : null}

            <Group
                role='group'
                aria-label='Confirmation actions'
                aria-busy={isAccepting}
                justify="flex-end"
                mt="md"
            >
                {declineText ? (
                    <Button
                        type='button'
                        ref={modalRef as React.Ref<HTMLButtonElement>}
                        disabled={isAccepting}
                        onClick={() => {
                            if (!isOpen || acceptOwnerRef.current !== null) return;
                            if (onDecline) onDecline();
                            close();
                        }}
                    >
                        {declineText}
                    </Button>
                ): null}
                <Button
                    type='button'
                    ml={12}
                    color='red'
                    ref={modalRef as React.Ref<HTMLButtonElement>}
                    loading={isAccepting}
                    disabled={isAccepting}
                    onClick={accept}
                >
                    {acceptText}
                </Button>
            </Group>
        </Modal>
    );
};
