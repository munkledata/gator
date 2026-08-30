import React from 'react';
import { Box, Divider, Group } from '@mantine/core';
import { ConnectionSettings } from './connection/ConnectionSettings';
import { FeatureSettings } from './features/FeatureSettings';
import { PrivateApiSettings } from './privateApi/PrivateApiSettings';
import { ResetSettings } from './reset/ResetSettings';
import { PermissionRequirements } from '../../components/PermissionRequirements';
import { AttachmentCacheBox } from 'app/components/AttachmentCacheBox';
import { PageTitle, SectionTitle } from '../../components/PageHeading';


export const SettingsLayout = (): React.JSX.Element => {
    return (
        <section>
            <Box p={12} style={{ borderRadius: 10 }}>
                <PageTitle m={20}>Settings</PageTitle>
                <ConnectionSettings />
                <PrivateApiSettings />
                <FeatureSettings />
                <Group align='flex-start' p={20} style={{ flexWrap: 'wrap' }}>
                    <Box>
                        <SectionTitle>Permission Status</SectionTitle>
                        <Divider orientation='horizontal' my={12}/>
                        <PermissionRequirements headingLevel={3} />
                    </Box>
                    <Box pl={20}>
                        <SectionTitle>Attachment Management</SectionTitle>
                        <Divider orientation='horizontal' my={12}/>
                        <AttachmentCacheBox />
                    </Box>
                </Group>

                <ResetSettings />
            </Box>
        </section>
    );
};
