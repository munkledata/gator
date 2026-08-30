/** @typedef {'home' | 'contacts' | 'devices' | 'rcs' | 'notifications' | 'alerts' | 'scheduledMessages' | 'webhooks' | 'logs' | 'guides' | 'settings'} UiRouteId */
/** @typedef {'home' | 'contacts' | 'devices' | 'rcs' | 'notifications' | 'alerts' | 'scheduledMessages' | 'webhooks' | 'logs' | 'guides' | 'settings'} UiRouteIcon */

/** @type {ReadonlyArray<Readonly<{ id: UiRouteId, path: string, label: string, icon: UiRouteIcon }>>} */
export const UI_ROUTES = Object.freeze([
    { id: 'home', path: '/', label: 'Home', icon: 'home' },
    { id: 'contacts', path: '/contacts', label: 'Contacts', icon: 'contacts' },
    { id: 'devices', path: '/devices', label: 'Android Devices', icon: 'devices' },
    { id: 'rcs', path: '/rcs', label: 'Google Messages (RCS)', icon: 'rcs' },
    { id: 'notifications', path: '/notifications', label: 'Notifications', icon: 'notifications' },
    { id: 'alerts', path: '/alerts', label: 'Alerts', icon: 'alerts' },
    { id: 'scheduledMessages', path: '/scheduled-messages', label: 'Scheduled Messages', icon: 'scheduledMessages' },
    { id: 'webhooks', path: '/webhooks', label: 'API & Webhooks', icon: 'webhooks' },
    { id: 'logs', path: '/logs', label: 'Debug & Logs', icon: 'logs' },
    { id: 'guides', path: '/guides', label: 'Guides & Links', icon: 'guides' },
    { id: 'settings', path: '/settings', label: 'Settings', icon: 'settings' }
]);

export const EXTERNAL_UI_LINKS = Object.freeze({
    blueBubblesInstall: 'https://bluebubbles.app/install',
    blueBubblesDocs: 'https://docs.bluebubbles.app',
    blueBubblesFaq: 'https://bluebubbles.app/faq',
    blueBubblesWeb: 'https://bluebubbles.app/web',
    googleCloudCredentials: 'https://console.cloud.google.com/apis/credentials',
    findMyKeyExtractor: 'https://github.com/manonstreet/findmy-key-extractor'
});
