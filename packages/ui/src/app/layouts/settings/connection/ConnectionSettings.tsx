import React, { useId, useState } from 'react';
import {
    Divider,
    Stack,
    Text,
    Box,
    Flex,
    Button,
    ActionIcon,
    Popover,
} from '@mantine/core';
import { AiOutlineInfoCircle } from 'app/components/UiIcon';
import { useAppSelector } from '../../../hooks';
import { ProxySetupField } from '../../../components/fields/ProxySetupField';
import { ServerPasswordField } from '../../../components/fields/ServerPasswordField';
import { LocalPortField } from '../../../components/fields/LocalPortField';
import { TlsField } from '../../../components/fields/TlsField';
import { ZrokDisableField } from 'app/components/fields/ZrokDisableField';
import { CloudflareDdnsField } from 'app/components/fields/CloudflareDdnsField';
import { SectionTitle } from '../../../components/PageHeading';


export const ConnectionSettings = (): React.JSX.Element => {
    const proxyService: string = (useAppSelector(state => state.config.proxy_service) ?? '').toLowerCase().replace(' ', '-');
    const [tlsExpanded, setTlsExpanded] = useState(false);
    const tlsControlId = useId();
    const tlsPanelId = useId();

    return (
        <Stack p={20}>
            <Flex direction='row' justify='flex-start' align='center'>
                <SectionTitle>Connection Settings</SectionTitle>
                <Popover withArrow>
                    <Popover.Target>
                        <ActionIcon
                            type='button'
                            variant='subtle'
                            ml={8}
                            aria-label='About connection settings'
                        >
                            <AiOutlineInfoCircle aria-hidden='true' focusable='false' />
                        </ActionIcon>
                    </Popover.Target>
                    <Popover.Dropdown>
                        <Text fw={600} mb="xs">Information</Text>
                        <Box>
                            <Text>
                                These settings will determine how your clients will connect to the server
                            </Text>
                        </Box>
                    </Popover.Dropdown>
                </Popover>
            </Flex>
            <Divider orientation='horizontal' />
            <Box style={{ flex: 1 }} />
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
                    <ZrokDisableField />
                </>
            ) : null}

            {(proxyService === 'dynamic-dns') ? (
                <>
                    <Box style={{ flex: 1 }} />
                    <CloudflareDdnsField />
                </>
            ) : null}


            <Box style={{ flex: 1 }} />
            <Divider orientation='horizontal' />
            <ServerPasswordField />
            <LocalPortField />

            <Box style={{ flex: 1 }} />
            <Button
                type='button'
                variant='default'
                fullWidth
                justify='space-between'
                id={tlsControlId}
                aria-controls={tlsPanelId}
                aria-expanded={tlsExpanded}
                onClick={() => setTlsExpanded(expanded => !expanded)}
            >
                <Box component='span' ta='left' w='15em' style={{ flex: 1 }}>
                    TLS / HTTPS
                </Box>
                <Text component='span' aria-hidden='true'>{tlsExpanded ? '−' : '+'}</Text>
            </Button>
            <Box
                id={tlsPanelId}
                role='region'
                aria-labelledby={tlsControlId}
                hidden={!tlsExpanded}
                pb={16}
            >
                <TlsField />
            </Box>
        </Stack>
    );
};
