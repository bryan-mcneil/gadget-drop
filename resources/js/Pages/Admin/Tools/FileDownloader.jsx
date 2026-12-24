import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import * as engine from '@/lib/file-download';
import { createTransport } from '@/lib/proxy-transport';
import { Head } from '@inertiajs/react';
import { useEffect, useRef, useState } from 'react';

// Admin-only: save one large file as parallel byte ranges (206 Partial Content), resuming a
// dropped part from its last byte. The work runs in this tab (lib/file-download.js); the
// server only fetches for it through the HLS downloader's proxy (HlsDownloaderController::proxy)
// when the host blocks the browser or needs the cookies of the session the link came from.

// Above this, a browser without a save picker is likely to run out of memory.
const MEMORY_WARNING_BYTES = 2 * 1024 ** 3;

const CONNECTION_CHOICES = [1, 2, 3, 4, 6, 8];

const PART_CHOICES = [4, 8, 16, 32, 64]; // MiB

const ROUTE_OPTIONS = [
    {
        value: 'auto',
        label: 'Auto',
        hint: 'Read the host from this browser; switch to the server when it blocks cross-origin reads or answers 401/403.',
    },
    {
        value: 'proxy',
        label: 'Through the server',
        hint: 'Every request goes through this site. Happens automatically once a Referer or extra headers are set.',
    },
    {
        value: 'direct',
        label: 'Browser only',
        hint: 'Never involve the server. Fails on hosts that block cross-origin reads, and ignores the headers above.',
    },
];

export default function FileDownloader() {
    const [input, setInput] = useState('');
    const [referer, setReferer] = useState('');
    const [extraHeaders, setExtraHeaders] = useState('');
    const [mode, setMode] = useState('auto');
    const [showOptions, setShowOptions] = useState(false);

    const [status, setStatus] = useState('idle'); // idle | inspecting | ready | downloading | stopped | done
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [file, setFile] = useState(null);
    const [fileName, setFileName] = useState('');
    const [connections, setConnections] = useState(engine.DEFAULT_CONNECTIONS);
    const [partMiB, setPartMiB] = useState(engine.DEFAULT_PART_BYTES / engine.MiB);
    const [progress, setProgress] = useState(null);
    const [hosts, setHosts] = useState({});
    const [result, setResult] = useState(null);

    const settings = useRef({ mode, referer, extraHeaders });
    const current = useRef(null); // { job, handle, name, startedAt, route }
    const samples = useRef([]);

    const canSaveToDisk = typeof window.showSaveFilePicker === 'function';
    const busy = status === 'inspecting' || status === 'downloading';
    const jobOpen = status === 'downloading' || status === 'stopped';

    // The transport reads these per request, so edits apply to the next request (and a
    // stopped download can resume with fresh cookies).
    useEffect(() => {
        settings.current = { mode, referer, extraHeaders };
    }, [mode, referer, extraHeaders]);

    // While a download is open: refresh the readout twice a second and guard the tab.
    useEffect(() => {
        if (!jobOpen) {
            return undefined;
        }

        const tick = () => {
            const job = current.current?.job;

            if (!job) {
                return;
            }

            const now = Date.now();
            const snapshot = job.progress();
            samples.current = [...samples.current, { t: now, bytes: snapshot.bytes }].filter((sample) => now - sample.t <= 6000);
            const oldest = samples.current[0];
            const speed = now - oldest.t > 900 ? ((snapshot.bytes - oldest.bytes) / (now - oldest.t)) * 1000 : null;

            setProgress({ ...snapshot, speed, startedAt: current.current.startedAt, now });
        };

        tick();
        const timer = setInterval(tick, 500);
        const warn = (event) => {
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', warn);

        return () => {
            clearInterval(timer);
            window.removeEventListener('beforeunload', warn);
        };
    }, [jobOpen]);

    // Leaving the page cancels an open download and deletes its half-written file.
    useEffect(() => () => {
        const open = current.current;

        if (open) {
            open.job.cancel().then(() => removeFile(open.handle));
        }
    }, []);

    // An object URL pins the finished file in memory until it is revoked.
    useEffect(() => () => {
        if (result?.href) {
            URL.revokeObjectURL(result.href);
        }
    }, [result]);

    function transport(probedRoute = null) {
        return createTransport({
            proxyUrl: route('admin.tools.hls-downloader.proxy'),
            // Once a probe has found the route that works, stay on it: a network blip on a
            // direct read must not quietly move the rest of the file onto the server.
            getSettings: () => {
                const { mode: chosen, referer: ref, extraHeaders: extra } = settings.current;
                const headersSet = ref.trim() !== '' || extra.trim() !== '';
                const pinned = chosen === 'auto' && probedRoute && !headersSet ? probedRoute : chosen;

                return { mode: pinned, referer: ref, extraHeaders: extra };
            },
            onRoute: (origin, via) => setHosts((known) => ({ ...known, [new URL(origin).host]: via })),
        });
    }

    function applyHeaders(text) {
        settings.current = { ...settings.current, referer: '', extraHeaders: text };
        setReferer('');
        setExtraHeaders(text);
    }

    /** The Extra headers box takes a cURL command too: its headers replace the box's contents. */
    function changeExtraHeaders(value) {
        if (!engine.looksLikeCurl(value)) {
            setExtraHeaders(value);

            return;
        }

        try {
            const parsed = engine.parseCurl(value);
            applyHeaders(engine.headerLines(parsed.headers));
            setNotice(curlNotice(parsed));
            setError(null);
        } catch (e) {
            setExtraHeaders(value);
            setError(engine.describeError(e));
        }
    }

    async function inspect() {
        let target = input.trim();
        setError(null);
        setNotice(null);
        setResult(null);
        setFile(null);
        setHosts({});

        try {
            if (engine.looksLikeCurl(target)) {
                const parsed = engine.parseCurl(target);
                target = parsed.url;
                setInput(parsed.url);
                applyHeaders(engine.headerLines(parsed.headers));
                setShowOptions(true);
                setNotice(curlNotice(parsed));
            }

            setStatus('inspecting');
            const found = await engine.probe(target, transport());

            setFile(found);
            setFileName(found.name);
            setStatus('ready');
        } catch (e) {
            setError(engine.describeError(e));
            setStatus('idle');
        }
    }

    async function download() {
        const name = cleanName(fileName);
        let handle = null;

        if (canSaveToDisk) {
            try {
                // The first await in the click handler: the picker needs the click's user activation.
                handle = await window.showSaveFilePicker({ suggestedName: name });
            } catch (e) {
                if (e?.name === 'AbortError') {
                    return; // picker dismissed
                }
                // Anything else (e.g. a blocked picker): keep the file in memory instead.
            }
        }

        const writable = handle ? await handle.createWritable() : null;

        current.current = {
            job: engine.createJob({
                url: file.url,
                size: file.size,
                ranges: file.ranges,
                type: file.type,
                transport: transport(file.route),
                sink: writable ? engine.fileSink(writable) : engine.memorySink(file.type),
                connections,
                partBytes: partMiB * engine.MiB,
            }),
            handle,
            name,
            startedAt: Date.now(),
        };

        setResult(null);
        setProgress(null);
        await run();
    }

    async function run() {
        const open = current.current;
        samples.current = [];
        setError(null);
        setStatus('downloading');

        try {
            const blob = await open.job.run();
            const href = blob ? URL.createObjectURL(blob) : null;

            if (href) {
                saveBlob(href, open.name);
            }

            setResult({
                name: open.handle?.name ?? open.name,
                href,
                bytes: blob ? blob.size : (await open.handle.getFile()).size,
                seconds: (Date.now() - open.startedAt) / 1000,
            });
            current.current = null;
            setStatus('done');
        } catch (e) {
            if (e instanceof engine.DownloadCanceledError) {
                await removeFile(open.handle);
                current.current = null;
                setError('Download canceled.');
                setStatus('ready');

                return;
            }

            setError(engine.describeError(e));
            setStatus('stopped');
        }
    }

    async function cancel() {
        const open = current.current;

        if (!open) {
            return;
        }

        if (status === 'downloading') {
            await open.job.cancel(); // run() settles the rest

            return;
        }

        await open.job.cancel();
        await removeFile(open.handle);
        current.current = null;
        setError('Download canceled.');
        setStatus('ready');
    }

    const headersSet = referer.trim() !== '' || extraHeaders.trim() !== '';
    const parallel = file ? file.ranges && file.size !== null && file.size > 0 : false;
    const partCount = parallel ? Math.ceil(file.size / (partMiB * engine.MiB)) : 1;
    const viaServer = file && (mode === 'proxy' || (mode === 'auto' && (headersSet || file.route === 'proxy')));

    return (
        <AuthenticatedLayout header={
            <div>
                <h2 className="text-xl font-semibold text-gray-800">File Downloader</h2>
                <p className="text-sm text-gray-500 mt-0.5">
                    Save a large file over several connections in byte ranges (206 Partial Content), picking up where a dropped connection left off.
                </p>
            </div>
        }>
            <Head title="File Downloader">
                <meta head-key="robots" name="robots" content="noindex, nofollow" />
            </Head>

            <div className="py-8 px-4 max-w-3xl mx-auto space-y-6">

                <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
                    <form
                        onSubmit={(e) => {
                            e.preventDefault();
                            if (input.trim()) inspect();
                        }}
                        className="p-6 space-y-4"
                    >
                        <div className="space-y-1.5">
                            <label htmlFor="file-url" className="block text-sm font-medium text-gray-700">
                                File URL, or the request copied as cURL
                            </label>
                            <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
                                <textarea
                                    id="file-url"
                                    rows={input.includes('\n') ? 6 : 2}
                                    value={input}
                                    onChange={(e) => setInput(e.target.value)}
                                    onKeyDown={(e) => {
                                        if (e.key === 'Enter' && !e.shiftKey && !engine.looksLikeCurl(input)) {
                                            e.preventDefault();
                                            e.currentTarget.form.requestSubmit();
                                        }
                                    }}
                                    placeholder={"https://example.com/files/video.mp4\nor: curl 'https://…' -H 'cookie: …'"}
                                    required
                                    disabled={busy || jobOpen}
                                    spellCheck={false}
                                    className="min-w-0 flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2.5 resize-y focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:bg-gray-50"
                                />
                                <button
                                    type="submit"
                                    disabled={busy || jobOpen || !input.trim()}
                                    className="inline-flex items-center justify-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white
                                               px-5 py-2.5 rounded-lg text-sm font-semibold transition-colors disabled:opacity-40">
                                    {status === 'inspecting' ? <><Spinner />Inspecting...</> : 'Inspect'}
                                </button>
                            </div>
                        </div>

                        {notice && (
                            <p className="text-xs text-indigo-800 bg-indigo-50 border border-indigo-100 rounded-lg px-3 py-2">{notice}</p>
                        )}

                        <button
                            type="button"
                            onClick={() => setShowOptions((shown) => !shown)}
                            aria-expanded={showOptions}
                            className="text-xs font-medium text-indigo-600 hover:text-indigo-800">
                            {showOptions ? 'Hide request options' : `Request options${headersSet ? ' (headers set)' : ''}`}
                        </button>

                        {showOptions && (
                            <div className="space-y-4 border-t border-gray-100 pt-4">
                                <div className="space-y-1.5">
                                    <label htmlFor="file-referer" className="block text-sm font-medium text-gray-700">
                                        Referer
                                        <span className="ml-1.5 text-xs font-normal text-gray-500">
                                            (the page the link came from; a matching Origin is sent too)
                                        </span>
                                    </label>
                                    <input
                                        id="file-referer"
                                        type="url"
                                        value={referer}
                                        onChange={(e) => setReferer(e.target.value)}
                                        placeholder="https://example.com/d/abc123"
                                        disabled={status === 'downloading'}
                                        className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:bg-gray-50"
                                    />
                                </div>

                                <div className="space-y-1.5">
                                    <label htmlFor="file-headers" className="block text-sm font-medium text-gray-700">
                                        Extra headers
                                        <span className="ml-1.5 text-xs font-normal text-gray-500">
                                            (one "Name: value" per line, or paste a fresh cURL command to replace them all)
                                        </span>
                                    </label>
                                    <textarea
                                        id="file-headers"
                                        rows={5}
                                        value={extraHeaders}
                                        onChange={(e) => changeExtraHeaders(e.target.value)}
                                        placeholder={'Cookie: accountToken=...\nReferer: https://...'}
                                        disabled={status === 'downloading'}
                                        spellCheck={false}
                                        className="w-full font-mono text-xs text-gray-700 border border-gray-300 rounded-lg p-3 bg-gray-50 resize-y focus:outline-none focus:ring-2 focus:ring-indigo-400"
                                    />
                                </div>

                                <fieldset className="space-y-2">
                                    <legend className="text-sm font-medium text-gray-700">Route</legend>
                                    {ROUTE_OPTIONS.map((option) => (
                                        <label key={option.value} className="flex items-start gap-2.5 text-sm">
                                            <input
                                                type="radio"
                                                name="file-route"
                                                value={option.value}
                                                checked={mode === option.value}
                                                onChange={() => setMode(option.value)}
                                                disabled={status === 'downloading'}
                                                className="mt-0.5 text-indigo-600 focus:ring-indigo-400"
                                            />
                                            <span>
                                                <span className="font-medium text-gray-800">{option.label}</span>
                                                <span className="block text-xs text-gray-500">{option.hint}</span>
                                            </span>
                                        </label>
                                    ))}
                                </fieldset>
                            </div>
                        )}
                    </form>
                </section>

                {error && (
                    <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                        {error}
                    </p>
                )}

                {file && (
                    <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
                        <div className="px-6 py-4 border-b border-gray-100 flex flex-wrap items-center gap-x-3 gap-y-1">
                            <h3 className="text-sm font-semibold text-gray-800">File</h3>
                            <span className="text-xs text-gray-500">
                                {[file.size === null ? 'unknown size' : formatBytes(file.size), file.type || null, new URL(file.url).host]
                                    .filter(Boolean)
                                    .join(' · ')}
                            </span>
                            <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                                parallel ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-50 text-amber-800'
                            }`}>
                                {parallel ? 'Byte ranges' : 'No byte ranges'}
                            </span>
                        </div>

                        <div className="p-6 space-y-5">
                            {!parallel && (
                                <p className="text-sm text-gray-600">
                                    {file.size === null
                                        ? 'The host did not say how big the file is, so it comes down over one connection.'
                                        : 'This host does not serve byte ranges, so the file comes down over one connection, and a dropped connection starts it over.'}
                                    {viaServer && ' Through the server, a very large file can hit the host\'s time limit.'}
                                </p>
                            )}

                            <div className="space-y-1.5">
                                <label htmlFor="file-name" className="block text-sm font-medium text-gray-700">File name</label>
                                <input
                                    id="file-name"
                                    type="text"
                                    value={fileName}
                                    onChange={(e) => setFileName(e.target.value)}
                                    disabled={jobOpen}
                                    className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:bg-gray-50"
                                />
                                <p className="text-xs text-gray-500">
                                    {canSaveToDisk
                                        ? 'You choose where to save it, and each part is written straight to disk.'
                                        : 'This browser keeps the file in memory, then downloads it. Chrome or Edge can write straight to disk instead.'}
                                    {!canSaveToDisk && file.size > MEMORY_WARNING_BYTES && ' At this size it may run out of memory.'}
                                    {viaServer && ' Every byte passes through this site\'s server.'}
                                </p>
                            </div>

                            {parallel && (
                                <div className="grid gap-4 sm:grid-cols-2">
                                    <div className="space-y-1.5">
                                        <label htmlFor="file-connections" className="block text-sm font-medium text-gray-700">Connections</label>
                                        <select
                                            id="file-connections"
                                            value={connections}
                                            onChange={(e) => setConnections(Number(e.target.value))}
                                            disabled={jobOpen}
                                            className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:bg-gray-50">
                                            {CONNECTION_CHOICES.map((count) => (
                                                <option key={count} value={count}>{count === 1 ? '1 (one part at a time)' : `${count} at once`}</option>
                                            ))}
                                        </select>
                                    </div>
                                    <div className="space-y-1.5">
                                        <label htmlFor="file-part" className="block text-sm font-medium text-gray-700">Part size</label>
                                        <select
                                            id="file-part"
                                            value={partMiB}
                                            onChange={(e) => setPartMiB(Number(e.target.value))}
                                            disabled={jobOpen}
                                            className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400 disabled:bg-gray-50">
                                            {PART_CHOICES.map((mib) => (
                                                <option key={mib} value={mib}>{mib} MB</option>
                                            ))}
                                        </select>
                                    </div>
                                    <p className="sm:col-span-2 -mt-2 text-xs text-gray-500">
                                        {plural(partCount, 'part', 'parts')}. A host that answers 429 or keeps dropping connections usually wants fewer at once.
                                    </p>
                                </div>
                            )}

                            {jobOpen && progress ? (
                                <DownloadProgress
                                    progress={progress}
                                    hosts={hosts}
                                    stopped={status === 'stopped'}
                                    onResume={run}
                                    onCancel={cancel}
                                />
                            ) : (
                                <button
                                    type="button"
                                    onClick={download}
                                    disabled={busy || !fileName.trim()}
                                    className="inline-flex items-center gap-2 bg-indigo-600 hover:bg-indigo-700 text-white
                                               px-6 py-2.5 rounded-lg text-sm font-semibold transition-colors disabled:opacity-40">
                                    <DownloadIcon className="w-4 h-4" />
                                    Download
                                </button>
                            )}
                        </div>
                    </section>
                )}

                {status === 'done' && result && (
                    <section className="bg-emerald-50 border border-emerald-200 rounded-xl px-6 py-4 flex flex-wrap items-center gap-x-4 gap-y-1">
                        <span className="text-sm font-semibold text-emerald-800">Saved {result.name}</span>
                        <span className="text-xs text-emerald-700">
                            {formatBytes(result.bytes)} in {formatDuration(result.seconds)}
                        </span>
                        {result.href && (
                            <a href={result.href} download={result.name} className="text-xs font-semibold text-emerald-800 underline">
                                Save again
                            </a>
                        )}
                    </section>
                )}

                <details className="bg-white border border-gray-200 rounded-xl px-6 py-4 text-sm text-gray-600">
                    <summary className="cursor-pointer font-semibold text-gray-800">Copying the request from DevTools</summary>
                    <div className="mt-3 space-y-3">
                        <ol className="list-decimal pl-5 space-y-1">
                            <li>Open the page the file comes from, press F12, and switch to the <strong>Network</strong> tab.</li>
                            <li>Start the download or the video. The file's request is the big one, usually with status <code>206</code> or <code>200</code>.</li>
                            <li>
                                Right-click it, choose Copy → <strong>Copy as cURL</strong> (bash or cmd both work), and paste it above.
                                Cancel the browser's own download afterwards if it started one.
                            </li>
                        </ol>
                        <p>
                            File hosts tie download links to the browser session that opened them, so a bare URL is usually refused
                            or bounced to a web page. The cURL copy carries that session's cookies, and the server replays them.
                        </p>
                        <p>
                            Cookies and links expire. If a download stops partway, paste a fresh cURL into <strong>Extra headers</strong>
                            and press Resume: the parts already saved are kept.
                        </p>
                    </div>
                </details>
            </div>
        </AuthenticatedLayout>
    );
}

function DownloadProgress({ progress, hosts, stopped, onResume, onCancel }) {
    const elapsed = (progress.now - progress.startedAt) / 1000;
    const ratio = progress.total ? progress.bytes / progress.total : null;
    const percent = ratio === null ? null : Math.min(100, Math.floor(ratio * 100));
    const remaining = progress.speed && progress.total ? (progress.total - progress.bytes) / progress.speed : null;

    return (
        <div className="space-y-3" aria-live="polite">
            <div className="h-2 rounded-full bg-gray-100 overflow-hidden">
                <div
                    className={`h-full transition-all duration-500 motion-reduce:transition-none ${stopped ? 'bg-amber-500' : 'bg-indigo-600'}`}
                    style={{ width: `${percent ?? 0}%` }}
                />
            </div>
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-gray-600">
                {percent !== null && <span className="font-semibold text-gray-800">{percent}%</span>}
                <span>
                    {formatBytes(progress.bytes)}{progress.total ? ` of ${formatBytes(progress.total)}` : ''}
                </span>
                {!stopped && progress.speed !== null && <span>{formatBytes(progress.speed)}/s</span>}
                <span>{formatDuration(elapsed)} elapsed</span>
                {!stopped && remaining !== null && <span>about {formatDuration(remaining)} left</span>}
                {progress.parts > 1 && <span>{progress.partsDone} of {progress.parts} parts</span>}
                {!stopped && progress.active > 0 && <span>{plural(progress.active, 'connection', 'connections')}</span>}
                {progress.retries > 0 && <span>{plural(progress.retries, 'retry', 'retries')}</span>}
                <span className="ml-auto flex items-center gap-4">
                    {stopped && (
                        <button type="button" onClick={onResume} className="font-semibold text-indigo-600 hover:text-indigo-800">
                            Resume
                        </button>
                    )}
                    <button type="button" onClick={onCancel} className="font-semibold text-red-600 hover:text-red-800">
                        Cancel
                    </button>
                </span>
            </div>
            {stopped && (
                <p className="text-xs text-gray-500">
                    Stopped, with every byte saved so far kept. If the host refused the request, paste a fresh cURL into
                    Extra headers first. Resume carries on from where each part stopped.
                </p>
            )}
            {Object.keys(hosts).length > 0 && (
                <ul className="text-xs text-gray-500 space-y-0.5">
                    {Object.entries(hosts).map(([host, via]) => (
                        <li key={host}>
                            <code>{host}</code> {via === 'proxy' ? 'through the server' : 'direct from this browser'}
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}

function curlNotice(parsed) {
    const count = Object.keys(parsed.headers).length;
    const cookies = Object.keys(parsed.headers).some((name) => name.toLowerCase() === 'cookie');
    const warnings = parsed.warnings.length > 0 ? ` ${parsed.warnings.join(' ')}` : '';

    return `Read the cURL command: ${plural(count, 'header', 'headers')}${cookies ? ', cookies included' : ''}. `
        + `They are under Request options, and the server sends them for you.${warnings}`;
}

async function removeFile(handle) {
    try {
        await handle?.remove?.();
    } catch {
        // Older Chromium cannot delete it; the aborted write left it empty.
    }
}

function cleanName(name) {
    return engine.sanitizeFileName(name) || 'download';
}

function saveBlob(href, name) {
    const link = document.createElement('a');
    link.href = href;
    link.download = name;
    document.body.appendChild(link);
    link.click();
    link.remove();
}

function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
}

function formatBytes(bytes) {
    if (!bytes) {
        return '0 B';
    }

    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const power = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);

    return `${(bytes / 1024 ** power).toFixed(power === 0 ? 0 : 1)} ${units[power]}`;
}

function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) {
        return 'unknown';
    }

    const total = Math.round(seconds);
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = String(total % 60).padStart(2, '0');

    return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${secs}` : `${minutes}:${secs}`;
}

function Spinner() {
    return (
        <svg className="animate-spin motion-reduce:animate-none w-4 h-4" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
        </svg>
    );
}

function DownloadIcon({ className }) {
    return (
        <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
        </svg>
    );
}
