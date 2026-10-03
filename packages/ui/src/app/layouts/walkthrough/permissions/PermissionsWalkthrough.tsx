import React from 'react';
import {
    Box,
    Text
} from '@mantine/core';
import { PermissionRequirements } from '../../../components/PermissionRequirements';
import { PageTitle, SectionTitle } from '../../../components/PageHeading';

export const PermissionsWalkthrough = (): React.JSX.Element => {
    return (
        <Box>
            <Box px={20}>
                <PageTitle>Permissions</PageTitle>
                <Text fz='md' mt={20}>
                    Gator requires <strong>Full Disk Access</strong> to read the Messages database and detect new iMessage
                    activity. Accessibility is optional and is not required for basic messaging.
                </Text>
                <Text fz='md' mt={20}>
                    The permission check below reports this Mac&apos;s current status. Full Disk Access must pass before
                    Gator can read or serve iMessage data.
                </Text>
                <Text fz='md' mt={20}>
                    Contacts access is optional and requested separately. After setup, open Contacts in this desktop
                    app, choose Permissions &gt; Request Permission, and approve the macOS prompt. If access was denied,
                    enable Gator in System Settings &gt; Privacy &amp; Security &gt; Contacts, then refresh the status.
                    Phones and remote browsers cannot open this Mac privacy prompt.
                </Text>
                <Box my={12} />
                <PermissionRequirements />
                <SectionTitle my={20}>Quick Guide</SectionTitle>
                <Text fz='md' mt={20}>
                    Use the labelled settings shortcuts to open the relevant System Settings page. Opening a shortcut
                    does not grant access. For Full Disk Access, turn on Gator in the app list. If Gator is not listed,
                    use the add button and choose Gator from Applications.
                </Text>
                <Text fz='md' mt={12}>
                    Return to Gator and choose Refresh macOS permissions. If macOS asks you to quit and reopen Gator
                    after changing Full Disk Access, do so before continuing.
                </Text>
            </Box>
        </Box>
    );
};
