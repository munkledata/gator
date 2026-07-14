// Shared helpers for UI component tests. Import { renderWithProviders, screen, ... }
// from here instead of from @testing-library/react directly so every test gets the
// same Mantine theme + Redux store wiring the real app uses.

import React, { type PropsWithChildren, type ReactElement } from "react";
import { configureStore } from "@reduxjs/toolkit";
import { Provider } from "react-redux";
import { MantineProvider } from "@mantine/core";
import { render, type RenderOptions } from "@testing-library/react";

import { theme } from "../theme";
import ConfigSlice from "app/slices/ConfigSlice";
import NotificationsSlice from "app/slices/NotificationsSlice";
import LogsSlice from "app/slices/LogsSlice";
import DevicesSlice from "app/slices/DevicesSlice";
import StatsSlice from "app/slices/StatsSlice";
import WebhooksSlice from "app/slices/WebhooksSlice";

// The reducer map, kept identical to src/app/store.ts. We rebuild the store per
// call (below) rather than importing the app singleton so tests never share state.
const reducer = {
    config: ConfigSlice,
    notificationStore: NotificationsSlice,
    logStore: LogsSlice,
    deviceStore: DevicesSlice,
    statistics: StatsSlice,
    webhookStore: WebhooksSlice
};

// Build a fresh store (never the app singleton) so each test is isolated.
export function makeStore(preloadedState?: Record<string, unknown>) {
    return configureStore({
        reducer,
        // Mirror store.ts: the app stores non-serializable values, so disable the check.
        middleware: (getDefaultMiddleware) => getDefaultMiddleware({ serializableCheck: false }),
        preloadedState: preloadedState as never
    });
}

export type TestStore = ReturnType<typeof makeStore>;

interface RenderWithProvidersOptions extends Omit<RenderOptions, "wrapper"> {
    preloadedState?: Record<string, unknown>;
    store?: TestStore;
}

// Render `ui` wrapped in the same providers the real app mounts: MantineProvider
// (with the app theme) and a fresh Redux Provider. Returns the render result plus
// the `store` used, so tests can dispatch/read state.
export function renderWithProviders(
    ui: ReactElement,
    { preloadedState, store = makeStore(preloadedState), ...renderOptions }: RenderWithProvidersOptions = {}
) {
    function Wrapper({ children }: PropsWithChildren): ReactElement {
        return (
            <Provider store={store}>
                <MantineProvider theme={theme}>{children}</MantineProvider>
            </Provider>
        );
    }

    return { store, ...render(ui, { wrapper: Wrapper, ...renderOptions }) };
}

// Re-export the testing-library helpers so tests import everything from one place.
export * from "@testing-library/react";
export { default as userEvent } from "@testing-library/user-event";
