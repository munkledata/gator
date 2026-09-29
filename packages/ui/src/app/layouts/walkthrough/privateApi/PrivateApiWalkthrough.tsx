import React from 'react';
import {
    Box,
    Text,
    Alert
} from '@mantine/core';
import { PrivateApiField } from '../../../components/fields/PrivateApiField';
import { PageTitle, SectionTitle } from '../../../components/PageHeading';


export const PrivateApiWalkthrough = (): React.JSX.Element => {
    return (
        <Box>
            <Box px={20}>
                <PageTitle>Legacy Private API Mode</PageTitle>
                <Text fz='md' mt={20}>
                    Gator no longer provides the legacy all-purpose Messages and FaceTime interfaces. This build does
                    include one reviewed Messages helper, limited to separately approved features. Each supported feature
                    is enabled independently. No reviewed FaceTime helper is included.
                </Text>
                <Text fz='md' mt={20}>
                    The reviewed Messages helper has separate documented Mac requirements. This legacy switch neither
                    controls that helper nor changes its System Integrity Protection (SIP) or AMFI requirements.
                </Text>
                <SectionTitle mt={20}>Saved configuration</SectionTitle>
                <Alert color='blue' variant='light' mt={8}>
                    An older saved setting controls only the retired all-purpose mode. You may turn it off; doing so does
                    not disable the reviewed Messages features in this build.
                </Alert>
                <Box mt={16} />
                <PrivateApiField />
            </Box>
        </Box>
    );
};
