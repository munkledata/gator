import React from 'react';
import {
    Box,
    Text,
    Divider,
    Anchor
} from '@mantine/core';
import { FcmServiceAccountField } from '../../components/fields/FcmServiceAccountField';
import { WebPushField } from '../../components/fields/WebPushField';
import { PageTitle } from '../../components/PageHeading';

export const NotificationsLayout = (): React.JSX.Element => {
    return (
        <Box p={32}>
            <PageTitle>Notifications</PageTitle>
            <Divider orientation='horizontal' />

            <Text fz='md' mt={20} mb={20}>
                Gator delivers push notifications through <strong>Firebase Cloud Messaging</strong> (HTTP&nbsp;v1).
                Phones accept pushes only from the Firebase project their app was built with, so upload that
                project&apos;s service account below. Your private key stays on this Mac and is never shared with clients.
            </Text>

            <FcmServiceAccountField />

            <Divider orientation='horizontal' my={28} />

            <WebPushField />

            <Text fz='sm' mt={20}>
                <Anchor href='https://docs.bluebubbles.app' target='_blank'>Learn more in the documentation &rarr;</Anchor>
            </Text>
        </Box>
    );
};
