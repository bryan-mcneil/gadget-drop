// The fetch() behind both admin downloaders: the HLS Downloader (lib/hls-download.js) and
// the File Downloader (lib/file-download.js). It has no dependencies, so importing it never
// pulls in Mediabunny.
//
// The browser reads a host itself whenever that host allows it. When a host blocks
// cross-origin reads, or refuses the request, the transport retries that host through the
// admin proxy (HlsDownloaderController::proxy), which can also send the Referer, cookies
// and user agent that fetch() is not allowed to set.

/** A failure with a message written for the admin. `status` is set when the proxy refused. */
export class ToolError extends Error {
    constructor(message, status = null) {
        super(message);
        this.name = 'ToolError';
        this.status = status;
    }
}

const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304]);

/** "Name: value" per line. A header block copied from DevTools works as-is. */
export function parseHeaderLines(text = '') {
    const headers = {};

    for (const line of text.split(/\r?\n/)) {
        // HTTP/2 pseudo-headers (":authority: …") start with the separator itself.
        const separator = line.indexOf(':', line.startsWith(':') ? 1 : 0);
        const name = separator > 0 ? line.slice(0, separator).trim() : '';
        const value = separator > 0 ? line.slice(separator + 1).trim() : '';

        if (name && value) {
            headers[name] = value;
        }
    }

    return headers;
}

/** The headers the proxy sends upstream: Referer (plus the Origin a player's fetch would send) and the extras. */
export function buildRequestHeaders(referer = '', extra = '') {
    const headers = {};
    const trimmed = referer.trim();

    if (trimmed) {
        headers.Referer = trimmed;

        try {
            const { origin } = new URL(trimmed);

            if (origin !== 'null') {
                headers.Origin = origin;
            }
        } catch {
            // Not a URL; send the Referer as typed.
        }
    }

    return { ...headers, ...parseHeaderLines(extra) };
}

function encodeHeaders(headers) {
    if (Object.keys(headers).length === 0) {
        return null;
    }

    let binary = '';
    new TextEncoder().encode(JSON.stringify(headers)).forEach((byte) => {
        binary += String.fromCharCode(byte);
    });

    return btoa(binary);
}

/**
 * A fetch() for third-party URLs. Settings are read per request, so a changed Referer
 * applies to the next request. Which route works is remembered per origin.
 *
 * Every response it returns reports the upstream URL as `url` (also through the proxy),
 * and carries `viaServer`, which says whose headers it has: through the proxy the
 * upstream's type travels in X-Hls-Upstream-Type and its file name in X-Hls-Upstream-Filename.
 *
 * @param {{ proxyUrl: string, getSettings: () => { mode: 'auto'|'proxy'|'direct', referer: string, extraHeaders: string },
 *           onRoute?: (origin: string, route: 'direct'|'proxy') => void, onBytes?: (count: number) => void }} options
 */
export function createTransport({ proxyUrl, getSettings, onRoute = () => {}, onBytes = () => {} }) {
    const routes = new Map();

    async function viaProxy(url, init, encodedHeaders) {
        const headers = { 'X-Hls-Proxy': '1' };
        const range = new Headers(init.headers ?? {}).get('Range');

        if (range) {
            headers.Range = range;
        }

        if (encodedHeaders) {
            headers['X-Hls-Headers'] = encodedHeaders;
        }

        const response = await fetch(`${proxyUrl}?url=${encodeURIComponent(url)}`, {
            headers,
            signal: init.signal,
            credentials: 'same-origin',
        });

        // The proxy never redirects; an expired session does (to the login page).
        if (response.redirected) {
            throw new ToolError('Your admin session has expired. Reload this page and log in again.');
        }

        if (response.headers.get('X-Hls-Proxy-Error')) {
            const payload = await response.json().catch(() => ({}));
            throw new ToolError(payload.message || `The server could not fetch ${url}.`, response.status);
        }

        return response;
    }

    function wrap(response, requestedUrl, viaServer) {
        const body = response.body && !NULL_BODY_STATUSES.has(response.status)
            ? response.body.pipeThrough(new TransformStream({
                transform(chunk, controller) {
                    onBytes(chunk.byteLength);
                    controller.enqueue(chunk);
                },
            }))
            : null;

        const wrapped = new Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers,
        });

        // Mediabunny resolves relative playlist paths against response.url once
        // response.redirected is set, so a proxied response must report the upstream URL.
        const finalUrl = viaServer ? response.headers.get('X-Hls-Final-Url') || requestedUrl : response.url || requestedUrl;

        Object.defineProperties(wrapped, {
            url: { value: finalUrl },
            redirected: { value: viaServer ? finalUrl !== requestedUrl : response.redirected },
            // Same-origin: every header is readable, which is what 'basic' tells Mediabunny.
            type: { value: viaServer ? 'basic' : response.type },
            viaServer: { value: viaServer },
        });

        return wrapped;
    }

    async function transportFetch(input, init = {}) {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const { origin } = new URL(url);
        const { mode, referer, extraHeaders } = getSettings();
        const encodedHeaders = mode === 'direct' ? null : encodeHeaders(buildRequestHeaders(referer, extraHeaders));

        // Browsers cannot send a Referer, cookies or a user agent of our choosing, so any
        // custom header means the server has to make the request.
        let route = mode === 'proxy' || encodedHeaders ? 'proxy' : mode === 'direct' ? 'direct' : routes.get(origin) ?? 'direct';
        let response = null;

        if (route === 'direct') {
            try {
                response = await fetch(url, { ...init, mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
            } catch (error) {
                if (error?.name === 'AbortError' || mode === 'direct') {
                    throw error;
                }

                route = 'proxy'; // blocked by CORS (or mixed content), or the network failed
            }

            // 401/403 to the browser is usually hotlink protection; the server may still get in.
            if (response && mode === 'auto' && (response.status === 401 || response.status === 403)) {
                response.body?.cancel().catch(() => {});
                response = null;
                route = 'proxy';
            }
        }

        if (route === 'proxy') {
            response = await viaProxy(url, init, encodedHeaders);
        }

        if (routes.get(origin) !== route) {
            routes.set(origin, route);
            onRoute(origin, route);
        }

        return wrap(response, url, route === 'proxy');
    }

    return { fetch: transportFetch };
}
