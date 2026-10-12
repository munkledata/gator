// DOM ids of the two settings controls that a different field moves keyboard focus to.
// The field that renders the control and the field that focuses it both import the id
// from here, so changing an id here changes both sides together.
// packages/ui/e2e/setup.e2e.ts also selects '#proxy_service' directly.

/** ProxySetupField's Connection Mode select. ZrokDisableField focuses it after Disable Zrok switches to LAN URL. */
export const PROXY_SERVICE_SELECT_ID = 'proxy_service';

/**
 * AutoCaffeinateField's Keep macOS Awake checkbox. After a successful Find My retry,
 * FindMyKeysField focuses it when its own Import Keys button cannot take focus.
 */
export const KEEP_AWAKE_CHECKBOX_ID = 'auto_caffeinate';
