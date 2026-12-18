<!DOCTYPE html>
<html lang="{{ str_replace('_', '-', app()->getLocale()) }}" class="h-full bg-[#050505]">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
    <meta name="robots" content="noindex, nofollow">
    <meta name="referrer" content="no-referrer">
    <meta name="theme-color" content="#2A0F14">
    <title>{{ $room->name }} · Watch party</title>
    <link rel="icon" href="/favicon.svg" type="image/svg+xml">
    <link rel="preload" as="font" type="font/woff2" crossorigin href="/fonts/figtree/figtree-latin-400-normal.woff2">
    <link rel="preload" as="font" type="font/woff2" crossorigin href="/fonts/figtree/figtree-latin-800-normal.woff2">
    @vite(['resources/css/app.css', 'resources/js/screen-share-viewer.js'])
    <style>
        /* House lights: the lobby is lit warm; when the picture arrives the lights dim to
           black around it, and they come back up when the host stops sharing. */
        .party { --oxblood: #2A0F14; --tungsten: #F2B56B; --screen: #050505; }
        .party-house {
            background:
                radial-gradient(120% 70% at 50% -10%, rgba(242, 181, 107, .28), rgba(242, 181, 107, 0) 60%),
                radial-gradient(80% 50% at 50% 115%, rgba(255, 77, 61, .10), rgba(255, 77, 61, 0) 70%),
                var(--oxblood);
            transition: opacity 2.4s cubic-bezier(.4, 0, .2, 1);
        }
        .party-screen, .party-lobby { transition: opacity 1.6s cubic-bezier(.4, 0, .2, 1); }
        .party[data-lights="down"] .party-house { opacity: 0; }
        .party[data-lights="down"] .party-lobby { opacity: 0; pointer-events: none; }
        .party[data-lights="up"] .party-screen { opacity: 0; }
        .party[data-lights="down"] .party-screen { transition-delay: .4s; }

        .party-chrome { transition: opacity .35s ease; }
        .party[data-idle="true"] .party-chrome { opacity: 0; }
        /* Hidden controls must not catch the tap that is meant to bring them back. */
        .party[data-idle="true"] .party-chrome,
        .party[data-idle="true"] .party-chrome * { pointer-events: none !important; }
        .party[data-idle="true"] { cursor: none; }

        .party-title { font-weight: 800; letter-spacing: -0.035em; line-height: .95; text-wrap: balance; }
        .party-tally { box-shadow: 0 0 0 0 rgba(255, 77, 61, .6); animation: party-tally 2s ease-out infinite; }
        @keyframes party-tally { 70% { box-shadow: 0 0 0 7px rgba(255, 77, 61, 0); } 100% { box-shadow: 0 0 0 0 rgba(255, 77, 61, 0); } }

        .party-range { accent-color: var(--tungsten); }
        .party-btn {
            display: inline-flex; align-items: center; justify-content: center;
            height: 2.5rem; min-width: 2.5rem; padding: 0 .5rem; border-radius: 9999px; color: #F6EDE1;
        }
        .party-btn:hover, .party-btn[aria-pressed="true"] { background: rgba(255, 255, 255, .14); }
        .party-btn:focus-visible { outline: 2px solid var(--tungsten); outline-offset: 2px; }

        @media (prefers-reduced-motion: reduce) {
            .party-house, .party-screen, .party-lobby, .party-chrome { transition: none; }
            .party[data-lights="down"] .party-screen { transition-delay: 0s; }
            .party-tally { animation: none; }
        }
    </style>
</head>
<body class="h-full overflow-hidden font-sans antialiased text-[#F6EDE1]">
<div
    id="party"
    class="party relative h-full w-full overflow-hidden bg-[#050505]"
    data-lights="up"
    data-idle="false"
    data-api="{{ $apiBase }}"
    data-host="{{ $hostName }}"
    data-room="{{ $room->name }}"
>
    <div class="party-house absolute inset-0" aria-hidden="true"></div>

    <video
        id="party-video"
        class="party-screen absolute inset-0 h-full w-full bg-[#050505] object-contain"
        playsinline
        autoplay
    ></video>

    {{-- Lobby: join, waiting, and every terminal state. Hidden once the lights go down. --}}
    <main class="party-lobby relative z-10 flex h-full items-center justify-center overflow-y-auto px-6 py-10">
        <div class="w-full max-w-xl">
            <p class="text-sm font-medium text-[#BFA999]">{{ $hostName }}’s watch party</p>
            <h1 class="party-title mt-2 break-words text-5xl sm:text-7xl">{{ $room->name }}</h1>

            <form id="party-join" data-panel="join" class="mt-10" novalidate>
                <label for="party-name" class="block text-sm font-medium text-[#F6EDE1]">Your name</label>
                <div class="mt-2 flex flex-col gap-3 sm:flex-row">
                    <input
                        id="party-name"
                        name="name"
                        type="text"
                        maxlength="40"
                        autocomplete="nickname"
                        required
                        class="min-w-0 flex-1 rounded-xl border border-white/15 bg-black/30 px-4 py-3 text-base text-[#F6EDE1] placeholder-[#8E7A6E] focus:border-[#F2B56B] focus:outline-none focus:ring-2 focus:ring-[#F2B56B]/50"
                        placeholder="e.g. Sam"
                    >
                    <button
                        type="submit"
                        class="rounded-xl bg-[#F2B56B] px-7 py-3 text-base font-bold text-[#2A0F14] transition-colors hover:bg-[#F7C88C] focus:outline-none focus-visible:ring-2 focus-visible:ring-[#F2B56B] focus-visible:ring-offset-2 focus-visible:ring-offset-[#2A0F14] disabled:opacity-60"
                    >Join</button>
                </div>
                <p id="party-join-error" class="mt-3 hidden text-sm text-[#FF8A7D]" role="alert"></p>
                <p class="mt-3 text-sm text-[#BFA999]">So {{ $hostName }} knows who’s watching.</p>
            </form>

            <div data-panel="waiting" class="mt-10 hidden" role="status">
                <p class="flex items-center gap-3 text-lg font-semibold">
                    <span class="inline-block h-2.5 w-2.5 rounded-full bg-[#F2B56B]"></span>
                    <span data-text="waiting-title">Waiting for {{ $hostName }} to start sharing</span>
                </p>
                <p class="mt-2 max-w-md text-[#BFA999]">The picture appears here the moment it starts. Keep this tab open; there’s no need to reload.</p>
                <p class="mt-6 font-mono text-xs uppercase tracking-widest text-[#8E7A6E]" data-text="here"></p>
            </div>

            <div data-panel="connecting" class="mt-10 hidden" role="status">
                <p class="flex items-center gap-3 text-lg font-semibold">
                    <span class="party-tally inline-block h-2.5 w-2.5 rounded-full bg-[#FF4D3D]"></span>
                    Connecting to {{ $hostName }}’s screen…
                </p>
                <p class="mt-2 text-[#BFA999]">Usually a few seconds.</p>
            </div>

            <div data-panel="full" class="mt-10 hidden" role="alert">
                <p class="text-lg font-semibold">This watch party is full</p>
                <p class="mt-2 text-[#BFA999]">It has room for {{ $maxViewers }} people. Ask {{ $hostName }} to make space, then reload this page.</p>
            </div>

            <div data-panel="removed" class="mt-10 hidden" role="alert">
                <p class="text-lg font-semibold">{{ $hostName }} removed you from this watch party</p>
                <p class="mt-2 text-[#BFA999]">Reload the page to ask back in.</p>
            </div>

            <div data-panel="gone" class="mt-10 hidden" role="alert">
                <p class="text-lg font-semibold">This link no longer works</p>
                <p class="mt-2 text-[#BFA999]">{{ $hostName }} replaced it with a new one. Ask for the new link.</p>
            </div>

            <div data-panel="error" class="mt-10 hidden" role="alert">
                <p class="text-lg font-semibold">Can’t play the stream</p>
                <p class="mt-2 text-[#BFA999]" data-text="error">Open this link in an up-to-date Chrome, Edge, Firefox or Safari.</p>
            </div>
        </div>
    </main>

    {{-- Player chrome: only while the picture is up; fades out after 3 s without input. --}}
    <div id="party-chrome" class="party-chrome pointer-events-none absolute inset-0 z-20 hidden select-none flex-col justify-between">
        <div class="pointer-events-auto flex items-center gap-3 bg-gradient-to-b from-black/70 to-transparent px-4 pb-10 pt-4 sm:px-6">
            <span class="party-tally inline-block h-2 w-2 shrink-0 rounded-full bg-[#FF4D3D]" aria-hidden="true"></span>
            <p class="min-w-0 truncate text-sm font-bold">{{ $room->name }}</p>
            <p class="ml-auto shrink-0 font-mono text-xs text-white/70" data-text="watching"></p>
        </div>

        <div class="pointer-events-auto flex items-center gap-2 bg-gradient-to-t from-black/70 to-transparent px-3 pb-[max(1rem,env(safe-area-inset-bottom))] pt-10 sm:px-5">
            <button type="button" id="party-mute" class="party-btn" aria-label="Mute" title="Mute (M)">
                <svg data-icon="sound" class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a10 10 0 0 1 0 14"/></svg>
                <svg data-icon="muted" class="hidden h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="m22 9-6 6"/><path d="m16 9 6 6"/></svg>
            </button>
            <input id="party-volume" type="range" min="0" max="1" step="0.01" value="1" class="party-range w-24 sm:w-32" aria-label="Volume">

            <div class="ml-auto flex items-center gap-1">
                <button type="button" id="party-stats-toggle" class="party-btn font-mono text-xs font-bold" aria-pressed="false" aria-label="Stream stats" title="Stream stats (I)">i</button>
                <button type="button" id="party-pip" class="party-btn hidden" aria-label="Picture in picture" title="Picture in picture">
                    <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="4" width="20" height="16" rx="2"/><rect x="12" y="11" width="7" height="6" rx="1"/></svg>
                </button>
                <button type="button" id="party-fullscreen" class="party-btn" aria-label="Full screen" title="Full screen (F)">
                    <svg class="h-5 w-5" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>
                </button>
            </div>
        </div>
    </div>

    <p id="party-reconnecting" class="absolute left-1/2 top-16 z-30 hidden -translate-x-1/2 rounded-full bg-black/75 px-4 py-2 text-sm font-semibold" role="status">Reconnecting…</p>

    <button type="button" id="party-sound" class="absolute bottom-24 left-1/2 z-30 hidden -translate-x-1/2 rounded-full bg-[#F2B56B] px-5 py-2.5 text-sm font-bold text-[#2A0F14] shadow-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-white">Turn sound on</button>

    <aside id="party-stats" class="absolute right-3 top-14 z-30 hidden w-64 rounded-xl bg-black/80 p-4 font-mono text-xs text-white/85 backdrop-blur sm:right-5" aria-label="Stream stats">
        <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5" id="party-stats-list"></dl>
    </aside>
</div>
</body>
</html>
