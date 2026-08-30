import React, { useRef, useState } from 'react';
import {
    Alert,
    Box,
    Button,
    Group,
    Modal,
    Text
} from '@mantine/core';
import { getZrokActivationErrorMessage, ZrokActivationError } from '../../utils/IpcUtils';

const ZROK_SETUP_ERROR = 'Zrok setup could not be completed. Try again.';

type FocusableElement = HTMLElement;

interface ZrokSetupDialogProps {
    onCancel?: () => void;
    onConfirm: () => void | Promise<void>;
    isOpen: boolean;
    modalRef: React.RefObject<FocusableElement | null>;
    onClose: () => void;
    onExitTransitionEnd?: () => void;
}

/**
 * Confirms use of a zrok profile that the operator enrolled outside Gator.
 *
 * zrok's supported enrollment command accepts its token as a command-line argument, so Gator
 * deliberately does not collect or run that credential-bearing step. This dialog only enables a
 * share after the operator confirms the local profile already exists.
 */
export const ZrokSetupDialog = ({
    onCancel,
    onConfirm,
    isOpen,
    modalRef,
    onClose,
    onExitTransitionEnd,
}: ZrokSetupDialogProps): React.JSX.Element => {
    const [isConfirming, setIsConfirming] = useState(false);
    const [error, setError] = useState('');
    const confirmInFlightRef = useRef(false);

    const close = (): void => {
        setError('');
        onClose();
    };

    const confirm = async (): Promise<void> => {
        if (confirmInFlightRef.current) return;
        confirmInFlightRef.current = true;
        setError('');
        setIsConfirming(true);
        try {
            await onConfirm();
            close();
        } catch (ex: unknown) {
            const trustedMessage = ex instanceof ZrokActivationError
                ? getZrokActivationErrorMessage(ex.code)
                : null;
            setError(trustedMessage ?? ZROK_SETUP_ERROR);
        } finally {
            confirmInFlightRef.current = false;
            setIsConfirming(false);
        }
    };

    return (
        <Modal
            opened={isOpen}
            withCloseButton={false}
            closeOnClickOutside={!isConfirming}
            closeOnEscape={!isConfirming}
            onClose={close}
            onExitTransitionEnd={onExitTransitionEnd}
            returnFocus={onExitTransitionEnd === undefined}
            title={<Text span fw="bold" fz="lg">Use an existing zrok enrollment</Text>}
        >
            <Box
                role="note"
                p="md"
                className="semantic-yellow-note"
            >
                <Text fw={600}>Enroll this Mac first</Text>
                <Text>
                    Zrok enrollment must be completed outside Gator with zrok&apos;s own command-line
                    tool. This activation flow does not request, use, forward, or register an
                    enrollment token.
                </Text>
            </Box>
            <Text mt="md">
                Continue only if this Mac already has a working local zrok profile. Gator will start
                a share using that profile. Any legacy credential already stored by an older Gator
                version will be left unchanged.
            </Text>
            {error ? <Alert color="red" mt="md" role="alert">{error}</Alert> : null}

            <Group justify="flex-end" mt="md">
                <Button
                    type="button"
                    data-autofocus
                    disabled={isConfirming}
                    onClick={() => {
                        if (onCancel) onCancel();
                        close();
                    }}
                >
                    Cancel
                </Button>
                <Button
                    ml={12}
                    bg="brand"
                    type="button"
                    loading={isConfirming}
                    disabled={isConfirming}
                    ref={modalRef as React.Ref<HTMLButtonElement>}
                    onClick={() => void confirm()}
                >
                    Use enrolled profile
                </Button>
            </Group>
        </Modal>
    );
};
