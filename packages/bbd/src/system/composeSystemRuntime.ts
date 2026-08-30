import type { OperationRegistry } from "../api/registry";
import {
    composeAutoStart,
    type AutoStartComposition,
    type AutoStartCompositionOptions
} from "./composeAutoStart";
import {
    composeKeepAwake,
    type KeepAwakeComposition,
    type KeepAwakeCompositionOptions
} from "./composeKeepAwake";

export interface SystemRuntimeCompositionOptions {
    registry: Pick<OperationRegistry, "registerAll">;
    configStore: KeepAwakeCompositionOptions["configStore"];
    configBus: KeepAwakeCompositionOptions["configBus"];
    logger: KeepAwakeCompositionOptions["logger"];
    /** Read only after Keep Awake has been composed and registered. */
    readProgramPath: () => AutoStartCompositionOptions["programPath"];
    /** Read only after the program path, matching the root's existing option evaluation order. */
    readAutoStartReconciler: () => AutoStartCompositionOptions["reconciler"];
}

export interface SystemRuntimeComposition {
    keepAwake: KeepAwakeComposition;
    autoStart: AutoStartComposition;
}

/** Compose the post-RCS-media system owners in their fixed registration and activation order. */
export function composeSystemRuntime(options: SystemRuntimeCompositionOptions): SystemRuntimeComposition {
    // "Keep macOS Awake" (config `autoCaffeinate`): runs a supervised `caffeinate` that holds a
    // power assertion for as long as it lives, so a headless server never idle-sleeps. Live toggle:
    // the composed config-changed hook starts/stops it when the switch flips (no daemon restart).
    const keepAwake = composeKeepAwake({
        configStore: options.configStore,
        configBus: options.configBus,
        logger: options.logger
    });
    options.registry.registerAll(keepAwake.operations);

    // "Auto Start Method" (config `autoStartMethod`): places/removes a per-user launchd LaunchAgent
    // in ~/Library/LaunchAgents so the Gator app starts at login ('login-item'). The Electron shell
    // hands us the app executable to launch via BBD_APP_EXE. Without one, enabling is skipped; an
    // off setting still removes a stale plist, so isolated hosts must inject the seam above rather
    // than treating a missing executable as filesystem isolation. The effect lands at the NEXT
    // login — we deliberately don't live-(un)load the agent that supervises this very app (see
    // AutoStartService). Reconcile once at boot (re-create a deleted plist / clear a stale one),
    // then keep it in sync when the dropdown flips. Legacy `autoStart` boolean changes are honored
    // only through the existing coerceLegacy rules.
    // No StandardOut/ErrorPath: the daemon owns and rotates its application log itself. Leaving
    // launchd output on its safe /dev/null default avoids a second unmanaged log and avoids making
    // job startup depend on an application-owned path.
    const autoStart = composeAutoStart({
        configStore: options.configStore,
        configBus: options.configBus,
        logger: options.logger,
        programPath: options.readProgramPath(),
        reconciler: options.readAutoStartReconciler()
    });
    options.registry.registerAll(autoStart.operations);
    autoStart.activate();

    return { keepAwake, autoStart };
}
