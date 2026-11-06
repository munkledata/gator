# Generic admin-command migration

The catch-all `POST /api/v1/admin/command` endpoint is permanently removed. Current servers return
HTTP 404 for it, and clients must not interpret that 404 as permission to try an older server,
authentication method, command string, or Firebase control path.

This document is the authoritative FP-010 inventory and migration table. It records the exact
historical server at `bbee62faf019c9b13d9bb90741167c343ca901fa` and the current typed API. The
direct child `4ea7296e60c1f24fe7703f62dea47731cc2f2409` removed the dispatcher.

## Compatibility boundary

| Consumer                               | Audited revision or boundary                                                                                       | Result                                                                                                                                                      |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Current Electron dashboard             | Current server working tree based on `master`; typed routes are defined in `packages/admin-contract/src/routes.ts` | Supported. It uses typed HTTP contracts and the closed Electron shell/admin bridge. Server logs and webhook administration stay local to the server Mac.    |
| Remote browser dashboard               | Current UI without the Electron preload bridge                                                                     | Supported for its remote-safe surfaces only. It exposes neither server logs nor webhook administration and does not retry either through remote transport.   |
| Current Gator React Native app         | `munkledata/bluebubbles-rn@546750a0844adc48733436f26d81ebea63f0319c`                                               | The only supported mobile client. It has no server-log, webhook-management, or Mac Contacts-prompt consumer. Its optional Contacts flow is phone-local.       |
| Historical Gator React Native `0.1.42` | `munkledata/bluebubbles-rn@7942ed5bfbdce28ecadfefc54e7bd7cdde2e57d8`                                               | Unsupported. It used `get-logs` for a remote viewer but had no webhook-management consumer. No compatibility shim is provided.                              |
| Historical Flutter app                 | `BlueBubblesApp/bluebubbles-app@e4148c529ef0b0a06f251131dbdb3efa2fb5c66c`                                          | Unsupported. It had no remote webhook CRUD; UnifiedPush setup instructed the user to configure a webhook manually in the server dashboard.                   |
| Web client                             | `munkledata/frontend_web@13d636f30d069757474bf619f512bc2340f01062`                                                 | No generic-dispatcher or webhook-management consumer was found at the audited pin or in available history.                                                  |
| Helper source                          | `BlueBubblesApp/bluebubbles-helper@1a984bd119dee9023e2c7ba1d6d6c56df27d2bc8`                                       | No generic-dispatcher consumer was found. The helper is separately retired by FP-006.                                                                       |
| Upstream documentation                 | `BlueBubblesApp/bluebubbles-docs@4bcb6e318412d150dca0fd35558a05b841c63503`                                         | Webhook guides direct users to the server app's dashboard; they do not use remote CRUD. Its old Firebase restart guide is not Gator migration authority.     |
| Repository scripts and automations     | Current tree plus the reviewed historical dispatcher pin                                                           | No executable generic-dispatcher or webhook-management consumer remains.                                                                                    |
| Plugins                                | Current tree and reviewed local/remote plugin-rewrite branch tips                                                   | No webhook-management consumer exists within plugin paths. The plugin-rewrite branches remain unsupported experiments.                                      |
| Unknown external integrations          | Outside repository control                                                                                         | Must migrate using the table below. Local-only replacements require the Electron dashboard and cannot be called with the shared password.                   |

**FP-024 statistics consumer:** Historical unsupported Gator RN `0.1.42` at
`7942ed5bfbdce28ecadfefc54e7bd7cdde2e57d8` called `get-chat-count`, `get-handle-count`,
`get-chat-attachment-count`, and `get-chat-location-count` from `src/core/api/endpoints/server.ts`
and displayed them as Chats, iMessage Numbers, Attachments, and Locations in
`app/(app)/server-management.tsx`. The supported RN pin
`546750a0844adc48733436f26d81ebea63f0319c` displays Messages, Photos, and Videos from the
typed statistics snapshot instead. No consumer of those four generic commands was found in the
audited Flutter or web pins or current repository scripts. The four channels have no public typed
replacement; FP-024 still requires an owner decision about their metric definitions and UI.

The historical dispatcher had 65 implemented command keys. It required authentication, returned
`data: []` for unknown strings, and placed 21 destructive commands behind the trusted-local check.
It was an HTTP operation only; `/api/v1/admin/*` operations were not mounted as Socket.IO events.

In the tables below, **authenticated** means the typed route accepts the current supported Bearer
credential and any listed device scope. **Local** means the operation requires the packaged Electron
application's closed admin bridge; a shared password or remote browser is intentionally insufficient.
Typed successors are functional replacements, not wire-compatible aliases: bodies, response shapes,
authorization, and semantics can differ.

## Device-list response compatibility

Commit `4ea7296e60c1f24fe7703f62dea47731cc2f2409` changed the existing
`GET /api/v1/devices` route from raw stored device records to a strict safe-summary response. Its
parent, `bbee62faf019c9b13d9bb90741167c343ca901fa`, could return FCM tokens or the Web Push
subscription endpoint and keys. Both revisions identify themselves as `2.0.15`, so the commit is
the exact source boundary; there is no trustworthy package-version boundary for this change.

The current successful response envelope contains `data.devices`. Every item has exactly these
fields:

| Field          | Required | Meaning                                                                                      |
| -------------- | -------- | -------------------------------------------------------------------------------------------- |
| `id`           | yes      | Non-secret registration identifier used for row removal                                      |
| `name`         | yes      | Client-supplied display name                                                                 |
| `provider`     | yes      | `fcm` or `webpush`                                                                           |
| `createdAt`    | yes      | Registration time in Unix milliseconds                                                       |
| `lastActiveAt` | no       | Last recorded activity time in Unix milliseconds; absent means no activity has been recorded |

The response deliberately omits `token`, `subscription`, `endpoint`, `keys`, and every push-key,
rotation, credential-owner, or other delivery-secret field. The schema is strict: integrations must
not expect additional stored fields to pass through.

The supported dashboard uses `id` for its per-registration removal action and the other four fields
for display and status. Current Gator RN does not call this list route; it registers its own push
target with `POST /api/v1/devices` and uses that operation's response. The audited Flutter client,
web client, helper, repository scripts, and plugins contain no production consumer of this list
response. Historical server/dashboard code is outside the supported boundary and used its own
Electron IPC response.

External integrations must migrate in place to the five-field summary. A registering client must
retain its own push target locally and replace it through the authenticated registration operation;
it must never use the list operation to recover delivery credentials. There is intentionally no v2
or legacy response mode because either would restore secret disclosure.

## Complete implemented-command inventory

The final column is machine-checked by `scripts/admin-command-migration.test.mjs`.

| Former command                 | Historical access                                 | Current disposition                                                                                                                                  | Classification |
| ------------------------------ | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| `get-config`                   | authenticated                                     | `GET /api/v1/config` — authenticated                                                                                                                 | `typed`        |
| `set-config`                   | local; emitted `config-update`                    | `POST /api/v1/admin/config` — local; current commits also publish a typed snapshot                                                                   | `typed`        |
| `toggle-tutorial`              | local; emitted `config-update`                    | `POST /api/v1/admin/config` with `setupState`/`setup_state` — local                                                                                  | `typed`        |
| `get-findmy-keys-status`       | authenticated                                     | `GET /api/v1/admin/findmy/keys/status` — authenticated                                                                                               | `typed`        |
| `import-findmy-keys`           | local                                             | `POST /api/v1/admin/findmy/keys/import` — local                                                                                                      | `typed`        |
| `get-chats`                    | authenticated                                     | `POST /api/v1/chat/query` — authenticated                                                                                                            | `typed`        |
| `get-contacts`                 | authenticated                                     | `GET /api/v1/contact` — authenticated                                                                                                                | `typed`        |
| `get-scheduled-messages`       | authenticated                                     | `GET /api/v1/scheduled-message` — authenticated                                                                                                      | `typed`        |
| `create-scheduled-message`     | authenticated; emitted `scheduled-message-update` | `POST /api/v1/scheduled-message` — authenticated; event retained                                                                                     | `typed`        |
| `delete-scheduled-message`     | authenticated; emitted `scheduled-message-update` | `DELETE /api/v1/scheduled-message/:id` — authenticated; event retained                                                                               | `typed`        |
| `delete-scheduled-messages`    | authenticated; emitted `scheduled-message-update` | `DELETE /api/v1/scheduled-message` — authenticated; event retained                                                                                   | `typed`        |
| `get-webhooks`                 | authenticated                                     | `GET /api/v1/webhook` — local desktop only; returns safe metadata and never a stored signing secret                                                   | `typed`        |
| `create-webhook`               | authenticated                                     | `POST /api/v1/webhook` — local desktop only; a supplied signing secret is write-only                                                                  | `typed`        |
| `delete-webhook`               | authenticated                                     | `DELETE /api/v1/webhook/:id` — local desktop only; there is no remote compatibility path                                                              | `typed`        |
| `update-webhook`               | authenticated                                     | `PUT /api/v1/webhook/:id` — local desktop only; secrets can be kept, replaced, or removed but never retrieved                                         | `typed`        |
| `get-private-api-status`       | authenticated                                     | `GET /api/v1/private-api/status` — authenticated; reports broad mutation mode unavailable, while narrow Messages capabilities are separate           | `typed`        |
| `reinject-helper`              | local                                             | Permanently retired: the route only ever answered "unavailable" after FP-006, and 2.0.52 removed it; the narrow helper is injected at startup only   | `retired`      |
| `get-private-api-requirements` | authenticated                                     | `GET /api/v1/private-api/requirements` — authenticated retirement/status disclosure                                                                  | `typed`        |
| `send-test-notification`       | authenticated                                     | `POST /api/v1/devices/test-notification` — now local                                                                                                 | `typed`        |
| `restart-imessage`             | authenticated                                     | Permanently retired by FP-004; use the Mac dashboard's separate local restart controls                                                               | `retired`      |
| `soft-restart`                 | authenticated                                     | Permanently retired by FP-004; use the Mac dashboard's separate local restart controls                                                               | `retired`      |
| `hard-restart`                 | authenticated                                     | Permanently retired by FP-004; use the Mac dashboard's separate local restart controls                                                               | `retired`      |
| `get-logs`                     | authenticated                                     | Permanently retired by FP-011. There is no remote live, historical, or export replacement; use the local Mac desktop dashboard and log folder        | `retired`      |
| `get-env`                      | authenticated                                     | `GET /api/v1/server/environment` — authenticated                                                                                                     | `typed`        |
| `get-message-count`            | authenticated                                     | `POST /api/v1/statistics/snapshot` field `messageCount` — authenticated                                                                              | `typed`        |
| `get-chat-count`               | authenticated                                     | No public replacement; FP-024 owns the metric decision                                                                                               | `follow-up`    |
| `get-handle-count`             | authenticated                                     | No public replacement; FP-024 owns the metric decision                                                                                               | `follow-up`    |
| `get-chat-attachment-count`    | authenticated                                     | No public replacement; FP-024 owns the metric decision                                                                                               | `follow-up`    |
| `get-chat-image-count`         | authenticated                                     | `POST /api/v1/statistics/snapshot` field `imageCount` — authenticated; now an integer rather than `[{ media_count }]`                                | `typed`        |
| `get-chat-video-count`         | authenticated                                     | `POST /api/v1/statistics/snapshot` field `videoCount` — authenticated; now an integer rather than `[{ media_count }]`                                | `typed`        |
| `get-chat-location-count`      | authenticated                                     | No public replacement; FP-024 owns the metric decision                                                                                               | `follow-up`    |
| `get-group-message-counts`     | authenticated                                     | `POST /api/v1/statistics/snapshot` provides only `topGroup`; the former top-25 row list is explicitly not preserved                                  | `typed`        |
| `get-best-friend`              | authenticated                                     | `POST /api/v1/statistics/snapshot` field `bestFriend` — authenticated                                                                                | `typed`        |
| `check-permissions`            | authenticated                                     | `GET /api/v1/system/permissions` — authenticated                                                                                                     | `typed`        |
| `get-current-permissions`      | authenticated                                     | `GET /api/v1/system/permissions` — authenticated                                                                                                     | `typed`        |
| `contact-permission-status`    | authenticated                                     | `GET /api/v1/contact/permission` — authenticated                                                                                                     | `typed`        |
| `request-contact-permission`   | authenticated                                     | `POST /api/v1/contact/permission/request` — now local; remote clients show Mac instructions                                                          | `typed`        |
| `set-fcm-server`               | local; emitted `config-update`                    | `POST /api/v1/admin/notifications/fcm/service-account` — local                                                                                       | `typed`        |
| `clear-fcm`                    | local; emitted `config-update`                    | `DELETE /api/v1/admin/notifications/fcm/service-account` — local                                                                                     | `typed`        |
| `set-fcm-oauth-client`         | local; emitted `config-update`                    | `PUT /api/v1/admin/notifications/fcm/oauth-client` — local                                                                                           | `typed`        |
| `get-fcm-status`               | authenticated                                     | `GET /api/v1/notifications/fcm/status` — authenticated                                                                                               | `typed`        |
| `get-rcs-status`               | authenticated                                     | `GET /api/v1/rcs/status` — now local; remote Gator uses capabilities and bounded live alerts                                                         | `typed`        |
| `start-firebase-setup`         | local                                             | `POST /api/v1/admin/notifications/fcm/setup` — local                                                                                                 | `typed`        |
| `get-firebase-setup-status`    | authenticated                                     | `GET /api/v1/admin/notifications/fcm/setup/status` — authenticated                                                                                   | `typed`        |
| `generate-vapid-keys`          | local; emitted `config-update`                    | `POST /api/v1/admin/notifications/webpush/keys` — local                                                                                              | `typed`        |
| `get-vapid-public-key`         | authenticated                                     | `GET /api/v1/notifications/webpush/status` — authenticated                                                                                           | `typed`        |
| `set-webpush-subject`          | local                                             | `PUT /api/v1/admin/notifications/webpush/subject` — local                                                                                            | `typed`        |
| `disable-webpush`              | local; emitted `config-update`                    | `POST /api/v1/admin/notifications/webpush/disable` — local                                                                                           | `typed`        |
| `get-devices`                  | authenticated                                     | `GET /api/v1/devices` — authenticated and returns safe metadata only                                                                                 | `typed`        |
| `purge-devices`                | local                                             | `POST /api/v1/admin/devices/purge` — local                                                                                                           | `typed`        |
| `get-alerts`                   | authenticated                                     | `GET /api/v1/alerts` — authenticated                                                                                                                 | `typed`        |
| `clear-alerts`                 | authenticated                                     | `DELETE /api/v1/alerts` — authenticated                                                                                                              | `typed`        |
| `mark-alerts-as-read`          | authenticated                                     | `POST /api/v1/alerts/read` — authenticated                                                                                                           | `typed`        |
| `set-zrok-token`               | local; emitted `config-update`                    | Permanently retired by FP-008/FP-008A; Gator stores no enrollment token                                                                              | `retired`      |
| `register-zrok-email`          | local; emitted `config-update`                    | Permanently retired by FP-008; enroll the local Zrok profile outside Gator                                                                           | `retired`      |
| `start-zrok`                   | local                                             | `POST /api/v1/admin/network/zrok/start` — local and uses the already-enrolled profile                                                                | `typed`        |
| `disable-zrok`                 | local; emitted `config-update`                    | `POST /api/v1/admin/network/lan/activate` — local; atomically stops Zrok and selects LAN                                                             | `typed`        |
| `get-zrok-status`              | authenticated                                     | The generic live-status read is retired. The local start result and `GET /api/v1/server/capabilities` expose the supported launch/availability facts | `retired`      |
| `save-lan-url`                 | local; emitted `config-update`                    | `POST /api/v1/admin/network/lan/activate` — local and atomically selects the LAN mode                                                                | `typed`        |
| `cloudflare-ddns-sync-now`     | local                                             | `POST /api/v1/admin/network/cloudflare-ddns/sync` — local                                                                                            | `typed`        |
| `get-public-ip`                | authenticated                                     | `GET /api/v1/admin/network/public-ip` — authenticated                                                                                                | `typed`        |
| `get-tls-status`               | authenticated                                     | `GET /api/v1/tls/status` — authenticated                                                                                                             | `typed`        |
| `enable-tls`                   | local; emitted `config-update`                    | `POST /api/v1/admin/config` with `tlsEnabled: true` and optional `tlsPort` — local                                                                   | `typed`        |
| `disable-tls`                  | local; emitted `config-update`                    | `POST /api/v1/admin/config` with `tlsEnabled: false` — local                                                                                         | `typed`        |
| `issue-letsencrypt`            | local; emitted `config-update`                    | `POST /api/v1/admin/tls/letsencrypt/issue` — local                                                                                                   | `typed`        |

## Historical false-success strings

The historical dashboard also sent eight strings that had no dispatcher handler. The old endpoint
returned successful `data: []`, so those calls were never evidence of a working feature.

| Historical UI string             | Historical result                                             | Current disposition                                                             | Classification |
| -------------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------- | -------------- |
| `get-attachment-cache-info`      | false-success `[]`                                            | `GET /api/v1/cache/attachments` — local typed operation                         | `typed`        |
| `clear-attachment-caches`        | false-success `[]`                                            | `POST /api/v1/cache/attachments/clear` — local typed operation                  | `typed`        |
| `message-backup-run-now`         | false-success `[]`                                            | `POST /api/v1/message-backup/run` — local typed operation                       | `typed`        |
| `message-backup-status`          | false-success `[]`                                            | `GET /api/v1/message-backup/status` — local typed operation                     | `typed`        |
| `message-backup-test-connection` | false-success `[]`                                            | `POST /api/v1/message-backup/test-connection` — local typed operation           | `typed`        |
| `purge-event-cache`              | false-success `[]`                                            | Explicit FP-N03 retirement: no corresponding cache or backend operation existed | `retired`      |
| `get-contacts-oauth-url`         | false-success `[]`; exported wrapper had no production caller | Retired with the owner-excluded Google Contacts flow                            | `retired`      |
| `restart-oauth-service`          | false-success `[]`; exported wrapper had no production caller | Retired with the owner-excluded Google Contacts flow                            | `retired`      |

The 13 historical shell commands were routed separately through Electron and were never dispatcher
handlers. Current local shell actions remain constrained by the typed preload contract.

## External-consumer migration

1. Remove every request to `/api/v1/admin/command`; do not add a 404 fallback.
2. Use the exact typed method and path above. Read the current OpenAPI document from the local
   dashboard for request and response schemas rather than reusing `{ channel, data }`.
3. Send remote credentials in `Authorization: Bearer ...`. Query credentials and shared-password
   Socket.IO token aliases are permanently rejected.
4. If a replacement is marked **local**, perform it in the Electron dashboard on the server Mac.
   Do not scrape or export the per-boot local credential.
5. Treat **retired** entries as permanent, non-retryable removals. A future replacement would be a
   separately reviewed feature, not restoration of the catch-all dispatcher.
6. Treat **follow-up** entries as unavailable today. FP-024 owns the four omitted statistics and
   does not authorize a compatibility fallback while open.
