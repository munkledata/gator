import React from 'react';
import {
    Box,
    Text,
    Stack,
    Alert
} from '@mantine/core';
import { ProxySetupField } from '../../../components/fields/ProxySetupField';
import { useAppSelector } from '../../../hooks';
import { ServerPasswordField } from '../../../components/fields/ServerPasswordField';
import { CloudflareDdnsField } from 'app/components/fields/CloudflareDdnsField';
import { PageTitle, SectionTitle } from '../../../components/PageHeading';

export const ConnectionWalkthrough = (): React.JSX.Element => {
    const proxyService: string = (useAppSelector(state => state.config.proxy_service) ?? '').toLowerCase().replace(' ', '-');

    return (
        <Box>
            <Box px={20}>
                <PageTitle>Connection Setup</PageTitle>
                <Text fz='md' mt={20}>
                    Choose how clients will connect to this Gator server. LAN URL keeps connections on your local
                    network and does not require a public tunnel. For remote access, configure Dynamic DNS / Custom URL
                    or use Zrok. Zrok creates a public tunnel and routes your server traffic through its service.
                </Text>
                <Text fz='md' mt={20}>
                    To protect your Gator server, we have set up password-based authentication. Each client must provide
                    the password to use the Gator Server API.
                </Text>
                <Text fz='md' mt={20}>
                    Below, set a password and choose a connection mode.
                </Text>

                <SectionTitle mt={20}>Configurations</SectionTitle>
                <Alert color='blue' variant='light' mt={8}>
                    To continue, set a password and choose a connection mode.
                </Alert>

                <Stack p={20}>
                    <ServerPasswordField errorOnEmpty={true} />
                    <ProxySetupField />
                    {(proxyService === 'zrok') ? (
                        <>
                            <Box style={{ flex: 1 }} />
                            <Box
                                role='note'
                                p='md'
                                className='semantic-blue-note'
                            >
                                <Text>
                                    Zrok uses the v2 profile already enrolled on this Mac. A v1 profile is not
                                    reused. Gator creates open public shares only. The provider-assigned URL is
                                    not reserved and may change whenever the share stops or Gator restarts. This
                                    activation flow never requests or stores an enrollment token, and it does not
                                    alter names in your profile.
                                </Text>
                            </Box>
                        </>
                    ) : null}
                    {(proxyService === 'dynamic-dns') ? (
                        <>
                            <Box style={{ flex: 1 }} />
                            <CloudflareDdnsField />
                        </>
                    ) : null}
                </Stack>
            </Box>
        </Box>
    );
};
