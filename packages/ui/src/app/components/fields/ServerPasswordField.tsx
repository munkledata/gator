import React, { useEffect, useId, useRef, useState } from 'react';
import { Box, Alert, TextInput, ActionIcon, Button } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { showSuccessToast } from '../../utils/ToastUtils';
import { setConfig } from '../../slices/ConfigSlice';
import { AiFillEye, AiFillEyeInvisible, AiOutlineSave } from 'app/components/UiIcon';
import {
    isDeviceCredentialToken,
    SERVER_PASSWORD_MIN_CODE_POINTS,
    SERVER_PASSWORD_MINIMUM_MESSAGE,
    SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE,
    serverPasswordMeetsMinimum
} from '@bluebubbles/admin-contract';

const DEFAULT_PASSWORD_HELP = `Use at least ${SERVER_PASSWORD_MIN_CODE_POINTS} characters; a long generated password or passphrase is best.`;
const GENERATED_PASSWORD_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const GENERATED_PASSWORD_LENGTH = 32;

/** 192 bits from Web Crypto, encoded without modulo bias because the alphabet has exactly 64 symbols. */
function generateSecurePassword(): string {
    const bytes = new Uint8Array(GENERATED_PASSWORD_LENGTH);
    globalThis.crypto.getRandomValues(bytes);
    return Array.from(bytes, byte => GENERATED_PASSWORD_ALPHABET[byte & 63]).join('');
}

export interface ServerPasswordFieldProps {
    helpText?: string;
    errorOnEmpty?: boolean;
}

export const ServerPasswordField = ({
    helpText,
    errorOnEmpty = false
}: ServerPasswordFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();

    const password: string = useAppSelector(state => state.config.password) ?? '';
    const passwordConfiguredState = useAppSelector(state => state.config.passwordConfigured);
    const passwordConfigured = passwordConfiguredState === true;
    const passwordMutation = useAppSelector(state => state.configMutations.password);
    const [showPassword, setShowPassword] = useDisclosure(false);
    const [newPassword, setNewPassword] = useState(password);
    const [passwordError, setPasswordError] = useState('');
    const hasPasswordError: boolean = passwordError.length > 0;
    const passwordInputRef = useRef<HTMLInputElement>(null);
    const passwordInputId = useId();
    const saveInFlightRef = useRef(false);
    const rotatingPasswordRef = useRef(false);
    const userEditedPasswordRef = useRef(false);
    const defaultGenerationAttemptedRef = useRef(false);
    const [showDeliverySinkReview, setShowDeliverySinkReview] = useState(false);
    const passwordIsConfigured = passwordConfigured || password.length > 0 || passwordMutation?.status === 'confirmed';
    // Also after a remount while this page's earlier save is still pending.
    const isSaving = passwordMutation?.status === 'pending';

    useEffect(() => {
        if (saveInFlightRef.current) {
            if (passwordMutation?.status !== 'confirmed') return;
            userEditedPasswordRef.current = false;
            defaultGenerationAttemptedRef.current = true;
            setNewPassword(password);
            return;
        }
        if (userEditedPasswordRef.current) return;
        if (password.length > 0 || passwordConfigured) {
            defaultGenerationAttemptedRef.current = true;
            setNewPassword(password);
            return;
        }
        // Wait for the credential-free configured flag instead of mistaking the empty pre-load
        // Redux state for a new installation. Generate once only for a confirmed unconfigured
        // server, and leave saving as an explicit owner action.
        if (passwordConfiguredState !== false || defaultGenerationAttemptedRef.current) return;
        defaultGenerationAttemptedRef.current = true;
        try {
            setNewPassword(generateSecurePassword());
        } catch {
            setPasswordError('A secure password could not be generated. Enter one manually.');
        }
    }, [password, passwordConfigured, passwordConfiguredState, passwordMutation?.status]);

    useEffect(() => {
        const emptyMessage = 'Enter a password, then select Save password';
        setPasswordError(current => {
            if (errorOnEmpty && !passwordIsConfigured && newPassword.length === 0) return current || emptyMessage;
            return current === emptyMessage ? '' : current;
        });
    }, [errorOnEmpty, newPassword.length, passwordIsConfigured]);

    useEffect(() => {
        if (!saveInFlightRef.current) return;
        if (passwordMutation?.status === 'confirmed') {
            saveInFlightRef.current = false;
            if (rotatingPasswordRef.current) setShowDeliverySinkReview(true);
            rotatingPasswordRef.current = false;
            showSuccessToast({
                id: 'settings',
                description: 'Successfully saved new password!'
            });
        } else if (passwordMutation?.status === 'failed') {
            saveInFlightRef.current = false;
            rotatingPasswordRef.current = false;
            setPasswordError(passwordMutation.error ?? 'The password was not saved. Please try again.');
            passwordInputRef.current?.focus();
        }
    }, [passwordMutation]);

    const showPasswordError = (message: string): void => {
        setPasswordError(message);
        passwordInputRef.current?.focus();
    };

    const generatePassword = (): void => {
        try {
            userEditedPasswordRef.current = true;
            defaultGenerationAttemptedRef.current = true;
            setNewPassword(generateSecurePassword());
            setPasswordError('');
            passwordInputRef.current?.focus();
        } catch {
            showPasswordError('A secure password could not be generated. Enter one manually.');
        }
    };

    /**
     * A handler & validator for saving a new password.
     *
     * @param theNewPassword - The new password to save
     */
    const savePassword = (): void => {
        if (saveInFlightRef.current || isSaving) return;
        if (!serverPasswordMeetsMinimum(newPassword)) {
            showPasswordError(SERVER_PASSWORD_MINIMUM_MESSAGE);
            return;
        } else if (isDeviceCredentialToken(newPassword)) {
            showPasswordError(SERVER_PASSWORD_RESERVED_DEVICE_CREDENTIAL_MESSAGE);
            return;
        } else if (newPassword === password) {
            showPasswordError('You have not changed the password since your last save!');
            return;
        }

        passwordInputRef.current?.focus();
        saveInFlightRef.current = true;
        rotatingPasswordRef.current = passwordIsConfigured;
        setPasswordError('');
        dispatch(setConfig({ name: 'password', value: newPassword }));
    };

    return (
        <Box
            component="form"
            aria-label="Server password"
            aria-busy={isSaving}
            onSubmit={event => {
                event.preventDefault();
                savePassword();
            }}
        >
            <TextInput
                ref={passwordInputRef}
                id={passwordInputId}
                label="Server Password"
                description={!hasPasswordError ? (helpText ?? DEFAULT_PASSWORD_HELP) : undefined}
                error={hasPasswordError ? passwordError : undefined}
                errorProps={{ role: 'alert' }}
                type={showPassword ? 'text' : 'password'}
                maw="20em"
                readOnly={isSaving}
                value={newPassword}
                onChange={event => {
                    userEditedPasswordRef.current = true;
                    if (hasPasswordError) setPasswordError('');
                    setNewPassword(event.currentTarget.value);
                }}
            />
            <ActionIcon
                type="button"
                ml={12}
                variant="subtle"
                style={{ verticalAlign: 'top' }}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword.toggle()}
            >
                {showPassword ? (
                    <AiFillEye aria-hidden={true} focusable="false" />
                ) : (
                    <AiFillEyeInvisible aria-hidden={true} focusable="false" />
                )}
            </ActionIcon>
            <ActionIcon
                type="submit"
                loading={isSaving}
                ml={12}
                variant="subtle"
                style={{ verticalAlign: 'top' }}
                aria-label="Save password"
            >
                <AiOutlineSave aria-hidden={true} focusable="false" />
            </ActionIcon>
            <Button type="button" ml={12} size="xs" variant="light" onClick={generatePassword}>
                Generate secure password
            </Button>
            {showDeliverySinkReview ? (
                <Alert
                    mt="md"
                    maw="42em"
                    title="Review persistent delivery access"
                    color="yellow"
                    withCloseButton
                    onClose={() => setShowDeliverySinkReview(false)}
                >
                    Rotating the shared password does not revoke paired-client credentials, registered push targets, or
                    webhooks. Review the Devices and API &amp; Webhooks pages now, and revoke or delete anything you no
                    longer trust.
                </Alert>
            ) : null}
        </Box>
    );
};
