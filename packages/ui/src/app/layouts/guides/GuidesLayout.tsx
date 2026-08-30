import React from 'react';
import {
    Box,
    Divider,
    Stack,
    Text
} from '@mantine/core';
import { PageTitle } from '../../components/PageHeading';
import {
    COMMON_GUIDE_RESOURCES,
    GUIDE_RESOURCE_INTRO,
    GuideResourceCards,
    type GuideResource
} from '../../components/GuideResourceCards';

const GUIDES: readonly GuideResource[] = COMMON_GUIDE_RESOURCES;

export const GuidesLayout = (): React.JSX.Element => {
    return (
        <Box p={12} style={{ borderRadius: 10 }}>
            <Stack p={20}>
                <PageTitle>Help Guides &amp; FAQ</PageTitle>
                <Divider orientation='horizontal' />
                <Text fz='md' my={8}>
                    {GUIDE_RESOURCE_INTRO}
                </Text>
                <GuideResourceCards resources={GUIDES} urlColor='dimmed' mt={8} />
            </Stack>
        </Box>
    );
};
