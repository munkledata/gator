import React from 'react';
import { Alert, Button, Center, Group, Loader, Stack, Text } from '@mantine/core';

import { Navigation } from './containers/navigation/Navigation';
import { useAppDispatch, useAppSelector } from './hooks';
import {
    bootstrapApplication,
    RESOURCE_ERRORS,
    RESOURCE_LABELS,
    selectBootstrapPhase,
    selectProblemBootstrapResources,
    type BootstrapResource
} from './bootstrap';
import { CapabilityMatrixProvider } from './capabilities';

const Setup = React.lazy(() => import('./containers/setup/Setup')
    .then(module => ({ default: module.Setup })));

interface BootstrapLoadingProps {
    configKnown: boolean;
}

const BootstrapLoading = ({ configKnown }: BootstrapLoadingProps): React.JSX.Element => (
    <Center mih="100vh">
        <Stack align="center" gap="sm" role="status" aria-live="polite">
            <Loader aria-hidden="true" />
            <Text>
                {configKnown
                    ? 'Loading remaining Gator startup information…'
                    : 'Loading Gator configuration…'}
            </Text>
        </Stack>
    </Center>
);

interface BootstrapProblemProps {
    problemResources: BootstrapResource[];
    retrying: boolean;
    onRetry: () => void;
    blocking: boolean;
}

const BootstrapProblem = ({
    problemResources,
    retrying,
    onRetry,
    blocking
}: BootstrapProblemProps): React.JSX.Element => {
    const resources = useAppSelector(state => state.bootstrap.resources);
    const alert = (
        <Alert
            role="alert"
            title={blocking ? 'Gator could not finish starting' : 'Some startup checks need attention'}
            color={blocking ? 'red' : 'yellow'}
            variant="filled"
        >
            <Text fz="sm">
                {blocking
                    ? 'The saved setup state is unknown, so Gator has not opened the setup wizard or dashboard.'
                    : 'Gator is usable, but the following startup checks need attention.'}
            </Text>
            <ul>
                {problemResources.map(resource => (
                    <li key={resource}>
                        <strong>{RESOURCE_LABELS[resource]}:</strong>{' '}
                        {resources[resource].error ?? (
                            resources[resource].diagnostics.length > 0
                                ? resources[resource].diagnostics.join(' ')
                                : resource === 'config'
                                    ? 'The saved setup state is unavailable.'
                                    : RESOURCE_ERRORS[resource]
                        )}
                        {resources[resource].error && resources[resource].diagnostics.length > 0
                            ? ` (${resources[resource].diagnostics.join(', ')})`
                            : null}
                    </li>
                ))}
            </ul>
            <Group justify="flex-end">
                <Button
                    type="button"
                    color={blocking ? 'red' : 'yellow'}
                    variant="white"
                    loading={retrying}
                    onClick={onRetry}
                >
                    Retry startup checks
                </Button>
            </Group>
        </Alert>
    );

    if (blocking) {
        return <Center mih="100vh" p="md"><Stack maw={640}>{alert}</Stack></Center>;
    }
    return (
        <div style={{ position: 'fixed', top: 16, right: 16, width: 'min(32rem, calc(100vw - 32px))', zIndex: 1000 }}>
            {alert}
        </div>
    );
};

export const AppBootstrapGate = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const bootstrapPhase = useAppSelector(selectBootstrapPhase);
    const problemResources = useAppSelector(selectProblemBootstrapResources);
    const bootstrapResources = useAppSelector(state => state.bootstrap.resources);
    const setupState = useAppSelector(state => state.config.setup_state);
    const configWriteAwaitingSettlement = useAppSelector(state => state.bootstrap.configWriteAwaitingSettlement);
    const setupStateKnown = setupState === 'complete' || setupState === 'required';

    if (bootstrapPhase === 'idle' || bootstrapPhase === 'loading') {
        const configStatus = bootstrapResources.config.status;
        return <BootstrapLoading configKnown={configStatus === 'ready' || configStatus === 'degraded'} />;
    }

    const blocking = bootstrapPhase === 'error' || !setupStateKnown;
    const displayedProblemResources: BootstrapResource[] = setupStateKnown
        ? problemResources
        : ['config', ...problemResources.filter(resource => resource !== 'config')];
    const retrying = displayedProblemResources.some(resource => bootstrapResources[resource].retrying);
    const retry = (): void => {
        void dispatch(bootstrapApplication(displayedProblemResources));
    };

    if (blocking) {
        return (
            <BootstrapProblem
                problemResources={displayedProblemResources}
                retrying={retrying}
                onRetry={retry}
                blocking={true}
            />
        );
    }

    return (
        <CapabilityMatrixProvider>
            {configWriteAwaitingSettlement ? (
                <div style={{ position: 'fixed', bottom: 16, right: 16, width: 'min(32rem, calc(100vw - 32px))', zIndex: 1000 }}>
                    <Alert title="Waiting for a settings change" color="yellow" variant="filled">
                        A settings change is taking longer than expected. Its outcome is not yet confirmed.
                        Later changes are waiting for it to finish. Check for a confirmation prompt on the server Mac;
                        do not repeat the change while it is pending.
                    </Alert>
                </div>
            ) : null}
            {bootstrapPhase === 'degraded' ? (
                <BootstrapProblem
                    problemResources={displayedProblemResources}
                    retrying={retrying}
                    onRetry={retry}
                    blocking={false}
                />
            ) : null}
            {setupState === 'complete' ? <Navigation /> : (
                <React.Suspense fallback={<BootstrapLoading configKnown={true} />}>
                    <Setup />
                </React.Suspense>
            )}
        </CapabilityMatrixProvider>
    );
};

const App = (): React.JSX.Element => {
    const dispatch = useAppDispatch();

    React.useEffect(() => {
        void dispatch(bootstrapApplication());
    }, [dispatch]);

    return <AppBootstrapGate />;
};

export default App;
