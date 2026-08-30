import React, { useEffect, useId, useRef, useState } from 'react';
import {
    Box,
    Alert,
    TextInput,
    ActionIcon
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { showSuccessToast } from '../../utils/ToastUtils';
import { setConfig } from '../../slices/ConfigSlice';
import { AiFillEye, AiFillEyeInvisible, AiOutlineSave } from 'app/components/UiIcon';
import {
    SERVER_PASSWORD_MIN_CODE_POINTS,
    SERVER_PASSWORD_MINIMUM_MESSAGE,
    serverPasswordMeetsMinimum
} from '@bluebubbles/admin-contract';

const DEFAULT_PASSWORD_HELP =
    `Use at least ${SERVER_PASSWORD_MIN_CODE_POINTS} characters; a long generated password or passphrase is best.`;

export interface ServerPasswordFieldProps {
    helpText?: string;
    errorOnEmpty?: boolean
}

export const ServerPasswordField = ({ helpText, errorOnEmpty = false }: ServerPasswordFieldProps): React.JSX.Element => {
    const dispatch = useAppDispatch();

    const password: string = (useAppSelector(state => state.config.password) ?? '');
    const passwordMutation = useAppSelector(state => state.configMutations.password);
    const [showPassword, setShowPassword] = useDisclosure(false);
    const [newPassword, setNewPassword] = useState(password);
    const [passwordError, setPasswordError] = useState('');
    const hasPasswordError: boolean = passwordError.length > 0;
    const passwordInputRef = useRef<HTMLInputElement>(null);
    const passwordInputId = useId();
    const saveInFlightRef = useRef(false);
    const rotatingPasswordRef = useRef(false);
    const [showDeliverySinkReview, setShowDeliverySinkReview] = useState(false);
    const passwordIsConfigured = password.length > 0 || passwordMutation?.status === 'confirmed';
    const isSaving = saveInFlightRef.current && passwordMutation?.status === 'pending';

    useEffect(() => {
        if (saveInFlightRef.current && passwordMutation?.status !== 'confirmed') return;
        setNewPassword(password);
    }, [password, passwordMutation?.status]);

    useEffect(() => {
        const emptyMessage = 'Enter a password, then select Save password';
        setPasswordError(current => {
            if (errorOnEmpty && !passwordIsConfigured) return current || emptyMessage;
            return current === emptyMessage ? '' : current;
        });
    }, [errorOnEmpty, passwordIsConfigured]);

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

    /**
     * A handler & validator for saving a new password.
     *
     * @param theNewPassword - The new password to save
     */
    const savePassword = (): void => {
        if (saveInFlightRef.current) return;
        if (!serverPasswordMeetsMinimum(newPassword)) {
            showPasswordError(SERVER_PASSWORD_MINIMUM_MESSAGE);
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
            component='form'
            aria-label='Server password'
            aria-busy={isSaving}
            onSubmit={event => {
                event.preventDefault();
                savePassword();
            }}
        >
            <TextInput
                ref={passwordInputRef}
                id={passwordInputId}
                label='Server Password'
                description={!hasPasswordError
                    ? helpText ?? DEFAULT_PASSWORD_HELP
                    : undefined}
                error={hasPasswordError ? passwordError : undefined}
                errorProps={{ role: 'alert' }}
                type={showPassword ? 'text' : 'password'}
                maw="20em"
                value={newPassword}
                onChange={event => {
                    if (hasPasswordError) setPasswordError('');
                    setNewPassword(event.currentTarget.value);
                }}
            />
            <ActionIcon
                type='button'
                ml={12}
                variant="subtle"
                style={{ verticalAlign: 'top' }}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                onClick={() => setShowPassword.toggle()}
            >
                {showPassword
                    ? <AiFillEye aria-hidden={true} focusable='false' />
                    : <AiFillEyeInvisible aria-hidden={true} focusable='false' />}
            </ActionIcon>
            <ActionIcon
                type='submit'
                loading={isSaving}
                ml={12}
                variant="subtle"
                style={{ verticalAlign: 'top' }}
                aria-label='Save password'
            >
                <AiOutlineSave aria-hidden={true} focusable='false' />
            </ActionIcon>
            {showDeliverySinkReview ? (
                <Alert
                    mt='md'
                    maw='42em'
                    title='Review persistent delivery access'
                    color='yellow'
                    withCloseButton
                    onClose={() => setShowDeliverySinkReview(false)}
                >
                    Rotating the shared password does not revoke paired-client credentials, registered push
                    targets, or webhooks. Review the Devices and API &amp; Webhooks pages now, and revoke or delete
                    anything you no longer trust.
                </Alert>
            ) : null}
        </Box>
    );
};
