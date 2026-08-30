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
                <PageTitle>Private API (Retired)</PageTitle>
                <Text fz='md' mt={20}>
                    Gator does not package or inject the historical Messages and FaceTime helper libraries because their
                    exact source and reproducible build inputs are unavailable. A checksum alone cannot establish what
                    opaque native code does, so the controls remain unavailable and the supported fallbacks stay active.
                </Text>
                <Text fz='md' mt={20}>
                    Do not disable System Integrity Protection (SIP) or reduce AMFI/library-validation protections for
                    Gator. Those changes weaken macOS and cannot make a retired helper available.
                </Text>
                <SectionTitle mt={20}>Saved configuration</SectionTitle>
                <Alert color='blue' variant='light' mt={8}>
                    A setting saved by an older installation has no helper target and no injection effect. You may turn an
                    old enabled setting off; this build will not let you enable it.
                </Alert>
                <Box mt={16} />
                <PrivateApiField />
            </Box>
        </Box>
    );
};
