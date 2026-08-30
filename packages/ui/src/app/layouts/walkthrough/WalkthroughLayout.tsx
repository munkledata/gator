import React, { useEffect, useId, useRef, useState } from 'react';
import { Box, Divider, Stack, Progress, Text, Button, Flex } from '@mantine/core';
import type { BoxProps } from '@mantine/core';
import { IntroWalkthrough } from './intro/IntroWalkthrough';
import { ConnectionWalkthrough } from './connection/ConnectionWalkthrough';
import { PrivateApiWalkthrough } from './privateApi/PrivateApiWalkthrough';
import { ConfigurationsWalkthrough } from './configurations/ConfigurationsWalkthrough';
import { PermissionsWalkthrough } from './permissions/PermissionsWalkthrough';
import { NotificationsWalkthrough } from './notifications/NotificationsWalkthrough';
import { useAppDispatch, useAppSelector } from '../../hooks';
import { toggleTutorialCompleted } from '../../actions/GeneralActions';
import { useBackground } from '../../hooks/UseBackground';

type StepItem = {
    component: React.ComponentType<Record<string, never>>;
    dependencies: Array<string>;
};

const FINISH_ERROR = 'Could not finish setup. Try again.';

export const WalkthroughLayout = ({ ...rest }: BoxProps): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const [step, setStep] = useState(0);
    const [finishing, setFinishing] = useState(false);
    const [finishError, setFinishError] = useState<{ message: string } | null>(null);
    const proxyService: string = useAppSelector(state => state.config.proxy_service ?? '');
    const password: string = useAppSelector(state => state.config.password ?? '');
    const passwordMutationStatus = useAppSelector(state => state.configMutations.password?.status);
    const passwordIsConfigured = passwordMutationStatus === 'confirmed' ||
        (password.length > 0 && passwordMutationStatus !== 'pending' && passwordMutationStatus !== 'failed');
    const bgColor = useBackground();
    const requirementId = useId();
    const finishErrorId = useId();
    const stepContentRef = useRef<HTMLDivElement>(null);
    const finishErrorRef = useRef<HTMLParagraphElement>(null);
    const finishOwnerRef = useRef<symbol | null>(null);
    const previousStepRef = useRef(step);

    // Links walkthrough steps and the values they rely on to be completed
    const steps: Array<StepItem> = [
        {
            component: IntroWalkthrough,
            dependencies: []
        },
        {
            component: PermissionsWalkthrough,
            dependencies: []
        },
        {
            component: NotificationsWalkthrough,
            dependencies: []
        },
        {
            component: ConnectionWalkthrough,
            dependencies: [proxyService, passwordIsConfigured ? 'configured' : '']
        },
        {
            component: PrivateApiWalkthrough,
            dependencies: []
        },
        {
            component: ConfigurationsWalkthrough,
            dependencies: []
        }
    ];

    const CurrentStep = steps[step].component;
    const requiresDependencies =
        steps[step].dependencies.filter(e => e.length > 0).length !== steps[step].dependencies.length;
    const showNext = step < steps.length && !requiresDependencies;
    const showPrevious = step > 0;
    const progressValue = Math.round(((step + 1) / steps.length) * 100);
    const missingRequirements = step === 3
        ? [
            !passwordIsConfigured ? 'save a server password' : null,
            proxyService.length === 0 ? 'choose and save a connection method' : null
        ].filter((value): value is string => value !== null)
        : [];

    // Make sure we start at the top
    useEffect(() => {
        window.scrollTo(0, 0);
    }, []);

    useEffect(() => {
        if (previousStepRef.current === step) return;
        previousStepRef.current = step;

        const heading = stepContentRef.current?.querySelector<HTMLElement>('h1');
        if (!heading) return;

        const reduceMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        heading.tabIndex = -1;
        heading.focus({ preventScroll: true });
        heading.scrollIntoView({
            behavior: reduceMotion ? 'auto' : 'smooth',
            block: 'start'
        });
    }, [step]);

    useEffect(() => {
        if (finishError) finishErrorRef.current?.focus();
    }, [finishError]);

    const finishSetup = async (): Promise<void> => {
        if (finishOwnerRef.current !== null) return;
        const owner = Symbol('walkthrough finish');
        finishOwnerRef.current = owner;
        setFinishing(true);
        setFinishError(null);
        try {
            await dispatch(toggleTutorialCompleted(true));
        } catch {
            if (finishOwnerRef.current === owner) {
                finishOwnerRef.current = null;
                setFinishing(false);
                setFinishError({ message: FINISH_ERROR });
            }
        }
    };

    const nextButton = (
        <Button
            type="button"
            disabled={!showNext || finishing}
            loading={finishing && step === steps.length - 1}
            aria-describedby={missingRequirements.length > 0
                ? requirementId
                : finishError ? finishErrorId : undefined}
            mt="20px"
            color="blue.9"
            onClick={() => {
                if (finishOwnerRef.current !== null) return;
                if (step === steps.length - 1) {
                    void finishSetup();
                } else {
                    setFinishError(null);
                    setStep(step + 1);
                }
            }}
        >
            {step === steps.length - 1 ? 'Finish' : 'Next'} &gt;
        </Button>
    );

    return (
        <Box p={12} {...rest}>
            <Box ref={stepContentRef} mb="80px">
                <CurrentStep />
                {missingRequirements.length > 0 ? (
                    <Text id={requirementId} role="note" mt="md" fw={600}>
                        Before continuing, {missingRequirements.join(' and ')}.
                    </Text>
                ) : null}
                {finishError ? (
                    <Text
                        ref={finishErrorRef}
                        id={finishErrorId}
                        role="alert"
                        tabIndex={-1}
                        c="red"
                        mt="md"
                    >
                        {finishError.message}
                    </Text>
                ) : null}
            </Box>
            <Box
                role="group"
                aria-label="Setup step controls"
                aria-busy={finishing}
                w="100%"
                h="80px"
                bg={bgColor}
                style={{ position: 'fixed', bottom: 0, left: 0 }}
            >
                <Divider />
                <Flex justify="space-between" align="center" mx={20}>
                    <Button
                        type="button"
                        disabled={!showPrevious || finishing}
                        mt="20px"
                        onClick={() => {
                            if (finishOwnerRef.current !== null) return;
                            setFinishError(null);
                            setStep(step - 1);
                        }}
                    >
                        &lt; Back
                    </Button>
                    <Stack w="70%">
                        <Progress.Root>
                            <Progress.Section
                                value={progressValue}
                                withAria={false}
                                role="progressbar"
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-valuenow={progressValue}
                                aria-label={`Setup progress: step ${step + 1} of ${steps.length}`}
                                aria-valuetext={`Step ${step + 1} of ${steps.length}`}
                            />
                        </Progress.Root>
                    </Stack>
                    {nextButton}
                </Flex>
            </Box>
        </Box>
    );
};
