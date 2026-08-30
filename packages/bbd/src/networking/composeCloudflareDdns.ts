import type { Logger } from "../core/logger";
import type { Service } from "../core/lifecycle";
import type { ConfigStore } from "../data/config-db/ConfigStore";
import { CloudflareDdns, type DdnsFetch } from "./CloudflareDdns";

export interface CloudflareDdnsCompositionOptions {
    configStore: Pick<ConfigStore, "getConfig">;
    logger: Logger;
    fetch?: DdnsFetch;
}

export interface CloudflareDdnsComposition {
    client: CloudflareDdns;
    service: Service;
}

/** Compose one shared DDNS capability and its periodic lifecycle owner. */
export function composeCloudflareDdns(
    options: CloudflareDdnsCompositionOptions
): CloudflareDdnsComposition {
    const client = new CloudflareDdns(
        () => {
            const config = options.configStore.getConfig();
            return {
                enabled: Boolean(config.cloudflareDdnsEnabled),
                apiToken: String(config.cloudflareDdnsApiToken ?? ""),
                record: String(config.cloudflareDdnsRecord ?? ""),
                zone: String(config.cloudflareDdnsZone ?? ""),
                proxied: Boolean(config.cloudflareDdnsProxied),
                intervalSeconds: Number(config.cloudflareDdnsIntervalSeconds ?? 300)
            };
        },
        { logger: options.logger, fetch: options.fetch }
    );
    const service: Service = {
        name: "cloudflare-ddns",
        start: () => client.start(),
        stop: async () => {
            await client.stop();
        },
        health: () => client.health()
    };

    return { client, service };
}
