import { adminContractClient } from 'lib/adminContractClient';
import { showSuccessToast } from '../utils/ToastUtils';

export const clearAlerts = async (): Promise<void> => {
    await adminContractClient.clearAlerts();
    showSuccessToast({
        id: 'alerts',
        description: 'Successfully cleared Alerts!'
    });
};


export const markAlertsAsRead = async (alertIds: Array<string | number>): Promise<void> => {
    await adminContractClient.markAlertsAsRead({ ids: alertIds.map(String) });
};
