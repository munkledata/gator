import { EXTERNAL_UI_LINKS } from '../packages/ui/src/app/linkManifest.mjs';

const TIMEOUT_MS = 5000;

async function request(url, method) {
    const response = await fetch(url, {
        method,
        redirect: 'follow',
        credentials: 'omit',
        signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: {
            'user-agent': 'Gator-Link-Audit/1.0',
            ...(method === 'GET' ? { range: 'bytes=0-0' } : {})
        }
    });
    await response.body?.cancel();
    return response;
}

async function check(destination) {
    try {
        let response = await request(destination, 'HEAD');
        if (response.status === 403 || response.status === 405) {
            response = await request(destination, 'GET');
        }
        return `${response.status} ${response.url}`;
    } catch (error) {
        const description = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        return `unavailable (${description})`;
    }
}

console.log('External UI link report (nonblocking; authentication and third-party availability can affect results)');
for (const [name, destination] of Object.entries(EXTERNAL_UI_LINKS)) {
    console.log(`${name}: ${destination} -> ${await check(destination)}`);
}
