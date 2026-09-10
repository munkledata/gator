import type { Operation } from "../api/Operation";
import {
    buildAutoStartOperations,
    type AutoStartRuntimeReconciler
} from "../api/operations/runtimeStatusOperations";
import type { ConfigEvents } from "../config/ConfigService";
import type { EventBus } from "../core/bus";
import type { HealthStatus, Service } from "../core/lifecycle";
import type { Logger } from "../core/logger";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { AutoStartService, type AutoStartRuntimeStatus } from "../host-platform/autoStart";

export interface AutoStartCompositionOptions {
    configStore: Pick<ConfigStore, "getConfig">;
    configBus: Pick<EventBus<ConfigEvents>, "on">;
    logger: Logger;
    programPath: string | undefined;
    reconciler: AutoStartRuntimeReconciler | undefined;
}

export interface AutoStartComposition {
    operations: Operation[];
    service: Service;
    /** Subscribe once to live canonical changes; the supervised service owns boot reconciliation. */
    activate(): void;
}

/** Reduce one already-redacted latest-attempt snapshot to fixed health policy. */
function classifyAutoStartHealth(status: AutoStartRuntimeStatus): HealthStatus {
    if (status.state === "not_reconciled") {
        return {
            ok: false,
            detail: "auto-start has not reconciled",
            classification: { state: "unhealthy", requirement: "optional" }
        };
    }

    const requirement = status.configuredMethod === "login-item" ? "required" : "optional";
    switch (status.state) {
        case "reconciling":
            return {
                ok: false,
                detail: "auto-start reconciliation is in progress",
                classification: { state: "degraded", requirement }
            };
        case "enabled_next_login":
            return {
                ok: true,
                detail: "auto-start is enabled for next login",
                classification: { state: "healthy", requirement }
            };
        case "disabled_next_login":
            return {
                ok: true,
                detail: "auto-start is disabled for next login",
                classification: { state: "healthy", requirement }
            };
        case "program_unavailable":
            return {
                ok: false,
                detail: "auto-start program is unavailable",
                classification: { state: "unhealthy", requirement }
            };
        case "failed":
            return {
                ok: false,
                detail: "auto-start reconciliation failed",
                classification: { state: "unhealthy", requirement }
            };
        case "outcome_unconfirmed":
            return {
                ok: false,
                detail: "auto-start reconciliation outcome is unconfirmed",
                classification: { state: "unhealthy", requirement }
            };
    }
}

/** Compose the Auto Start filesystem authority, public controls, and live config reaction. */
export function composeAutoStart(options: AutoStartCompositionOptions): AutoStartComposition {
    const reconciler = options.reconciler ?? new AutoStartService({
        programPath: options.programPath,
        logger: options.logger
    });
    const configuredMethod = () => options.configStore.getConfig().autoStartMethod;
    const pending = new Set<Promise<void>>();
    let accepting = false;
    let stopPromise: Promise<void> | null = null;

    const apply = (method = configuredMethod()): Promise<void> => {
        if (!accepting) return Promise.reject(new Error("auto-start reconciliation is stopping"));
        const operation = Promise.resolve().then(() => reconciler.apply(method));
        pending.add(operation);
        void operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation)
        );
        return operation;
    };
    const trackedReconciler: AutoStartRuntimeReconciler = {
        apply,
        status: () => reconciler.status()
    };
    const operations = buildAutoStartOperations({
        autoStart: trackedReconciler,
        configuredMethod
    });
    let activated = false;

    const activate = (): void => {
        if (activated) return;
        activated = true;
        options.configBus.on("config-changed", changes => {
            if (changes.some(change => change.key === "autoStartMethod" || change.key === "autoStart")) {
                return apply();
            }
        });
    };

    const service: Service = {
        name: "auto-start",
        async start() {
            activate();
            stopPromise = null;
            accepting = true;
            await apply();
        },
        stop() {
            if (stopPromise) return stopPromise;
            accepting = false;
            const admitted = [...pending];
            stopPromise = (async () => {
                const outcomes = await Promise.allSettled(admitted);
                if (outcomes.some(outcome => outcome.status === "rejected")) {
                    throw new Error("auto-start reconciliation shutdown did not complete");
                }
            })();
            return stopPromise;
        },
        health: () => classifyAutoStartHealth(reconciler.status())
    };

    return {
        operations,
        service,
        activate
    };
}
