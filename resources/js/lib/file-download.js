// Engine for the admin File Downloader (Pages/Admin/Tools/FileDownloader.jsx): one large
// file fetched as parallel byte ranges (206 Partial Content), each range retried from the
// last byte written, so a dropped connection costs seconds instead of the whole download.
//
// Requests go through lib/proxy-transport.js: from this browser when the host allows it,
// otherwise through the admin proxy (HlsDownloaderController::proxy). The proxy is also
// the only way to replay a browser session's cookies, which file hosts usually require.
// Ranges are always bounded (bytes=N-M), so every proxied request is short: no single PHP
// request has to outlive the host's time limit.
import { ToolError } from './proxy-transport';

export { ToolError };

/** What run() rejects with after cancel(). */
export class DownloadCanceledError extends Error {
    constructor() {
        super('Download canceled.');
        this.name = 'DownloadCanceledError';
    }
}

/** The host answered with a status worth explaining (and, for some, retrying). */
class HttpStatusError extends Error {
    constructor(status, host, retryAfter = null) {
        super(statusMessage(status, host));
        this.name = 'HttpStatusError';
        this.status = status;
        this.retryAfter = retryAfter;
    }
}

/** A range ended before its last byte: the connection dropped. Resumable. */
class ShortReadError extends Error {
    constructor() {
        super('The connection closed before the part finished.');
        this.name = 'ShortReadError';
    }
}

export const MiB = 1024 * 1024;

export const DEFAULT_PART_BYTES = 8 * MiB;

export const DEFAULT_CONNECTIONS = 4;

// Per part, per run. A part that made progress starts its count again.
const MAX_ATTEMPTS = 6;

// Copied requests carry these, and none of them belongs on a ranged replay: the tool sets
// its own Range, a conditional header can turn the answer into a 304 or a full 200, and
// the rest are framing the proxy sets itself.
const DROPPED_CURL_HEADERS = new Set([
    'range', 'if-range', 'if-match', 'if-none-match', 'if-modified-since', 'if-unmodified-since',
    'accept-encoding', 'connection', 'content-length', 'host', 'keep-alive', 'te', 'trailer',
    'transfer-encoding', 'upgrade', 'expect', 'proxy-authorization', 'proxy-connection',
]);

// curl options that take a value, so the value is never mistaken for the URL.
const CURL_VALUE_OPTIONS = new Set([
    '-o', '--output', '-x', '--proxy', '-m', '--max-time', '--connect-timeout', '-r', '--range',
    '-w', '--write-out', '--retry', '--limit-rate', '-T', '--upload-file', '-K', '--config',
    '-E', '--cert', '--cacert', '--key', '--resolve', '--interface', '-c', '--cookie-jar',
]);

const EXTENSIONS = {
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/x-matroska': '.mkv',
    'video/quicktime': '.mov',
    'video/x-msvideo': '.avi',
    'video/mp2t': '.ts',
    'audio/mpeg': '.mp3',
    'audio/mp4': '.m4a',
    'audio/x-m4a': '.m4a',
    'audio/ogg': '.ogg',
    'audio/flac': '.flac',
    'audio/wav': '.wav',
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
    'application/zip': '.zip',
    'application/x-zip-compressed': '.zip',
    'application/x-7z-compressed': '.7z',
    'application/vnd.rar': '.rar',
    'application/x-rar-compressed': '.rar',
    'application/gzip': '.gz',
    'application/x-tar': '.tar',
    'application/x-iso9660-image': '.iso',
    'application/json': '.json',
    'text/plain': '.txt',
    'text/csv': '.csv',
};

// ------------------------------------------------------------------ cURL commands

function unclosedQuote() {
    return new ToolError('That cURL command has an unclosed quote. Copy it from DevTools again.');
}

/** One backslash escape inside $'…' (ANSI-C quoting). Returns [text, characters consumed]. */
function ansiEscape(source, at) {
    const next = source[at + 1];
    const simple = { n: '\n', r: '\r', t: '\t', '\\': '\\', "'": "'", '"': '"', '?': '?', a: '\x07', b: '\b', e: '\x1B', f: '\f', v: '\v' };

    if (next in simple) {
        return [simple[next], 2];
    }

    const hex = { x: 2, u: 4, U: 8 }[next];

    if (hex) {
        const digits = /^[0-9a-fA-F]+/.exec(source.slice(at + 2, at + 2 + hex))?.[0];

        if (digits) {
            return [String.fromCodePoint(parseInt(digits, 16)), 2 + digits.length];
        }
    }

    return ['\\', 1];
}

/**
 * The words of a POSIX shell command, as far as "Copy as cURL" output needs: single
 * quotes, double quotes, $'…' and backslash escapes. A backslash before whitespace is a
 * line continuation, also when a single-line field has already flattened the newline.
 */
export function shellWords(source) {
    const words = [];
    let word = null;
    let i = 0;

    const push = () => {
        if (word !== null) {
            words.push(word);
            word = null;
        }
    };

    while (i < source.length) {
        const ch = source[i];

        if (/\s/.test(ch)) {
            push();
            i++;
        } else if (ch === '\\') {
            const next = source[i + 1];

            if (next === undefined || /\s/.test(next)) {
                push();
                i += 2;
            } else {
                word = (word ?? '') + next;
                i += 2;
            }
        } else if (ch === "'") {
            const end = source.indexOf("'", i + 1);

            if (end < 0) {
                throw unclosedQuote();
            }

            word = (word ?? '') + source.slice(i + 1, end);
            i = end + 1;
        } else if (ch === '$' && source[i + 1] === "'") {
            let j = i + 2;
            let text = '';

            while (j < source.length && source[j] !== "'") {
                if (source[j] === '\\') {
                    const [escaped, length] = ansiEscape(source, j);
                    text += escaped;
                    j += length;
                } else {
                    text += source[j++];
                }
            }

            if (j >= source.length) {
                throw unclosedQuote();
            }

            word = (word ?? '') + text;
            i = j + 1;
        } else if (ch === '"') {
            let j = i + 1;
            let text = '';

            while (j < source.length && source[j] !== '"') {
                if (source[j] === '\\' && /["\\$`]/.test(source[j + 1] ?? '')) {
                    text += source[j + 1];
                    j += 2;
                } else if (source[j] === '\\' && source[j + 1] === '\n') {
                    j += 2;
                } else {
                    text += source[j++];
                }
            }

            if (j >= source.length) {
                throw unclosedQuote();
            }

            word = (word ?? '') + text;
            i = j + 1;
        } else {
            word = (word ?? '') + ch;
            i++;
        }
    }

    push();

    return words;
}

export const looksLikeCurl = (text) => /^\s*curl(?:\.exe)?\s/i.test(String(text ?? ''));

/**
 * A request copied from DevTools with "Copy as cURL", bash or cmd flavour (Chrome, Edge
 * and Firefox all produce one of the two), as the URL and the headers to replay.
 *
 * @returns {{ url: string, headers: Record<string, string>, warnings: string[] }}
 */
export function parseCurl(text) {
    let source = String(text ?? '').trim();

    // The cmd flavour escapes with carets (^" ^% ^& …, and ^ before each line break) and
    // otherwise follows double-quote rules, so dropping the carets leaves a bash-style line.
    if (/^curl(?:\.exe)?\s+\^"/i.test(source)) {
        source = source.replace(/\^([\s\S])/g, '$1');
    }

    const words = shellWords(source);

    if (!/^curl(?:\.exe)?$/i.test(words[0] ?? '')) {
        throw new ToolError('That is not a cURL command. In DevTools, right-click the request and choose Copy → Copy as cURL.');
    }

    let url = null;
    const headers = {};
    const warnings = [];

    const setHeader = (name, value) => {
        for (const existing of Object.keys(headers)) {
            if (existing.toLowerCase() === name.toLowerCase()) {
                delete headers[existing];
            }
        }

        headers[name] = value;
    };

    for (let k = 1; k < words.length; k++) {
        const word = words[k];
        const value = () => words[++k] ?? '';

        if (word === '-H' || word === '--header') {
            const line = value();
            const separator = line.indexOf(':', line.startsWith(':') ? 1 : 0);
            const name = separator > 0 ? line.slice(0, separator).trim() : '';

            if (name && !name.startsWith(':') && !DROPPED_CURL_HEADERS.has(name.toLowerCase())) {
                const headerValue = line.slice(separator + 1).trim();

                if (headerValue !== '') {
                    setHeader(name, headerValue);
                }
            }
        } else if (word === '-b' || word === '--cookie') {
            const cookies = value();

            // Without an "=" curl reads the value as a cookie file, which cannot travel here.
            if (cookies.includes('=')) {
                const current = Object.entries(headers).find(([name]) => name.toLowerCase() === 'cookie')?.[1];
                setHeader('Cookie', current ? `${current}; ${cookies}` : cookies);
            }
        } else if (word === '-A' || word === '--user-agent') {
            setHeader('User-Agent', value());
        } else if (word === '-e' || word === '--referer') {
            setHeader('Referer', value());
        } else if (word === '-u' || word === '--user') {
            const credentials = value();
            const bytes = new TextEncoder().encode(credentials);
            setHeader('Authorization', `Basic ${btoa(String.fromCharCode(...bytes))}`);
        } else if (word === '-X' || word === '--request') {
            const method = value().toUpperCase();

            if (method !== 'GET') {
                throw new ToolError(`That request is a ${method}. Only plain GET downloads can be replayed.`);
            }
        } else if (/^(?:-d|-F|--data(?:-raw|-binary|-ascii|-urlencode)?|--form(?:-string)?|--json)$/.test(word)) {
            throw new ToolError('That request sends a body (a form or a POST). Only plain GET downloads can be replayed.');
        } else if (word === '--url') {
            url = value();
        } else if (CURL_VALUE_OPTIONS.has(word)) {
            value();
        } else if (word.startsWith('-')) {
            // A flag such as --compressed, -L, -k, -s or --http2: nothing to replay.
        } else if (url === null) {
            url = word;
        } else {
            warnings.push(`Ignored an extra argument: ${word.slice(0, 60)}`);
        }
    }

    if (!url) {
        throw new ToolError('That cURL command has no URL in it.');
    }

    return { url: parseHttpUrl(url), headers, warnings };
}

/** Headers as the "Name: value" lines the request options panel shows. */
export const headerLines = (headers) => Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\n');

// ------------------------------------------------------------------ probing

export function parseHttpUrl(raw) {
    const value = String(raw ?? '').trim();

    if (value.startsWith('blob:')) {
        throw new ToolError('blob: URLs only exist inside the tab that created them. Copy the file\'s own request '
            + 'from DevTools → Network instead.');
    }

    let url;

    try {
        url = new URL(value);
    } catch {
        throw new ToolError('Enter a full URL starting with https://, or paste a request copied as cURL.');
    }

    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new ToolError('Only http:// and https:// URLs are supported.');
    }

    url.hash = '';

    return url.href;
}

function statusMessage(status, host) {
    if (status === 401 || status === 403) {
        return `${host} refused the request (${status}). File hosts usually want the cookies of the browser `
            + 'session the link came from: copy the request as cURL from DevTools and paste that instead.';
    }

    if (status === 404 || status === 410) {
        return `${host} answered ${status}. Download links often expire, so copy a fresh one.`;
    }

    if (status === 416) {
        return `${host} refused the byte range (416). The file may have changed; start over with a fresh link.`;
    }

    if (status === 429) {
        return `${host} is rate-limiting requests (429). Use fewer connections, or wait a minute and resume.`;
    }

    return `${host} answered ${status}.`;
}

/** A readable sentence for anything probe() or a job can throw. */
export function describeError(error) {
    if (error instanceof ToolError || error instanceof HttpStatusError) {
        return error.message;
    }

    if (error instanceof ShortReadError) {
        return 'The connection kept dropping before a part finished. Resume to carry on from the last byte saved.';
    }

    const message = String(error?.message ?? error);

    if (/Failed to fetch|NetworkError|Load failed|network error/i.test(message)) {
        return 'The browser lost the connection to the host. Resume to carry on from the last byte saved; if it '
            + 'keeps failing, set Route to "Through the server".';
    }

    return message;
}

/** The type the host claims, wherever the route puts it. */
function claimedType(response) {
    const raw = (response.viaServer ? response.headers.get('X-Hls-Upstream-Type') : response.headers.get('Content-Type')) ?? '';

    return raw.split(';')[0].trim().toLowerCase();
}

const isWebPage = (type) => type === 'text/html' || type === 'application/xhtml+xml';

/** `bytes 0-0/1234` → { start: 0, end: 0, total: 1234 }; total is null for `/*`. */
export function parseContentRange(value) {
    const match = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(String(value ?? '').trim());

    return match ? { start: Number(match[1]), end: Number(match[2]), total: match[3] === '*' ? null : Number(match[3]) } : null;
}

function contentLength(response) {
    // A compressed body's length says nothing about the file.
    if ((response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') {
        return null;
    }

    const length = Number(response.headers.get('Content-Length'));

    return Number.isSafeInteger(length) && length >= 0 && response.headers.get('Content-Length') !== null ? length : null;
}

/** The name a Content-Disposition header suggests (RFC 6266; filename* wins). */
export function dispositionFilename(disposition) {
    const value = String(disposition ?? '');
    const extended = /(?:^|;)\s*filename\*\s*=\s*([A-Za-z0-9!#$&+.^_`|~-]+)'[^']*'([^;\s]+)/i.exec(value);

    try {
        if (extended) {
            return /^utf-8$/i.test(extended[1])
                ? decodeURIComponent(extended[2])
                : unescape(extended[2]); // ISO-8859-1: one byte per character
        }
    } catch {
        // A malformed escape; fall through to the plain parameter.
    }

    const quoted = /(?:^|;)\s*filename\s*=\s*"((?:[^"\\]|\\.)*)"/i.exec(value);

    if (quoted) {
        return quoted[1].replace(/\\(.)/g, '$1');
    }

    return /(?:^|;)\s*filename\s*=\s*([^;\s"]+)/i.exec(value)?.[1] ?? null;
}

export function sanitizeFileName(name) {
    return String(name ?? '')
        .split(/[/\\]/)
        .pop()
        .replace(/[\x00-\x1F\x7F<>:"|?*]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^[. ]+|[. ]+$/g, '')
        .slice(0, 180);
}

function fileName(response, requestedUrl, type) {
    let fromHeader = null;

    if (response.viaServer) {
        try {
            fromHeader = decodeURIComponent(response.headers.get('X-Hls-Upstream-Filename') ?? '');
        } catch {
            // Not the proxy's encoding; ignore it.
        }
    } else {
        // Readable cross-origin only when the host exposes it.
        fromHeader = dispositionFilename(response.headers.get('Content-Disposition'));
    }

    const url = new URL(response.url || requestedUrl);
    let fromPath = url.pathname.split('/').filter(Boolean).pop() ?? '';

    try {
        fromPath = decodeURIComponent(fromPath);
    } catch {
        // Keep it encoded.
    }

    let name = sanitizeFileName(fromHeader) || sanitizeFileName(fromPath) || url.hostname.replace(/^www\./, '');

    if (!/\.[A-Za-z0-9]{1,8}$/.test(name) && EXTENSIONS[type]) {
        name += EXTENSIONS[type];
    }

    return name;
}

/**
 * What is behind the URL: its size, type and name, and whether the host serves byte
 * ranges. Asks for the first byte only.
 *
 * @returns {Promise<{ url: string, finalUrl: string, size: number|null, ranges: boolean, type: string, name: string, route: 'direct'|'proxy' }>}
 */
export async function probe(rawUrl, transport) {
    const url = parseHttpUrl(rawUrl);
    const host = new URL(url).host;
    const response = await transport.fetch(url, { headers: { Range: 'bytes=0-0' } });

    try {
        if (!response.ok) {
            throw new HttpStatusError(response.status, host);
        }

        const type = claimedType(response);

        if (isWebPage(type)) {
            const moved = new URL(response.url || url).host !== host;

            throw new ToolError(`${moved ? `${host} sent you on to ${new URL(response.url).host}, which answered` : `${host} answered`} `
                + 'with a web page, not a file. File hosts do that when the request is missing the cookies of the '
                + 'browser session the link came from: in DevTools → Network, right-click the file\'s request, '
                + 'choose Copy → Copy as cURL, and paste that here.');
        }

        let size = null;
        let ranges = false;

        if (response.status === 206) {
            const range = parseContentRange(response.headers.get('Content-Range'));
            ranges = range === null || range.start === 0;
            size = range?.total ?? null;
        } else {
            size = contentLength(response);
        }

        // Cross-origin, Content-Range is readable only when the host exposes it, but the
        // length of a whole-file answer always is.
        if (ranges && size === null && !response.viaServer) {
            const whole = await transport.fetch(url, {});
            size = whole.ok ? contentLength(whole) : null;
            whole.body?.cancel().catch(() => {});
        }

        return {
            url,
            finalUrl: response.url || url,
            size,
            ranges,
            type,
            name: fileName(response, url, type),
            route: response.viaServer ? 'proxy' : 'direct',
        };
    } finally {
        response.body?.cancel().catch(() => {});
    }
}

// ------------------------------------------------------------------ sinks

/**
 * Writes straight to disk through a FileSystemWritableFileStream (Chromium's save picker).
 * Parts land at their own offsets; the writes are queued, because the stream takes one at
 * a time.
 */
export function fileSink(writable) {
    let queue = Promise.resolve();

    const enqueue = (task) => {
        const next = queue.then(task);
        queue = next.catch(() => {});

        return next;
    };

    return {
        inMemory: false,
        write: (part, position, data) => enqueue(() => writable.write({ type: 'write', position, data })),
        restart: () => {}, // overwriting from offset 0 is enough
        partDone: () => {},
        close: () => enqueue(() => writable.close()).then(() => null),
        abort: () => enqueue(() => writable.abort()).catch(() => {}),
    };
}

/** Holds the file in this tab, then hands it over as one Blob. For browsers without a save picker. */
export function memorySink(type = '') {
    const parts = new Map();
    const entry = (part) => {
        if (!parts.has(part.index)) {
            parts.set(part.index, []);
        }

        return parts.get(part.index);
    };

    return {
        inMemory: true,
        write: (part, position, data) => {
            entry(part).push(data);

            return Promise.resolve();
        },
        restart: (part) => {
            parts.set(part.index, []);
        },
        // A finished part becomes a Blob, which the browser may keep on disk instead of in memory.
        partDone: (part) => {
            parts.set(part.index, [new Blob(entry(part))]);
        },
        close: async () => new Blob([...parts.keys()].sort((a, b) => a - b).flatMap((index) => parts.get(index)), {
            type: type || 'application/octet-stream',
        }),
        abort: async () => {
            parts.clear();
        },
    };
}

// ------------------------------------------------------------------ the job

export function splitParts(size, partBytes = DEFAULT_PART_BYTES) {
    const parts = [];

    for (let start = 0, index = 0; start < size; start += partBytes, index++) {
        const end = Math.min(size, start + partBytes) - 1;
        parts.push({ index, start, end, pos: start, done: false, whole: false });
    }

    return parts;
}

function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException('Aborted', 'AbortError'));
        };
        const timer = setTimeout(() => {
            signal.removeEventListener('abort', onAbort);
            resolve();
        }, ms);

        signal.addEventListener('abort', onAbort, { once: true });
    });
}

function isRetryable(error) {
    if (error instanceof HttpStatusError) {
        return error.status >= 500 || error.status === 429 || error.status === 408;
    }

    if (error instanceof ToolError) {
        // The proxy answers 502 when it could not reach the host; a refusal (400, 403) is final.
        return error.status !== null && error.status >= 500;
    }

    return true; // network errors, short reads
}

function retryDelay(attempt, error) {
    if (error instanceof HttpStatusError && error.status === 429) {
        return Math.min(120, Math.max(error.retryAfter ?? 0, 5 * attempt)) * 1000;
    }

    return Math.min(30_000, 1000 * 2 ** (attempt - 1)) + Math.random() * 500;
}

function retryAfterSeconds(response) {
    const seconds = Number(response.headers.get('Retry-After'));

    return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/**
 * Download `url` into `sink`. With `ranges` and a known `size` it fetches `connections`
 * parts at a time; otherwise it is one stream from the start.
 *
 * run() resolves with what the sink's close() returns (a Blob for memorySink, null for
 * fileSink). If it rejects with anything but DownloadCanceledError, every byte written so
 * far is kept: calling run() again resumes from there.
 *
 * Every request goes to the URL the admin gave, never to where it redirected: the proxy
 * strips cookies from a cross-host redirect, and asking the redirect target directly would
 * hand it those cookies.
 */
export function createJob({
    url,
    size,
    ranges,
    type = '',
    transport,
    sink,
    connections = DEFAULT_CONNECTIONS,
    partBytes = DEFAULT_PART_BYTES,
}) {
    const host = new URL(url).host;
    const parallel = ranges && size !== null && size > 0;
    const parts = parallel
        ? splitParts(size, partBytes)
        : [{ index: 0, start: 0, end: size === null || size === 0 ? null : size - 1, pos: 0, done: false, whole: true }];

    const stats = { retries: 0, active: 0 };
    let controller = null;
    let running = null;
    let canceled = false;
    let result;
    let finished = false;

    async function fetchOnce(part, signal) {
        const headers = {};

        if (part.whole && part.pos > 0) {
            if (ranges) {
                headers.Range = `bytes=${part.pos}-`;
            } else {
                // Without ranges a broken stream can only start over.
                sink.restart(part);
                part.pos = 0;
            }
        } else if (!part.whole) {
            headers.Range = `bytes=${part.pos}-${part.end}`;
        }

        const response = await transport.fetch(url, { headers, signal });
        const reader = response.body?.getReader();

        try {
            if (!response.ok) {
                throw new HttpStatusError(response.status, host, retryAfterSeconds(response));
            }

            if (isWebPage(claimedType(response)) && !isWebPage(type)) {
                throw new ToolError(`${host} started answering with a web page instead of the file. The link or its `
                    + 'cookies have probably expired: copy the request as cURL again and start over.');
            }

            if (headers.Range) {
                if (response.status !== 206) {
                    throw new ToolError(`${host} stopped serving byte ranges (it answered ${response.status}), so the `
                        + 'download cannot carry on. Start over with one connection.');
                }

                const range = parseContentRange(response.headers.get('Content-Range'));

                if (range && range.start !== part.pos) {
                    throw new ToolError(`${host} sent the wrong part of the file (bytes ${range.start}–${range.end} `
                        + `instead of ${part.pos}–${part.end ?? 'the end'}).`);
                }

                if (range?.total != null && size !== null && range.total !== size) {
                    throw new ToolError(`The file on ${host} changed while downloading (it is now `
                        + `${range.total.toLocaleString()} bytes, not ${size.toLocaleString()}). Start over.`);
                }
            }

            if (!reader) {
                throw new ShortReadError();
            }

            for (;;) {
                const { done, value } = await reader.read();

                if (done) {
                    break;
                }

                let chunk = value;

                // A host that ignores the end of the range sends on to the end of the file.
                if (part.end !== null && part.pos + chunk.byteLength > part.end + 1) {
                    chunk = chunk.subarray(0, part.end + 1 - part.pos);
                }

                if (chunk.byteLength > 0) {
                    await sink.write(part, part.pos, chunk);
                    part.pos += chunk.byteLength;
                }

                if (part.end !== null && part.pos > part.end) {
                    break;
                }
            }
        } catch (error) {
            if (error instanceof DOMException && error.name !== 'AbortError' && !(error instanceof TypeError)) {
                // QuotaExceededError, NotAllowedError …: the disk, not the network.
                throw new ToolError(`Could not write the file: ${error.message}`);
            }

            throw error;
        } finally {
            reader?.cancel().catch(() => {});
        }

        if (part.end !== null && part.pos <= part.end) {
            throw new ShortReadError();
        }
    }

    async function downloadPart(part, signal) {
        let attempt = 0;

        for (;;) {
            const before = part.pos;
            let failure;
            stats.active++;

            try {
                await fetchOnce(part, signal);
                part.done = true;
                sink.partDone(part);

                return;
            } catch (error) {
                if (signal.aborted || error?.name === 'AbortError') {
                    throw new DOMException('Aborted', 'AbortError');
                }

                // A part that got further this time has not been failing for good.
                attempt = part.pos > before && !(error instanceof HttpStatusError) ? 1 : attempt + 1;

                if (!isRetryable(error) || attempt >= MAX_ATTEMPTS) {
                    throw error;
                }

                failure = error;
                stats.retries++;
            } finally {
                stats.active--;
            }

            await sleep(retryDelay(attempt, failure), signal);
        }
    }

    async function runOnce() {
        controller = new AbortController();
        const { signal } = controller;
        const queue = parts.filter((part) => !part.done);
        let failure = null;

        const worker = async () => {
            while (failure === null && queue.length > 0) {
                const part = queue.shift();

                try {
                    await downloadPart(part, signal);
                } catch (error) {
                    if (error?.name !== 'AbortError' && failure === null) {
                        failure = error;
                        controller.abort(); // the other connections stop where they are, ready to resume
                    }
                }
            }
        };

        await Promise.all(Array.from({ length: Math.max(1, Math.min(connections, queue.length)) }, worker));

        // Aborted before run() settles, so the page may delete the file the moment it hears.
        if (canceled) {
            await sink.abort();
            throw new DownloadCanceledError();
        }

        if (failure) {
            throw failure;
        }

        result = await sink.close();
        finished = true;

        return result;
    }

    return {
        parts: parts.length,
        parallel,

        /** Start, or resume after a failure. */
        run() {
            if (canceled) {
                return Promise.reject(new DownloadCanceledError());
            }

            if (finished) {
                return Promise.resolve(result);
            }

            running ??= runOnce().finally(() => {
                running = null;
            });

            return running;
        },

        async cancel() {
            if (canceled || finished) {
                return;
            }

            canceled = true;
            controller?.abort();

            if (running) {
                await running.catch(() => {}); // run() aborts the sink on its way out
            } else {
                await sink.abort();
            }
        },

        progress() {
            return {
                bytes: parts.reduce((sum, part) => sum + (part.pos - part.start), 0),
                total: size,
                partsDone: parts.filter((part) => part.done).length,
                parts: parts.length,
                active: stats.active,
                retries: stats.retries,
            };
        },
    };
}
