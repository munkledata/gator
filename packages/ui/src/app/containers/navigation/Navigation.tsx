import React from 'react';
import {
    AppShell,
    Box,
    Badge,
    Burger,
    Drawer,
    Flex,
    Stack,
    Text,
    FlexProps,
    Button
} from '@mantine/core';
import { FaGoogle } from 'app/components/UiIcon';
import {
    getDaemonConnectionState,
    subscribeDaemonConnection,
    type DaemonConnectionState
} from 'lib/daemonConnection';

import logo from '../../../images/logo/icon-64.png';
import './styles.css';

import { useAppSelector } from '../../hooks';
import { NotificationItem } from '../../slices/NotificationsSlice';
import { UI_ROUTES } from '../../linkManifest.mjs';
import { PageTitle } from '../../components/PageHeading';

const SettingsLayout = React.lazy(() => import('../../layouts/settings/SettingsLayout')
    .then(module => ({ default: module.SettingsLayout })));
const LogsLayout = React.lazy(() => import('../../layouts/logs/LogsLayout')
    .then(module => ({ default: module.LogsLayout })));
const ContactsLayout = React.lazy(() => import('../../layouts/contacts/ContactsLayout')
    .then(module => ({ default: module.ContactsLayout })));
const NotificationsLayout = React.lazy(() => import('../../layouts/notifications/NotificationsLayout')
    .then(module => ({ default: module.NotificationsLayout })));
const AlertsLayout = React.lazy(() => import('../../layouts/alerts/AlertsLayout')
    .then(module => ({ default: module.AlertsLayout })));
const DevicesLayout = React.lazy(() => import('../../layouts/devices/DevicesLayout')
    .then(module => ({ default: module.DevicesLayout })));
const RcsLayout = React.lazy(() => import('../../layouts/rcs/RcsLayout')
    .then(module => ({ default: module.RcsLayout })));
const ScheduledMessagesLayout = React.lazy(() => import('../../layouts/scheduledMessages/ScheduledMessagesLayout')
    .then(module => ({ default: module.ScheduledMessagesLayout })));
const ApiLayout = React.lazy(() => import('../../layouts/api/ApiLayout')
    .then(module => ({ default: module.ApiLayout })));
const GuidesLayout = React.lazy(() => import('../../layouts/guides/GuidesLayout')
    .then(module => ({ default: module.GuidesLayout })));
const HomeLayout = React.lazy(() => import('../../layouts/home/HomeLayout')
    .then(module => ({ default: module.HomeLayout })));

type UiRouteId = typeof UI_ROUTES[number]['id'];
type UiRouteIcon = typeof UI_ROUTES[number]['icon'];

const RouteComponents = {
    home: HomeLayout,
    contacts: ContactsLayout,
    devices: DevicesLayout,
    rcs: RcsLayout,
    notifications: NotificationsLayout,
    alerts: AlertsLayout,
    scheduledMessages: ScheduledMessagesLayout,
    webhooks: ApiLayout,
    logs: LogsLayout,
    guides: GuidesLayout,
    settings: SettingsLayout
} satisfies Record<UiRouteId, React.LazyExoticComponent<React.ComponentType>>;

type SpriteNavIcon = Exclude<UiRouteIcon, 'notifications'>;

const NavIcon = ({ icon }: { icon: SpriteNavIcon }): React.JSX.Element => {
    const feather = icon === 'home' || icon === 'alerts' || icon === 'settings';
    const viewBox = feather
        ? '0 0 24 24'
        : (icon === 'webhooks' || icon === 'logs' ? '0 0 1024 1024' : '0 0 16 16');
    return (
        <svg
            viewBox={viewBox}
            fill={feather ? 'none' : 'currentColor'}
            stroke="currentColor"
            strokeWidth={feather ? 2 : 0}
            strokeLinecap={feather ? 'round' : undefined}
            strokeLinejoin={feather ? 'round' : undefined}
            width={18}
            height={18}
            aria-hidden="true"
            focusable="false"
            xmlns="http://www.w3.org/2000/svg"
        >
            <use href={`#nav-icon-${icon}`} />
        </svg>
    );
};

interface NavigationProps {
    onRouteRetry?: () => void;
}

const reloadPage = (): void => window.location.reload();
const routeHref = (path: string): string => `#${path}`;
const desktopNavigationQuery = '(min-width: 48em)';

const readHashPath = (): string => {
    const [hashPath = ''] = window.location.hash.slice(1).split(/[?#]/, 1);
    const rootedPath = hashPath.startsWith('/') ? hashPath : `/${hashPath}`;
    let decodedPath = rootedPath;
    try {
        decodedPath = rootedPath
            .split('/')
            .map(segment => decodeURIComponent(segment).replaceAll('/', '%2F'))
            .join('/');
    } catch {
        // A malformed escape cannot match one of the reviewed static routes.
    }
    const pathWithoutTrailingSlash = (decodedPath.length > 1
        ? decodedPath.replace(/\/+$/, '')
        : decodedPath) || '/';
    return pathWithoutTrailingSlash.toLowerCase();
};

const subscribeToHashPath = (onStoreChange: () => void): (() => void) => {
    window.addEventListener('hashchange', onStoreChange);
    return () => window.removeEventListener('hashchange', onStoreChange);
};

const useHashPath = (): string => React.useSyncExternalStore(
    subscribeToHashPath,
    readHashPath,
    () => '/'
);

export const Navigation = ({ onRouteRetry = reloadPage }: NavigationProps): React.JSX.Element => {
    const [mobileNavigationOpen, setMobileNavigationOpen] = React.useState(false);
    React.useEffect(() => {
        const desktopNavigation = window.matchMedia(desktopNavigationQuery);
        const closeMobileNavigationOnDesktop = (event: MediaQueryListEvent): void => {
            if (event.matches) setMobileNavigationOpen(false);
        };
        if (desktopNavigation.matches) setMobileNavigationOpen(false);
        desktopNavigation.addEventListener('change', closeMobileNavigationOnDesktop);
        return () => desktopNavigation.removeEventListener('change', closeMobileNavigationOnDesktop);
    }, []);
    const focusMainContent = (event: React.MouseEvent<HTMLAnchorElement>): void => {
        event.preventDefault();
        document.getElementById('main-content')?.focus();
    };
    const closeMobileNavigation = (): void => setMobileNavigationOpen(false);

    return (
        <Box mih="100vh">
            <a className="skip-link" href="#main-content" onClick={focusMainContent}>
                Skip to main content
            </a>
            <AppShell
                header={{ height: { base: 64, sm: 0 } }}
                navbar={{ width: 256, breakpoint: 'sm', collapsed: { mobile: true } }}
                padding="md"
                mih="100vh"
            >
                <AppShell.Header hiddenFrom="sm">
                    <Flex h="100%" align="center" justify="space-between" px="md">
                        <Flex align="center" gap={10}>
                            <img src={logo} className="logo" alt="" height={40} />
                            <Text fz="xl" fw={700}>Gator</Text>
                            <ConnectionBadge />
                        </Flex>
                        <Burger
                            type="button"
                            opened={mobileNavigationOpen}
                            aria-label={mobileNavigationOpen
                                ? 'Close primary navigation'
                                : 'Open primary navigation'}
                            aria-expanded={mobileNavigationOpen}
                            aria-controls="mobile-primary-navigation"
                            onClick={() => setMobileNavigationOpen(open => !open)}
                        />
                    </Flex>
                </AppShell.Header>

                <AppShell.Navbar visibleFrom="sm" aria-label="Primary navigation">
                    <NavigationBrand />
                    <NavigationLinks />
                </AppShell.Navbar>

                <AppShell.Main
                    id="main-content"
                    tabIndex={-1}
                    aria-label="Main content"
                >
                    <RouteContent onRetry={onRouteRetry} />
                </AppShell.Main>

                <Drawer
                    opened={mobileNavigationOpen}
                    onClose={closeMobileNavigation}
                    title="Primary navigation"
                    position="left"
                    size={256}
                    closeButtonProps={{ 'aria-label': 'Close primary navigation' }}
                    closeOnEscape
                    trapFocus
                    returnFocus
                >
                    <Box
                        component="nav"
                        id="mobile-primary-navigation"
                        aria-label="Primary navigation"
                    >
                        <NavigationLinks onNavigate={closeMobileNavigation} />
                    </Box>
                </Drawer>
            </AppShell>
        </Box>
    );
};

export const RouteLoadingFallback = (): React.JSX.Element => (
    <p role="status" aria-live="polite">Loading page…</p>
);

interface RouteErrorBoundaryProps extends React.PropsWithChildren {
    onRetry: () => void;
}

interface RouteErrorBoundaryState {
    failed: boolean;
}

class RouteErrorBoundary extends React.Component<RouteErrorBoundaryProps, RouteErrorBoundaryState> {
    state: RouteErrorBoundaryState = { failed: false };

    static getDerivedStateFromError(): RouteErrorBoundaryState {
        return { failed: true };
    }

    render(): React.ReactNode {
        if (this.state.failed) {
            return (
                <Box role="alert" aria-live="assertive" p="xl">
                    <Text component="h1" fz="xl" fw={700}>Page failed to load</Text>
                    <Text mt="xs">Reload the app to try loading this page again.</Text>
                    <Button type="button" mt="md" onClick={this.props.onRetry}>Reload page</Button>
                </Box>
            );
        }
        return this.props.children;
    }
}

const RouteContent = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => {
    const path = useHashPath();
    const route = UI_ROUTES.find(candidate => candidate.path === path);
    const RouteComponent = route ? RouteComponents[route.id] : null;
    return (
        <RouteErrorBoundary key={path} onRetry={onRetry}>
            <React.Suspense fallback={<RouteLoadingFallback />}>
                {RouteComponent ? <RouteComponent /> : <UnknownRoute />}
            </React.Suspense>
        </RouteErrorBoundary>
    );
};

const UnknownRoute = (): React.JSX.Element => (
    <Box p="xl">
        <PageTitle>Page not found</PageTitle>
        <Text mt="xs">That dashboard page does not exist.</Text>
        <Button component="a" href={routeHref('/')} mt="md" variant="default">
            Return to Home
        </Button>
    </Box>
);

const NavigationBrand = (): React.JSX.Element => (
    <Flex h={64} align="center" px="md" gap={10} justify="flex-start">
        <img src={logo} className="logo" alt="" height={40} />
        <Text fz="xl" fw={700}>Gator</Text>
        <ConnectionBadge />
    </Flex>
);

const CONNECTION_LABELS = {
    connecting: 'Connecting…',
    connected: 'Connected',
    reconnecting: 'Reconnecting…'
} as const satisfies Record<DaemonConnectionState, string>;

/**
 * Whether the dashboard's live connection to the server is up. A status region, so a screen reader
 * reads its text and announces a change politely, without interrupting.
 */
const ConnectionBadge = (): React.JSX.Element => {
    const state = React.useSyncExternalStore(subscribeDaemonConnection, getDaemonConnectionState);
    return (
        <Badge
            role="status"
            aria-live="polite"
            size="sm"
            tt="none"
            variant="light"
            color={state === 'connected' ? 'green' : 'yellow'}
        >
            {CONNECTION_LABELS[state]}
        </Badge>
    );
};

const NavigationLinks = ({ onNavigate }: { onNavigate?: () => void }): React.JSX.Element => {
    const notifications: Array<NotificationItem> = useAppSelector(state => state.notificationStore.notifications);
    const unreadCount = notifications.filter(e => !e.read).length;
    const path = useHashPath();
    return (
        <Stack gap={2} px="xs" mt={4}>
            {UI_ROUTES.map(route => {
                const active = path === route.path;
                return (
                    <a
                        key={route.id}
                        href={routeHref(route.path)}
                        aria-current={active ? 'page' : undefined}
                        onClick={onNavigate}
                        style={{ textDecoration: 'none', color: 'inherit' }}
                    >
                        <NavItem
                            active={active}
                            icon={route.icon}
                            badge={route.id === 'alerts' ? unreadCount : 0}
                        >
                            {route.label}
                        </NavItem>
                    </a>
                );
            })}
        </Stack>
    );
};

interface NavItemProps extends FlexProps {
    active: boolean;
    icon: UiRouteIcon;
    badge?: number;
    children: string | number;
}
const NavItem = ({ active, icon, badge = 0, children, ...rest }: NavItemProps) => {
    return (
        <Flex
            align="center"
            gap={12}
            px="md"
            py={9}
            className={`nav-item${active ? ' nav-item-active' : ''}`}
            c={active ? 'gator.4' : 'gray.3'}
            style={{
                borderRadius: 'var(--mantine-radius-md)',
                cursor: 'pointer'
            }}
            {...rest}
        >
            {icon === 'notifications' ? <FaGoogle size={18} /> : <NavIcon icon={icon} />}
            {children}
            {(badge > 0) ? (
                <Badge color='red' size='sm' ml='auto'>{badge}</Badge>
            ) : null}
        </Flex>
    );
};
