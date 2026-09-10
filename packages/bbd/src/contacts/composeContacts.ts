import type { FastifyInstance } from "fastify";
import { mountContactAvatarRoutes } from "../api/contactAvatarRoutes";
import type { AuthConfig } from "../api/execute";
import type { Operation } from "../api/Operation";
import { buildContactsOperations } from "../api/operations/contactsOperations";
import type { Logger } from "../core/logger";
import { MacPermissions } from "../host-platform/MacPermissions";
import { ContactsService, type ContactsSource } from "./ContactsService";
import { MacContactsSource } from "./MacContactsSource";

export type { ContactsSource } from "./ContactsService";

export type ContactsPermissions = Pick<
    MacPermissions,
    "list" | "contactStatus" | "requestContacts"
>;

export interface ContactsCompositionOptions {
    source: ContactsSource | undefined;
    permissions: ContactsPermissions | undefined;
    logger: Logger;
}

export interface ContactsComposition {
    permissions: ContactsPermissions;
    operations: Operation[];
    mountAvatarRoutes(app: FastifyInstance, auth: AuthConfig): void;
}

/** Compose one lazy contacts source/cache and the shared host-permission authority. */
export function composeContacts(options: ContactsCompositionOptions): ContactsComposition {
    const contacts = new ContactsService(options.source ?? new MacContactsSource(), options.logger);
    const permissions = options.permissions ?? new MacPermissions({ logger: options.logger });

    return {
        permissions,
        operations: buildContactsOperations({ contacts, permissions }),
        mountAvatarRoutes: (app, auth) => mountContactAvatarRoutes(app, { contacts, auth })
    };
}
