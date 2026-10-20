import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { EXTERNAL_UI_LINKS, UI_ROUTES } from '../packages/ui/src/app/linkManifest.mjs';

const EXPECTED_LOCAL_ROUTES = [
    ['home', '/'],
    ['contacts', '/contacts'],
    ['devices', '/devices'],
    ['rcs', '/rcs'],
    ['notifications', '/notifications'],
    ['alerts', '/alerts'],
    ['scheduledMessages', '/scheduled-messages'],
    ['webhooks', '/webhooks'],
    ['logs', '/logs'],
    ['guides', '/guides'],
    ['settings', '/settings']
];

test('every known sidebar target maps to the expected local hash route', () => {
    const routePairs = UI_ROUTES.map(route => [route.id, route.path]);
    assert.deepEqual(routePairs, EXPECTED_LOCAL_ROUTES);

    assert.equal(new Set(UI_ROUTES.map(route => route.id)).size, UI_ROUTES.length, 'route ids must be unique');
    assert.equal(new Set(UI_ROUTES.map(route => route.path)).size, UI_ROUTES.length, 'route paths must be unique');
    for (const route of UI_ROUTES) {
        assert.match(route.path, /^\/(?:[a-z0-9-]+)?$/, `${route.id} must be a local HashRouter path`);
        assert.ok(route.label.trim(), `${route.id} must have visible navigation text`);
        assert.ok(route.icon.trim(), `${route.id} must have a navigation icon mapping`);
    }
});

test('retired Private API installation guides are not advertised', () => {
    assert.equal('privateApiDocs' in EXTERNAL_UI_LINKS, false);
    assert.equal('privateApiInstall' in EXTERNAL_UI_LINKS, false);
    assert.doesNotMatch(JSON.stringify(EXTERNAL_UI_LINKS), /docs\.bluebubbles\.app\/private-api/u);

    for (const relative of [
        '../packages/ui/src/app/components/GuideResourceCards.tsx',
        '../packages/ui/src/app/layouts/guides/GuidesLayout.tsx'
    ]) {
        const source = readFileSync(new URL(relative, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /PRIVATE_API_DOCS_URL|privateApi(?:Docs|Install)|docs\.bluebubbles\.app\/private-api/u, relative);
    }
});

test('the BlueBubbles Web client, which cannot connect to Gator, is not advertised', () => {
    assert.equal('blueBubblesWeb' in EXTERNAL_UI_LINKS, false);
    assert.doesNotMatch(JSON.stringify(EXTERNAL_UI_LINKS), /bluebubbles\.app\/web/u);

    const sharedSource = readFileSync(
        new URL('../packages/ui/src/app/components/GuideResourceCards.tsx', import.meta.url),
        'utf8'
    );
    assert.doesNotMatch(sharedSource, /blueBubblesWeb|BlueBubbles Web/u);
});

test('the audited external UI destinations are absolute HTTPS URLs', () => {
    for (const [name, destination] of Object.entries(EXTERNAL_UI_LINKS)) {
        const url = new URL(destination);
        assert.equal(url.protocol, 'https:', `${name} must use HTTPS`);
        assert.ok(url.hostname, `${name} must have a hostname`);
    }
});

test('the shared guide cards use the exact audited resource destinations', () => {
    assert.deepEqual(
        {
            blueBubblesInstall: EXTERNAL_UI_LINKS.blueBubblesInstall,
            blueBubblesDocs: EXTERNAL_UI_LINKS.blueBubblesDocs,
            blueBubblesFaq: EXTERNAL_UI_LINKS.blueBubblesFaq
        },
        {
            blueBubblesInstall: 'https://bluebubbles.app/install',
            blueBubblesDocs: 'https://docs.bluebubbles.app',
            blueBubblesFaq: 'https://bluebubbles.app/faq'
        }
    );

    const sharedSource = readFileSync(
        new URL('../packages/ui/src/app/components/GuideResourceCards.tsx', import.meta.url),
        'utf8'
    );
    for (const key of ['blueBubblesInstall', 'blueBubblesDocs', 'blueBubblesFaq']) {
        assert.match(sharedSource, new RegExp(`EXTERNAL_UI_LINKS\\.${key}\\b`));
    }
    assert.doesNotMatch(sharedSource, /https:\/\//u, 'shared guide destinations must come from the audited manifest');

    const guidesSource = readFileSync(
        new URL('../packages/ui/src/app/layouts/guides/GuidesLayout.tsx', import.meta.url),
        'utf8'
    );
    assert.equal('gatorSource' in EXTERNAL_UI_LINKS, false);
    assert.doesNotMatch(guidesSource, /github\.com\/munkledata\/gator|Gator is open source/u);
});

test('the dashboard does not re-advertise the stale external Postman collection', () => {
    assert.equal('postmanRestApi' in EXTERNAL_UI_LINKS, false);
    const userFacingSources = [
        '../packages/ui/src/app/layouts/api/ApiLayout.tsx',
        '../packages/ui/src/app/components/GuideResourceCards.tsx',
        '../packages/ui/src/app/layouts/guides/GuidesLayout.tsx',
        '../packages/ui/src/app/layouts/walkthrough/intro/IntroWalkthrough.tsx'
    ];
    for (const relative of userFacingSources) {
        const source = readFileSync(new URL(relative, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /(?:documenter\.getpostman\.com|UV5RnfwM)/i, relative);
    }
});
