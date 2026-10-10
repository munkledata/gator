import React from 'react';
import {
    Box,
    Text
} from '@mantine/core';
import { FcmServiceAccountField } from '../../../components/fields/FcmServiceAccountField';
import { PageTitle } from '../../../components/PageHeading';

export const NotificationsWalkthrough = (): React.JSX.Element => {
    return (
        <Box>
            <Box px={20}>
                <PageTitle>Notifications</PageTitle>
                <Text fz='md' mt={20} mb={20}>
                    Gator uses <strong>Firebase Cloud Messaging</strong> (HTTP&nbsp;v1) to push notifications to
                    your devices. Phones accept pushes only from the Firebase project their app was built with, so
                    upload that project&apos;s service account below. You can also do this later from the Notifications
                    page. Your private key never leaves this Mac.
                </Text>

                <FcmServiceAccountField />
            </Box>
        </Box>
    );
};
