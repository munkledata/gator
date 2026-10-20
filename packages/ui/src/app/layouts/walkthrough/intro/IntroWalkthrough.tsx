import React from 'react';
import { Box, Text } from '@mantine/core';
import { PageTitle, SectionTitle } from '../../../components/PageHeading';
import {
    COMMON_GUIDE_RESOURCES,
    GUIDE_RESOURCE_INTRO,
    GuideResourceCards
} from '../../../components/GuideResourceCards';

export const IntroWalkthrough = (): React.JSX.Element => {
    return (
        <Box>
            <Box px={20}>
                <PageTitle>Welcome to Gator!</PageTitle>
                <Text fz="md" mt={20}>
                    Hey there, and welcome to the Gator Server! For starters, Gator lets you use iMessage on your
                    Android phone through the Gator app. This server app is the hub for all your connected devices,
                    allowing you to send messages and receive notifications as you would on an Apple device.
                </Text>
                <SectionTitle mt={40}>
                    Useful Resources
                </SectionTitle>
                <Text fz="md" my={20}>
                    {GUIDE_RESOURCE_INTRO}
                </Text>
                <GuideResourceCards resources={COMMON_GUIDE_RESOURCES} urlColor='dark.1' />
            </Box>
        </Box>
    );
};
