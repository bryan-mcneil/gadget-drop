// Watch-party page (/party/{token}, resources/views/screen-share/party.blade.php).
// Plain DOM on purpose: the page is a player, not part of the Alpine/Livewire site,
// and it should load fast on a phone. The engine lives in lib/screen-share/viewer.js.
import { formatKbps } from './lib/screen-share/media';
import { ViewerSession } from './lib/screen-share/viewer';

const NAME_KEY = 'gadgetdrop.party.name';
const VOLUME_KEY = 'gadgetdrop.party.volume';
const IDLE_MS = 3000;

const root = document.getElementById('party');

if (root) {
    boot(root);
}

function boot(root) {
    const $ = (selector) => root.querySelector(selector);
    const host = root.dataset.host;
    const video = $('#party-video');
    const chrome = $('#party-chrome');
    const form = $('#party-join');
    const nameInput = $('#party-name');
    const joinError = $('#party-join-error');
    const muteButton = $('#party-mute');
    const volume = $('#party-volume');
    const soundPrompt = $('#party-sound');
    const reconnecting = $('#party-reconnecting');
    const statsPanel = $('#party-stats');
    const statsList = $('#party-stats-list');
    const statsToggle = $('#party-stats-toggle');
    const pipButton = $('#party-pip');
    const fullscreenButton = $('#party-fullscreen');

    let current = { state: 'idle' };
    let statsTimer = null;
    let statsPrev = null;
    let idleTimer = null;

    // A page restored from the back/forward cache has a dead session: start over.
    window.addEventListener('pageshow', (event) => event.persisted && window.location.reload());

    if (typeof window.RTCPeerConnection !== 'function') {
        showPanel('error');
        return;
    }

    const session = new ViewerSession({
        api: root.dataset.api,
        onState: render,
        onStream: (stream) => {
            if (video.srcObject !== stream) {
                video.srcObject = stream;
            }
            play();
        },
    });

    // ------------------------------------------------------------------ join

    nameInput.value = localStorage.getItem(NAME_KEY) ?? '';
    if (!nameInput.value) {
        nameInput.focus();
    }

    form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const name = nameInput.value.trim();

        if (!name) {
            showJoinError('Enter a name.');
            nameInput.focus();
            return;
        }

        localStorage.setItem(NAME_KEY, name);
        showJoinError(null);
        form.querySelector('button').disabled = true;

        // Still inside the click: start the (empty) player now, so browsers that only
        // allow sound after a tap (iOS Safari) let the real stream play with sound later.
        try {
            video.srcObject = new MediaStream();
            video.muted = false;
            video.play().catch(() => {});
        } catch {
            // No MediaStream constructor: the stream will start muted instead.
        }

        const joined = await session.join(name);
        form.querySelector('button').disabled = false;
        if (joined === false && session.state === 'idle') {
            showJoinError(session.message);
        }
    });

    // ---------------------------------------------------------------- render

    function render(next) {
        current = next;
        const { state } = next;
        const showingPicture = state === 'playing' || (state === 'reconnecting' && video.srcObject?.getVideoTracks().length);

        root.dataset.lights = showingPicture ? 'down' : 'up';
        toggle(chrome, showingPicture, 'flex');
        toggle(reconnecting, state === 'reconnecting' && showingPicture);

        if (!showingPicture) {
            showPanel(lobbyPanel(state));
            setIdle(false);
        }

        if (state === 'error' && next.message) {
            $('[data-text="error"]').textContent = next.message;
        }
        if (state === 'idle' && next.message) {
            showJoinError(next.message);
        }

        $('[data-text="waiting-title"]').textContent = next.hostOnline
            ? `${host} is here and about to start sharing`
            : `Waiting for ${host} to start sharing`;
        const others = Math.max(0, (next.viewers ?? 1) - 1);
        $('[data-text="here"]').textContent = others > 0 ? `${others} other${others === 1 ? '' : 's'} here` : '';
        $('[data-text="watching"]').textContent = next.viewers ? `${next.viewers} watching` : '';

        if (state === 'playing') {
            document.title = `● ${root.dataset.room} · Watch party`;
            nudgeChrome();
        } else {
            document.title = `${root.dataset.room} · Watch party`;
        }

        if (!showingPicture) {
            stopStats();
        }
    }

    function lobbyPanel(state) {
        switch (state) {
            case 'idle':
            case 'joining':
                return 'join';
            case 'connecting':
            case 'reconnecting':
                return 'connecting';
            default:
                return state; // waiting | full | removed | gone | error
        }
    }

    function showPanel(name) {
        root.querySelectorAll('[data-panel]').forEach((panel) => {
            toggle(panel, panel.dataset.panel === name);
        });
    }

    function showJoinError(message) {
        joinError.textContent = message ?? '';
        toggle(joinError, Boolean(message));
    }

    // ---------------------------------------------------------------- player

    function play() {
        video.play().catch((error) => {
            if (error?.name !== 'NotAllowedError') {
                return;
            }
            // The browser wants a tap before sound: start silent and offer sound.
            video.muted = true;
            video.play().catch(() => {});
            toggle(soundPrompt, true);
            syncMute();
        });
    }

    soundPrompt.addEventListener('click', () => {
        video.muted = false;
        video.play().catch(() => {});
        toggle(soundPrompt, false);
        syncMute();
    });

    const savedVolume = Number(localStorage.getItem(VOLUME_KEY));
    if (localStorage.getItem(VOLUME_KEY) !== null && savedVolume >= 0 && savedVolume <= 1) {
        video.volume = savedVolume;
        volume.value = String(savedVolume);
    }

    volume.addEventListener('input', () => {
        video.volume = Number(volume.value);
        video.muted = video.volume === 0;
        localStorage.setItem(VOLUME_KEY, volume.value);
        syncMute();
    });

    muteButton.addEventListener('click', toggleMute);

    function toggleMute() {
        video.muted = !video.muted;
        if (!video.muted && video.volume === 0) {
            video.volume = 1;
            volume.value = '1';
        }
        toggle(soundPrompt, false);
        syncMute();
    }

    function syncMute() {
        const muted = video.muted || video.volume === 0;
        muteButton.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
        muteButton.title = muted ? 'Unmute (M)' : 'Mute (M)';
        toggle(muteButton.querySelector('[data-icon="sound"]'), !muted);
        toggle(muteButton.querySelector('[data-icon="muted"]'), muted);
    }

    fullscreenButton.addEventListener('click', toggleFullscreen);

    function toggleFullscreen() {
        if (document.fullscreenElement) {
            document.exitFullscreen().catch(() => {});
        } else if (root.requestFullscreen) {
            root.requestFullscreen().catch(() => {});
        } else if (video.webkitEnterFullscreen) {
            video.webkitEnterFullscreen(); // iPhone: only the video element can go full screen
        }
    }

    if (document.pictureInPictureEnabled) {
        toggle(pipButton, true);
        pipButton.addEventListener('click', () => {
            const request = document.pictureInPictureElement
                ? document.exitPictureInPicture()
                : video.requestPictureInPicture();
            request.catch(() => {});
        });
    }

    // ------------------------------------------------------- controls autohide

    function nudgeChrome() {
        setIdle(false);
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
            const overChrome = chrome.matches(':hover') || chrome.contains(document.activeElement);
            if (current.state === 'playing' && !overChrome && statsPanel.classList.contains('hidden')) {
                setIdle(true);
            } else {
                nudgeChrome();
            }
        }, IDLE_MS);
    }

    function setIdle(idle) {
        root.dataset.idle = idle ? 'true' : 'false';
    }

    ['pointermove', 'pointerdown', 'keydown'].forEach((type) => {
        root.addEventListener(type, () => current.state === 'playing' && nudgeChrome(), { passive: true });
    });

    document.addEventListener('keydown', (event) => {
        if (event.target instanceof HTMLInputElement && event.target.type === 'text') {
            return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey || current.state !== 'playing') {
            return;
        }
        const key = event.key.toLowerCase();
        if (key === 'f') {
            toggleFullscreen();
        } else if (key === 'm') {
            toggleMute();
        } else if (key === 'i') {
            toggleStats();
        }
    });

    // ------------------------------------------------------------------ stats

    statsToggle.addEventListener('click', toggleStats);

    function toggleStats() {
        const open = statsPanel.classList.contains('hidden');
        toggle(statsPanel, open);
        statsToggle.setAttribute('aria-pressed', open ? 'true' : 'false');
        if (open) {
            refreshStats();
        } else {
            stopStats();
        }
    }

    function stopStats() {
        clearTimeout(statsTimer);
        statsPrev = null;
        if (!statsPanel.classList.contains('hidden')) {
            toggle(statsPanel, false);
            statsToggle.setAttribute('aria-pressed', 'false');
        }
    }

    async function refreshStats() {
        const stats = await session.stats(statsPrev);
        statsPrev = stats;

        const rows = stats
            ? [
                  ['Video', [stats.width && `${stats.width}×${stats.height}`, stats.fps != null && `${Math.round(stats.fps)} fps`].filter(Boolean).join(' · ')],
                  ['Codec', [stats.codec, stats.audioCodec].filter(Boolean).join(' + ')],
                  ['Bitrate', [formatKbps(stats.videoKbps), stats.audioKbps != null && `${stats.audioKbps} kbps audio`].filter(Boolean).join(' · ')],
                  ['Loss', stats.lossPct != null ? `${stats.lossPct}%` : null],
                  ['Dropped', stats.framesDropped != null ? `${stats.framesDropped} frames` : null],
                  ['Buffer', stats.jitterBufferMs != null ? `${stats.jitterBufferMs} ms` : null],
                  ['Ping', stats.rttMs != null ? `${stats.rttMs} ms` : null],
                  ['Route', stats.route === 'relay' ? 'Relayed' : stats.route === 'direct' ? 'Direct' : null],
              ]
            : [['Status', 'Connecting…']];

        statsList.replaceChildren(
            ...rows
                .filter(([, value]) => value)
                .flatMap(([label, value]) => {
                    const dt = document.createElement('dt');
                    dt.className = 'text-white/50';
                    dt.textContent = label;
                    const dd = document.createElement('dd');
                    dd.textContent = value;
                    return [dt, dd];
                }),
        );

        if (!statsPanel.classList.contains('hidden')) {
            statsTimer = setTimeout(refreshStats, 1000);
        }
    }

    // ------------------------------------------------------------------ utils

    function toggle(element, show, display = null) {
        if (!element) {
            return;
        }
        element.classList.toggle('hidden', !show);
        if (display) {
            element.classList.toggle(display, show);
        }
    }

    syncMute();
    render(current);
}
