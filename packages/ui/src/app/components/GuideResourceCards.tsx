import React from 'react';
import { Anchor, Box, Paper, Text } from '@mantine/core';
import { EXTERNAL_UI_LINKS } from '../linkManifest.mjs';

export interface GuideResource {
    url: string;
    title: string;
    body: string;
}

export const GUIDE_RESOURCE_INTRO =
    "These BlueBubbles resources cover compatible clients and the original BlueBubbles Server. Gator's setup screens and supported server options may differ.";

export const COMMON_GUIDE_RESOURCES = [
    {
        url: EXTERNAL_UI_LINKS.blueBubblesInstall,
        title: 'Installation Guide',
        body: 'The BlueBubbles installation guide shows the original server-and-client setup flow. Use this Gator walkthrough for server setup because its screens and connection options differ.'
    },
    {
        url: EXTERNAL_UI_LINKS.blueBubblesDocs,
        title: 'Documentation & User Guide',
        body: 'Browse the BlueBubbles documentation for compatible client features and general concepts. Use Gator\'s in-app guidance for server-specific settings.'
    },
    {
        url: EXTERNAL_UI_LINKS.blueBubblesFaq,
        title: 'FAQ',
        body: 'Check the BlueBubbles FAQ for common client and ecosystem questions. Some server answers describe features or setup options that differ in Gator.'
    },
    {
        url: EXTERNAL_UI_LINKS.blueBubblesWeb,
        title: 'BlueBubbles Web',
        body: 'Open the compatible BlueBubbles web client in a browser and connect it to this Gator server after setup. Keep Gator running on the server Mac.'
    }
] as const satisfies readonly GuideResource[];

interface GuideResourceCardsProps {
    resources: readonly GuideResource[];
    urlColor: 'dimmed' | 'dark.1';
    mt?: number;
}

export const GuideResourceCards = ({
    resources,
    urlColor,
    mt
}: GuideResourceCardsProps): React.JSX.Element => (
    <Box className='gator-responsive-three-column-grid' mt={mt}>
        {resources.map(resource => (
            <Paper className='gator-card-surface' key={resource.title} withBorder radius='md' p='md'>
                <Text fz='xs' c={urlColor} lineClamp={1}>{resource.url}</Text>
                <Anchor
                    href={resource.url}
                    target='_blank'
                    fw={600}
                    fz='lg'
                    mt={4}
                    mb={8}
                    style={{ display: 'inline-block' }}
                >
                    {resource.title}
                </Anchor>
                <Text fz='sm'>{resource.body}</Text>
            </Paper>
        ))}
    </Box>
);
