import React from 'react';
import { useAppDispatch, useAppSelector } from '../hooks';
import { getPrivateApiRequirements } from '../utils/IpcUtils';
import {
    replacePrivateApiRequirements,
    type PrivateApiRequirementStatus
} from '../slices/RuntimeStatusSlice';
import { RequirementsCard } from './RequirementsCard';

const PRIVATE_API_REQUIREMENTS_VISIBLE_TIMEOUT_MS = 4_000;

type PrivateApiRequirementsResult = Awaited<ReturnType<typeof getPrivateApiRequirements>>;

/**
 * Release the visible wait without claiming that the underlying read was cancelled. Promise.race
 * keeps observing the physical request, and a late settlement cannot resettle the returned promise.
 */
const withPrivateApiRequirementsVisibleTimeout = async (
    request: Promise<PrivateApiRequirementsResult>
): Promise<PrivateApiRequirementsResult> => {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
        timeoutId = setTimeout(() => reject(new Error()), PRIVATE_API_REQUIREMENTS_VISIBLE_TIMEOUT_MS);
    });
    try {
        return await Promise.race([request, timeout]);
    } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
};

export const PrivateApiRequirements = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const requirements: PrivateApiRequirementStatus[] = useAppSelector(
        state => state.runtimeStatus.privateApiRequirements
    );
    const [showProgress, setShowProgress] = React.useState(false);
    const [refreshError, setRefreshError] = React.useState<string | null>(null);
    const requestGenerationRef = React.useRef(0);
    const activeRequestRef = React.useRef<{ generation: number } | null>(null);

    const refreshRequirements = async (): Promise<void> => {
        if (activeRequestRef.current !== null) return;
        const generation = ++requestGenerationRef.current;
        activeRequestRef.current = { generation };
        setShowProgress(true);
        setRefreshError(null);
        try {
            const refreshedRequirements = await withPrivateApiRequirementsVisibleTimeout(
                Promise.resolve().then(() => getPrivateApiRequirements())
            );
            if (generation !== requestGenerationRef.current) return;
            dispatch(replacePrivateApiRequirements(refreshedRequirements));
        } catch {
            if (generation !== requestGenerationRef.current) return;
            setRefreshError('Unable to check legacy Private API requirements.');
        } finally {
            if (activeRequestRef.current?.generation === generation && generation === requestGenerationRef.current) {
                activeRequestRef.current = null;
                setShowProgress(false);
            }
        }
    };

    React.useEffect(
        () => () => {
            requestGenerationRef.current += 1;
            activeRequestRef.current = null;
        },
        []
    );

    return (
        <RequirementsCard
            title='Legacy Private API Requirements'
            headingLevel={3}
            maxWidth='325px'
            items={requirements}
            busy={showProgress}
            refreshing={showProgress}
            error={refreshError}
            refreshLabel='Refresh legacy Private API requirements'
            onRefresh={() => void refreshRequirements()}
            iconFocusable='false'
        />
    );
};
