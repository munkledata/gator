import AxeBuilder from '@axe-core/playwright';
import { PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE } from '@bluebubbles/admin-contract';
import { expect, test, E2E_LOCAL_AUTH_HEADERS } from './renderer-bridge-fixture.mts';

test.beforeEach(async ({ request }) => {
    const response = await request.post('/api/v1/admin/config', {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: 'complete' }
    });
    expect(response.ok()).toBe(true);
});

test.afterEach(async ({ request }) => {
    const response = await request.post('/api/v1/admin/config', {
        headers: E2E_LOCAL_AUTH_HEADERS,
        data: { setupState: 'required' }
    });
    expect(response.ok()).toBe(true);
});

test('Home reports the real isolated daemon helper status separately from optional service health', async ({ page }) => {
    await page.goto('/#/');
    const helper = page.getByRole('region', { name: 'Messages Helper', exact: true });
    await expect(helper.getByText('Unavailable', { exact: true })).toBeVisible();
    await expect(helper).toContainText('This server has no verified Messages helper available.');
    await expect(helper.getByText('Connected', { exact: true })).toHaveCount(0);

    const response = page.waitForResponse(value => new URL(value.url()).pathname === '/api/v1/private-api/status');
    await helper.getByRole('button', { name: 'Refresh Messages helper status' }).press('Enter');
    const status = await response;
    expect(status.ok()).toBe(true);
    expect((await status.json()).data.messages_helper).toEqual({ state: 'unavailable' });
    await expect(helper).toBeFocused();
    await helper.screenshot({ path: test.info().outputPath('messages-helper-unavailable.png') });

    const results = await new AxeBuilder({ page }).analyze();
    expect(results.violations).toEqual([]);
});

test('Settings separates authenticated helper from legacy mode and clears stale status on refresh failure', async ({ page }) => {
    let fail = false;
    await page.route('**/api/v1/private-api/status', route => route.fulfill({
        status: fail ? 503 : 200,
        contentType: 'application/json',
        body: JSON.stringify(fail ? { status: 503, message: 'unavailable' } : {
            status: 200,
            message: 'OK',
            data: { ...PRIVATE_API_STATUS_UNAVAILABLE_FIXTURE, messages_helper: { state: 'authenticated' } }
        })
    }));
    await page.goto('/#/settings');
    const helper = page.getByRole('region', { name: 'Messages Helper', exact: true });
    await expect(helper.getByText('Connected', { exact: true })).toBeVisible();
    await expect(page.getByRole('region', { name: 'Legacy Private API Status', exact: true }))
        .toContainText('Unavailable');
    await helper.screenshot({ path: test.info().outputPath('messages-helper-connected.png') });

    fail = true;
    await helper.getByRole('button', { name: 'Refresh Messages helper status' }).press('Enter');
    await expect(helper.getByRole('alert')).toContainText('Could not check the Messages helper.');
    await expect(helper.getByText('Unknown', { exact: true })).toBeVisible();
    await expect(helper.getByText('Connected', { exact: true })).toHaveCount(0);
    await expect(helper).toBeFocused();
});
