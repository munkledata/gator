import { type Result, err } from "../core/result";
import type { Logger } from "../core/logger";
import type { NotificationProvider } from "./NotificationProvider";
import { isDeadTargetError } from "./pushErrors";
import type { Device, NotificationPayload, ProviderName } from "./types";

export interface DeliveryResult {
    device: Device;
    result: Result<void, Error>;
}

export interface NotificationRegistryOptions {
    /**
     * Called once per device whose delivery failed with a PERMANENTLY-dead target (HTTP 404/410 —
     * see {@link isDeadTargetError}). Wired to the device store's remove so a phone that uninstalled
     * / rotated its token stops being pushed to forever. Fire-and-forget: a store error is logged,
     * never allowed to break delivery to the remaining devices.
     */
    onDeadDevice?: (device: Device) => void | Promise<void>;
}

/**
 * Routes notifications to providers by each device's `provider` discriminator.
 *
 * This is the generalization of the legacy single FCM sink: the producer emits one
 * normalized payload, and the registry fans it out, sending each device through its
 * own provider. A device with no registered provider is logged and reported, never
 * thrown — one bad device can't break delivery to the rest.
 */
export class NotificationRegistry {
    readonly #providers = new Map<ProviderName, NotificationProvider<Device>>();
    readonly #logger: Logger;
    readonly #onDeadDevice?: (device: Device) => void | Promise<void>;

    constructor(logger: Logger, options: NotificationRegistryOptions = {}) {
        this.#logger = logger.child({ component: "NotificationRegistry" });
        this.#onDeadDevice = options.onDeadDevice;
    }

    register<D extends Device>(provider: NotificationProvider<D>): this {
        this.#providers.set(provider.name, provider as unknown as NotificationProvider<Device>);
        return this;
    }

    has(name: ProviderName): boolean {
        return this.#providers.has(name);
    }

    providerNames(): ProviderName[] {
        return [...this.#providers.keys()];
    }

    /**
     * Best-effort pre-warm for providers that support it (FCM mints its OAuth token off the send
     * hot path, so the first real push after an idle stretch doesn't wait on a token exchange).
     * Called at boot; a failure is swallowed — the first send falls back to on-demand minting.
     */
    async warmUp(): Promise<void> {
        await Promise.all(
            [...this.#providers.values()].map(p =>
                Promise.resolve((p as { warmUp?: () => Promise<void> }).warmUp?.()).catch(() => undefined)
            )
        );
    }

    /** Deliver a payload to many devices concurrently, routing each to its provider. */
    async dispatch(devices: readonly Device[], payload: NotificationPayload): Promise<DeliveryResult[]> {
        // Dedup by SEND TARGET (FCM token / web-push endpoint), not device id: the app re-registers
        // the same token under a fresh row on every boot, so without this one message would fire one
        // push PER row (a phone seen thousands of times → thousands of duplicate notifications).
        // Belt-and-suspenders with the register-device token dedup — the registry never double-sends.
        return Promise.all(
            dedupeByTarget(devices).map(async (device): Promise<DeliveryResult> => {
                const provider = this.#providers.get(device.provider);
                if (!provider) {
                    const e = new Error(`no provider registered for "${device.provider}" (device ${device.id})`);
                    this.#logger.warn(e.message);
                    return { device, result: err(e) };
                }
                const result = await provider.send(device, payload);
                if (!result.ok) {
                    // WARN, not debug. For a backgrounded app push is the ONLY delivery path, so a
                    // failure here is a notification the user never receives — but at `debug` (which
                    // the file/console sinks drop) a 100%-failing FCM config produced NO visible log
                    // at all. "Push stopped working" was then undiagnosable from the server side:
                    // every layer reported success and the only real signal was invisible. A dead
                    // target is the one exception — it is expected, self-healing (pruned just below),
                    // and would otherwise warn on every message until the prune lands.
                    const dead = isDeadTargetError(result.error);
                    const line = `push delivery to device ${device.id} via ${device.provider} FAILED: ${result.error.message}`;
                    if (dead) this.#logger.debug(line);
                    else this.#logger.warn(line);
                    // Prune a permanently-dead send target (404/410) so we stop pushing to it. Guarded
                    // so a store failure can't break the Promise.all for the other devices.
                    if (dead) {
                        this.#logger.info(`pruning dead ${device.provider} device ${device.id} (${result.error.message})`);
                        try {
                            await this.#onDeadDevice?.(device);
                        } catch (e) {
                            this.#logger.warn(`failed to prune dead device ${device.id}`, e);
                        }
                    }
                }
                return { device, result };
            })
        );
    }
}

/** A device's unique send target — same token/endpoint = same physical destination. */
function deviceTarget(d: Device): string {
    return d.provider === "fcm" ? `fcm:${d.token}` : `webpush:${d.subscription.endpoint}`;
}

/** Keep the first device per send target, dropping later rows that would double-deliver. */
function dedupeByTarget(devices: readonly Device[]): Device[] {
    const seen = new Set<string>();
    const out: Device[] = [];
    for (const d of devices) {
        const key = deviceTarget(d);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(d);
    }
    return out;
}
