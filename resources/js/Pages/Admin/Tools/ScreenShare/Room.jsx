import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { HostSession } from '@/lib/screen-share/host';
import { CODEC_CHOICES, PRESETS, formatKbps } from '@/lib/screen-share/media';
import { Head, Link, router, usePage } from '@inertiajs/react';
import { useEffect, useRef, useState } from 'react';

// Host console for one watch-party room. The engine (lib/screen-share/host.js) does the
// capture, the per-viewer connections, and the polling; this page renders its snapshots.

const CODEC_LABELS = { auto: 'Auto', AV1: 'AV1', VP9: 'VP9', H264: 'H.264', VP8: 'VP8' };

const SURFACE_LABELS = { browser: 'Tab', window: 'Window', monitor: 'Screen' };

const PHASES = {
    waiting: { label: 'Waiting', tone: 'bg-gray-100 text-gray-600' },
    connecting: { label: 'Connecting…', tone: 'bg-amber-50 text-amber-700' },
    watching: { label: 'Watching', tone: 'bg-green-50 text-green-700' },
    reconnecting: { label: 'Reconnecting…', tone: 'bg-amber-50 text-amber-700' },
};

const LIMITATIONS = {
    bandwidth: 'Held back by bandwidth: their download or your upload.',
    cpu: 'Held back by your computer’s encoder. Try a lower quality or another codec.',
};

export default function ScreenShareRoom({ room, iceServers, maxViewers }) {
    const { flash } = usePage().props;
    const engine = useRef(null);
    const preview = useRef(null);
    const [snap, setSnap] = useState(null);
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        const session = new HostSession({
            iceServers,
            urls: {
                signal: route('admin.tools.screen-share.signal', room.id),
                offer: (viewerId) => route('admin.tools.screen-share.offer', [room.id, viewerId]),
                remove: (viewerId) => route('admin.tools.screen-share.remove', [room.id, viewerId]),
            },
            onChange: setSnap,
        });
        engine.current = session;
        setSnap(session.snapshot());

        return () => session.destroy();
    }, [room.id]);

    const sharing = Boolean(snap?.sharing);
    const stream = snap?.stream ?? null;

    useEffect(() => {
        if (preview.current && preview.current.srcObject !== stream) {
            preview.current.srcObject = stream;
        }
    }, [stream]);

    // Leaving the page ends the share for everyone, so ask first.
    useEffect(() => {
        if (!sharing) {
            return undefined;
        }

        const warn = (event) => {
            event.preventDefault();
            event.returnValue = '';
        };
        window.addEventListener('beforeunload', warn);
        const removeGuard = router.on('before', (event) => {
            if (event.detail.visit.method !== 'get') {
                return true;
            }
            return window.confirm('Leaving this page stops sharing for everyone. Leave anyway?');
        });

        return () => {
            window.removeEventListener('beforeunload', warn);
            removeGuard();
        };
    }, [sharing]);

    function copyLink() {
        navigator.clipboard?.writeText(room.url).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
        });
    }

    function rotateLink() {
        if (confirm('Make a new link? The current one stops working and everyone in the room is dropped.')) {
            router.post(route('admin.tools.screen-share.rotate', room.id), {}, { preserveScroll: true });
        }
    }

    if (!snap) {
        return null;
    }

    const settings = snap.settings;
    const viewers = snap.viewers;
    const watching = viewers.filter((viewer) => viewer.phase === 'watching');
    const uploadKbps = watching.reduce((sum, viewer) => sum + (viewer.stats?.videoKbps ?? 0) + (viewer.stats?.audioKbps ?? 0), 0);

    return (
        <AuthenticatedLayout
            header={
                <div className="flex items-center gap-3">
                    <Link href={route('admin.tools.screen-share.index')} className="text-sm text-gray-500 hover:text-gray-800">
                        Screen Share
                    </Link>
                    <span className="text-gray-300">/</span>
                    <h2 className="text-xl font-semibold text-gray-800 truncate">{room.name}</h2>
                </div>
            }>
            <Head title={`${sharing ? '● ' : ''}${room.name} · Screen Share`} />

            <div className="py-8 px-4 max-w-6xl mx-auto space-y-6">
                {flash?.success && (
                    <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">{flash.success}</div>
                )}
                {snap.expired && (
                    <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-3">
                        Your admin session expired, so new friends can’t connect. Reload the page to carry on.
                    </p>
                )}
                {snap.offline && !snap.expired && (
                    <p role="status" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
                        Can’t reach the site right now. Friends already watching keep watching; new ones connect once it’s back.
                    </p>
                )}
                {snap.error && (
                    <p role="alert" className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-4 py-3">{snap.error}</p>
                )}

                {/* Invite link */}
                <section className="bg-white border border-gray-200 rounded-xl p-5 flex flex-col gap-3 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-gray-700">Invite link</p>
                        <input
                            readOnly
                            value={room.url}
                            onFocus={(e) => e.target.select()}
                            aria-label="Invite link"
                            className="mt-1 w-full font-mono text-xs text-gray-700 border border-gray-200 bg-gray-50 rounded-lg px-3 py-2"
                        />
                    </div>
                    <div className="flex gap-2 sm:pt-6">
                        <button
                            type="button"
                            onClick={copyLink}
                            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-semibold text-white hover:bg-indigo-700">
                            {copied ? 'Copied' : 'Copy link'}
                        </button>
                        <button
                            type="button"
                            onClick={rotateLink}
                            disabled={sharing}
                            title={sharing ? 'Stop sharing first' : 'Replace the link; the old one stops working'}
                            className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-40">
                            New link
                        </button>
                    </div>
                </section>

                <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_22rem]">
                    <div className="space-y-6 min-w-0">
                        {/* Stage */}
                        <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
                            <div className="relative aspect-video bg-gray-950">
                                <video ref={preview} autoPlay muted playsInline className="absolute inset-0 h-full w-full object-contain" />

                                {!sharing && (
                                    <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 p-6 text-center">
                                        <p className="text-gray-300 text-sm max-w-sm">
                                            {viewers.length > 0
                                                ? `${plural(viewers.length, 'friend is', 'friends are')} waiting. They connect the moment you start.`
                                                : 'Pick a tab, window, or screen. Friends with the link see it within seconds.'}
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => engine.current.start()}
                                            disabled={snap.starting}
                                            className="rounded-full bg-white px-6 py-3 text-sm font-bold text-gray-900 shadow hover:bg-gray-100 disabled:opacity-60">
                                            {snap.starting ? 'Choose what to share…' : 'Start sharing'}
                                        </button>
                                    </div>
                                )}

                                {sharing && (
                                    <span className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-black/70 px-2.5 py-1 text-xs font-bold text-white">
                                        <span className="h-2 w-2 rounded-full bg-red-500" aria-hidden="true" />
                                        Live
                                    </span>
                                )}
                            </div>

                            {sharing && (
                                <div className="px-5 py-4 flex flex-wrap items-center gap-x-4 gap-y-3">
                                    <p className="text-sm text-gray-600 min-w-0 flex-1">
                                        {[
                                            SURFACE_LABELS[snap.capture?.surface],
                                            snap.capture?.width && `${snap.capture.width}×${snap.capture.height}`,
                                            snap.capture?.fps && `${snap.capture.fps} fps`,
                                            snap.capture?.hasAudio ? 'with sound' : 'no sound',
                                        ]
                                            .filter(Boolean)
                                            .join(' · ')}
                                    </p>
                                    <button
                                        type="button"
                                        onClick={() => engine.current.changeSource()}
                                        disabled={snap.starting}
                                        className="rounded-lg border border-gray-300 px-4 py-2 text-sm font-semibold text-gray-700 hover:bg-gray-50 disabled:opacity-40">
                                        Change source
                                    </button>
                                    <button
                                        type="button"
                                        onClick={() => engine.current.stop()}
                                        className="rounded-lg bg-red-600 px-4 py-2 text-sm font-semibold text-white hover:bg-red-700">
                                        Stop sharing
                                    </button>
                                </div>
                            )}
                        </section>

                        {sharing && snap.capture && !snap.capture.hasAudio && (
                            <p role="alert" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-4 py-3">
                                Friends can’t hear anything: no sound is being shared. Click <strong>Change source</strong>, pick a Chrome tab and
                                turn on “Also share tab audio”, or pick your entire screen and turn on “Also share system audio”.
                            </p>
                        )}

                        {/* Quality */}
                        <section className="bg-white border border-gray-200 rounded-xl p-6 space-y-5">
                            <fieldset className="space-y-2">
                                <legend className="text-sm font-medium text-gray-700">Quality</legend>
                                <div className="grid gap-2 sm:grid-cols-2">
                                    {Object.entries(PRESETS).map(([key, preset]) => (
                                        <label
                                            key={key}
                                            className={`flex items-start gap-3 rounded-lg border px-3 py-2.5 text-sm cursor-pointer ${
                                                settings.preset === key ? 'border-indigo-400 bg-indigo-50' : 'border-gray-200 hover:border-gray-300'
                                            }`}>
                                            <input
                                                type="radio"
                                                name="screen-share-preset"
                                                checked={settings.preset === key}
                                                onChange={() => engine.current.setSettings({ preset: key })}
                                                className="mt-0.5 text-indigo-600 focus:ring-indigo-400"
                                            />
                                            <span>
                                                <span className="block font-medium text-gray-800">{preset.label}</span>
                                                <span className="block text-xs text-gray-500">{preset.detail}</span>
                                            </span>
                                        </label>
                                    ))}
                                </div>
                            </fieldset>

                            <div className="grid gap-5 sm:grid-cols-2">
                                <fieldset className="space-y-2">
                                    <legend className="text-sm font-medium text-gray-700">Optimize for</legend>
                                    <div className="inline-flex rounded-lg border border-gray-300 p-0.5">
                                        {[
                                            ['motion', 'Motion'],
                                            ['detail', 'Sharp text'],
                                        ].map(([value, label]) => (
                                            <button
                                                key={value}
                                                type="button"
                                                aria-pressed={settings.optimize === value}
                                                onClick={() => engine.current.setSettings({ optimize: value })}
                                                className={`rounded-md px-3 py-1.5 text-sm font-medium ${
                                                    settings.optimize === value ? 'bg-indigo-600 text-white' : 'text-gray-600 hover:text-gray-900'
                                                }`}>
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                    <p className="text-xs text-gray-500">
                                        {settings.optimize === 'motion'
                                            ? 'Keeps video and games smooth; drops resolution first when bandwidth runs short.'
                                            : 'Keeps text crisp for slides and code; drops frame rate first.'}
                                    </p>
                                </fieldset>

                                <div className="space-y-2">
                                    <label htmlFor="screen-share-codec" className="block text-sm font-medium text-gray-700">
                                        Video codec
                                    </label>
                                    <select
                                        id="screen-share-codec"
                                        value={settings.codec}
                                        onChange={(e) => engine.current.setSettings({ codec: e.target.value })}
                                        className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2 focus:outline-none focus:ring-2 focus:ring-indigo-400">
                                        {CODEC_CHOICES.map((codec) => (
                                            <option key={codec} value={codec}>
                                                {CODEC_LABELS[codec]}
                                            </option>
                                        ))}
                                    </select>
                                    <p className="text-xs text-gray-500">
                                        {settings.codec === 'auto'
                                            ? snap.codecs
                                                ? `Using ${CODEC_LABELS[snap.codecs[0]]} first: ${
                                                      snap.hardwareCodecs.includes(snap.codecs[0])
                                                          ? 'your graphics chip encodes it'
                                                          : 'no hardware encoder found, so the lightest software one'
                                                  }.`
                                                : 'Picks a codec your graphics chip can encode, when there is one.'
                                            : 'Changing it reconnects everyone for a second.'}
                                    </p>
                                </div>
                            </div>
                        </section>
                    </div>

                    {/* Viewers */}
                    <aside className="space-y-6 min-w-0">
                        <section className="bg-white border border-gray-200 rounded-xl overflow-hidden">
                            <div className="px-5 py-4 border-b border-gray-100 flex items-baseline justify-between gap-3">
                                <h3 className="text-sm font-semibold text-gray-800">In the room</h3>
                                <span className="text-xs text-gray-500">
                                    {viewers.length} / {maxViewers}
                                    {uploadKbps > 0 && ` · ${formatKbps(uploadKbps)} up`}
                                </span>
                            </div>

                            {viewers.length === 0 ? (
                                <p className="px-5 py-6 text-sm text-gray-500">Nobody yet. Copy the invite link and send it to your friends.</p>
                            ) : (
                                <ul className="divide-y divide-gray-100">
                                    {viewers.map((viewer) => (
                                        <ViewerRow
                                            key={viewer.id}
                                            viewer={viewer}
                                            sharing={sharing}
                                            onRemove={() => {
                                                if (confirm(`Remove ${viewer.name}? To keep someone out for good, make a new link.`)) {
                                                    engine.current.removeViewer(viewer.id);
                                                }
                                            }}
                                        />
                                    ))}
                                </ul>
                            )}
                        </section>

                        <section className="bg-white border border-gray-200 rounded-xl p-5 text-sm text-gray-600 space-y-2">
                            <h3 className="font-semibold text-gray-800">For the best picture</h3>
                            <ul className="list-disc pl-5 space-y-1.5">
                                <li>Share a Chrome tab rather than a window: it’s the smoothest and carries the tab’s sound.</li>
                                <li>Use a wired connection if you can. Each friend gets their own stream, so your upload needs about the bitrate above times the number of friends.</li>
                                <li>
                                    Netflix, Disney+, and other DRM services block screen capture, so friends see a black picture. Play your own files
                                    or unprotected sites.
                                </li>
                            </ul>
                        </section>
                    </aside>
                </div>
            </div>
        </AuthenticatedLayout>
    );
}

function ViewerRow({ viewer, sharing, onRemove }) {
    const phase = !sharing ? { label: 'Waiting for you', tone: PHASES.waiting.tone } : PHASES[viewer.phase] ?? PHASES.waiting;
    const stats = viewer.stats;

    return (
        <li className="px-5 py-3.5 space-y-1.5">
            <div className="flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-medium text-gray-900">{viewer.name}</span>
                <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-semibold ${phase.tone}`}>{phase.label}</span>
                <button
                    type="button"
                    onClick={onRemove}
                    className="shrink-0 text-xs text-gray-400 hover:text-red-600"
                    aria-label={`Remove ${viewer.name}`}
                    title="Remove">
                    ✕
                </button>
            </div>

            {sharing && viewer.phase === 'watching' && stats && (
                <>
                    <p className="font-mono text-[11px] leading-relaxed text-gray-500">
                        {[
                            stats.width && `${stats.width}×${stats.height}`,
                            stats.fps != null && `${Math.round(stats.fps)} fps`,
                            formatKbps(stats.videoKbps),
                            stats.codec && `${stats.codec}${stats.hardware === true ? ' (GPU)' : ''}`,
                            stats.rttMs != null && `${stats.rttMs} ms`,
                            stats.route === 'relay' ? 'relayed' : stats.route === 'direct' ? 'direct' : null,
                            stats.lossPct ? `${stats.lossPct}% loss` : null,
                        ]
                            .filter(Boolean)
                            .join(' · ')}
                    </p>
                    {LIMITATIONS[stats.limitation] && <p className="text-xs text-amber-700">{LIMITATIONS[stats.limitation]}</p>}
                </>
            )}
        </li>
    );
}

function plural(count, one, many) {
    return `${count} ${count === 1 ? one : many}`;
}
