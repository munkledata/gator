import React from 'react';
import { useAppDispatch, useAppSelector } from '../hooks';
import { getPrivateApiRequirements } from '../utils/IpcUtils';
import {
    replacePrivateApiRequirements,
    type PrivateApiRequirementStatus
} from '../slices/RuntimeStatusSlice';
import { RequirementsCard } from './RequirementsCard';

export const PrivateApiRequirements = (): React.JSX.Element => {
    const dispatch = useAppDispatch();
    const requirements: PrivateApiRequirementStatus[] = useAppSelector(
        state => state.runtimeStatus.privateApiRequirements
    );
    const [showProgress, setShowProgress] = React.useState(false);
    const [refreshError, setRefreshError] = React.useState<string | null>(null);

    const refreshRequirements = async (): Promise<void> => {
        setShowProgress(true);
        setRefreshError(null);
        try {
            const refreshedRequirements = await getPrivateApiRequirements();
            dispatch(replacePrivateApiRequirements(refreshedRequirements));
        } catch {
            setRefreshError('Unable to check Private API requirements.');
        } finally {
            setShowProgress(false);
        }
    };

    return (
        <RequirementsCard
            title='Private API Requirements'
            headingLevel={3}
            maxWidth='325px'
            items={requirements}
            busy={showProgress}
            refreshing={showProgress}
            error={refreshError}
            refreshLabel='Refresh Private API requirements'
            onRefresh={() => void refreshRequirements()}
            iconFocusable='false'
        />
    );
};
