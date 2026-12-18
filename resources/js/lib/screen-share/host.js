import {
    AUDIO_BITRATE,
    DEFAULT_PRESET,
    PRESETS,
    applyCodecPreferences,
    captureOptions,
    codecOrder,
    contentHintFor,
    senderStats,
    tuneAnswer,
    tuneVideoSender,
    videoConstraints,
    waitForIceGathering,
} from './media';

// Host console engine. Owns the screen capture, one RTCPeerConnection per viewer, and
// the poll loop against ScreenShareSignalController. React (ScreenShare/Room.jsx) only
// renders snapshots of it and calls the public methods.
//
// Handshake, per viewer: the console polls `signal` and sees the viewer with no offer,
// creates a connection, gathers ICE, and posts the offer (the server bumps the viewer's
// offer_version). The viewer answers that version. A later poll that lists the viewer
// as `awaiting` returns the answer. Anything that breaks the handshake (the viewer
// reconnecting, a restart of the capture) clears the offer server-side, and the next
// poll sends a fresh one. Every path converges on "no offer → send one".

const ICE_GATHER_MS = 4000;
const TICK_MS = 1000;
// A failed connection the viewer never asks to repair (tab frozen, network gone) gets
// a fresh offer from this side after this long, until the server prunes the viewer.
const FAILED_REOFFER_MS = 15000;

const JSON_HEADERS = { 'Content-Type': 'application/json', Accept: 'application/json' };

export class HostSession {
    constructor({ urls, iceServers, onChange }) {
        this.urls = urls;
        this.iceServers = iceServers;
        this.onChange = onChange;

        this.settings = { preset: DEFAULT_PRESET, optimize: 'motion', codec: 'auto' };
        this.codecs = null;
        this.hardwareCodecs = [];
        this.stream = null;
        this.starting = false;
        this.error = null;
        this.offline = false;
        this.expired = false;

        this.peers = new Map();
        this.epoch = 0;
        this.resetPending = true; // the first poll clears handshakes left by an earlier console
        this.polling = false;
        this.lastPoll = 0;
        this.lastStats = 0;

        this.onPageHide = () => this.sendGoodbye();
        window.addEventListener('pagehide', this.onPageHide);
        this.stopTicker = createTicker(() => this.tick(), TICK_MS);
        this.tick();
    }

    // ------------------------------------------------------------ public API

    get sharing() {
        return this.stream !== null;
    }

    async start() {
        if (this.stream || this.starting) {
            return;
        }

        this.starting = true;
        this.error = null;
        this.emit();

        try {
            const stream = await navigator.mediaDevices.getDisplayMedia(captureOptions(this.settings.preset));
            await this.chooseCodecs();
            this.adoptStream(stream);
            this.beginEpoch();
        } catch (error) {
            this.error = captureError(error);
        } finally {
            this.starting = false;
            this.emit();
            this.tick();
        }
    }

    /** Pick a different tab/window/screen without dropping anyone: the tracks are swapped in place. */
    async changeSource() {
        if (!this.stream || this.starting) {
            return;
        }

        this.starting = true;
        this.emit();

        try {
            const stream = await navigator.mediaDevices.getDisplayMedia(captureOptions(this.settings.preset));
            const old = this.stream;
            this.adoptStream(stream);

            const [video] = stream.getVideoTracks();
            const [audio] = stream.getAudioTracks();
            await Promise.all(
                [...this.peers.values()].filter((peer) => peer.pc).flatMap((peer) => {
                    const [videoT, audioT] = peer.pc.getTransceivers();
                    return [videoT?.sender.replaceTrack(video ?? null), audioT?.sender.replaceTrack(audio ?? null)];
                }),
            );

            old.getTracks().forEach((track) => track.stop());
        } catch (error) {
            this.error = captureError(error);
        } finally {
            this.starting = false;
            this.emit();
        }
    }

    stop() {
        if (!this.stream) {
            return;
        }

        for (const peer of this.peers.values()) {
            this.closePeer(peer);
            peer.phase = 'waiting';
        }
        this.stream.getTracks().forEach((track) => track.stop());
        this.stream = null;
        this.beginEpoch();
        this.emit();
        this.tick();
    }

    async setSettings(patch) {
        const previous = this.settings;
        this.settings = { ...previous, ...patch };
        this.emit();

        if (!this.stream) {
            return;
        }

        const [video] = this.stream.getVideoTracks();

        if (patch.optimize && video) {
            video.contentHint = contentHintFor(this.settings.optimize);
        }

        if (patch.preset && patch.preset !== previous.preset && video) {
            await video.applyConstraints(videoConstraints(this.settings.preset)).catch((error) => {
                console.warn('[screen-share] capture constraints refused', error);
            });
            await Promise.all(
                [...this.peers.values()]
                    .filter((peer) => peer.pc)
                    .map((peer) => tuneVideoSender(peer.pc.getTransceivers()[0].sender, this.settings.preset)),
            );
        }

        // The codec is fixed per connection, so a change re-offers everyone (a second's blip).
        if (patch.codec && patch.codec !== previous.codec) {
            await this.chooseCodecs();
            for (const peer of this.peers.values()) {
                if (peer.pc && !peer.busy) {
                    this.offer(peer);
                }
            }
        }

        this.emit();
    }

    async removeViewer(id) {
        const peer = this.peers.get(id);
        if (peer) {
            this.closePeer(peer);
            this.peers.delete(id);
            this.emit();
        }

        await fetch(this.urls.remove(id), { method: 'DELETE', headers: JSON_HEADERS }).catch(() => {});
    }

    destroy() {
        this.stopTicker();
        window.removeEventListener('pagehide', this.onPageHide);
        this.sendGoodbye();

        for (const peer of this.peers.values()) {
            this.closePeer(peer);
        }
        this.peers.clear();
        this.stream?.getTracks().forEach((track) => track.stop());
        this.stream = null;
        this.onChange = () => {};
    }

    snapshot() {
        const [video] = this.stream?.getVideoTracks() ?? [];
        const [audio] = this.stream?.getAudioTracks() ?? [];
        const settings = video?.getSettings() ?? {};

        return {
            sharing: this.sharing,
            starting: this.starting,
            error: this.error,
            offline: this.offline,
            expired: this.expired,
            settings: this.settings,
            codecs: this.codecs,
            hardwareCodecs: this.hardwareCodecs,
            stream: this.stream,
            capture: video
                ? {
                      surface: settings.displaySurface ?? null,
                      width: settings.width ?? null,
                      height: settings.height ?? null,
                      fps: settings.frameRate ? Math.round(settings.frameRate) : null,
                      hasAudio: Boolean(audio && audio.readyState === 'live'),
                  }
                : null,
            viewers: [...this.peers.values()].map((peer) => ({
                id: peer.id,
                name: peer.name,
                joinedAt: peer.joinedAt,
                phase: peer.phase,
                stats: peer.stats,
            })),
        };
    }

    adoptStream(stream) {
        const [video] = stream.getVideoTracks();
        const [audio] = stream.getAudioTracks();

        if (video) {
            video.contentHint = contentHintFor(this.settings.optimize);
            // Chrome's own "Stop sharing" bar ends the track; treat it like our Stop button.
            video.addEventListener('ended', () => this.stream === stream && this.stop());
        }
        if (audio) {
            audio.contentHint = 'music'; // keep Opus in full-band music mode, not speech
        }

        this.stream = stream;
    }

    async chooseCodecs() {
        const { order, hardware } = await codecOrder(this.settings.codec, this.settings.preset);
        this.codecs = order;
        this.hardwareCodecs = hardware;
    }

    // -------------------------------------------------------------- the loop

    tick() {
        const now = Date.now();

        if (!this.polling && !this.expired && now - this.lastPoll >= this.pollInterval()) {
            this.poll();
        }

        if (this.stream && now - this.lastStats >= 2000) {
            this.lastStats = now;
            this.collectStats();
        }
    }

    pollInterval() {
        if (!this.stream) {
            return 4000;
        }

        const handshaking = [...this.peers.values()].some(
            (peer) => peer.busy || !peer.pc || peer.pc.connectionState !== 'connected',
        );

        return handshaking ? 1000 : 2000;
    }

    beginEpoch() {
        this.epoch += 1;
        this.resetPending = true;
        this.lastPoll = 0;
    }

    async poll() {
        this.polling = true;
        this.lastPoll = Date.now();

        const epoch = this.epoch;
        const reset = this.resetPending;
        const sharing = this.sharing;
        const sentAt = Date.now();
        const awaiting = [...this.peers.values()]
            .filter((peer) => peer.pc && peer.version && peer.pc.signalingState === 'have-local-offer')
            .map((peer) => peer.id);

        try {
            const response = await fetch(this.urls.signal, {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({ sharing, reset, awaiting }),
            });

            if (response.status === 401 || response.status === 419) {
                this.expired = true;
                return;
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const { viewers } = await response.json();
            this.offline = false;

            if (reset && epoch === this.epoch) {
                this.resetPending = false;
            }

            // Only a response to a poll sent in the current capture, after the reset
            // landed, may start handshakes; an older one describes offers we discarded.
            this.sync(viewers, sharing && epoch === this.epoch && !this.resetPending && this.sharing, sentAt);
        } catch {
            this.offline = true;
        } finally {
            this.polling = false;
            this.emit();
        }
    }

    sync(viewers, negotiate, sentAt) {
        const listed = new Set();

        for (const viewer of viewers) {
            listed.add(viewer.id);

            let peer = this.peers.get(viewer.id);
            if (!peer) {
                peer = {
                    id: viewer.id,
                    name: viewer.name,
                    joinedAt: viewer.joined_at,
                    pc: null,
                    version: 0,
                    busy: false,
                    phase: 'waiting',
                    stats: null,
                    failedAt: null,
                    offeredAt: 0,
                };
                this.peers.set(viewer.id, peer);
            }
            peer.name = viewer.name;

            // A poll sent before this viewer's latest offer was stored describes the old
            // state ("no offer"); acting on it would re-offer for nothing.
            if (!negotiate || peer.busy || peer.offeredAt > sentAt) {
                continue;
            }

            const failedTooLong = peer.failedAt && Date.now() - peer.failedAt > FAILED_REOFFER_MS;

            if (!viewer.has_offer || !peer.pc || peer.version !== viewer.offer_version || failedTooLong) {
                this.offer(peer);
            } else if (viewer.answer && peer.pc.signalingState === 'have-local-offer') {
                this.acceptAnswer(peer, viewer.answer);
            }
        }

        // Left, pruned, or removed: not listed any more.
        for (const [id, peer] of this.peers) {
            if (!listed.has(id)) {
                this.closePeer(peer);
                this.peers.delete(id);
            }
        }
    }

    // ------------------------------------------------------------- handshake

    async offer(peer) {
        peer.busy = true;
        this.closePeer(peer);

        const pc = new RTCPeerConnection({ iceServers: this.iceServers, bundlePolicy: 'max-bundle' });
        const preset = PRESETS[this.settings.preset];
        peer.pc = pc;
        peer.phase = 'connecting';
        this.emit();

        try {
            const [video] = this.stream.getVideoTracks();
            const [audio] = this.stream.getAudioTracks();

            // Video first, audio second: changeSource() relies on this order. The audio
            // transceiver exists even without an audio track, so a later source with
            // audio can be swapped in without renegotiating.
            const videoT = pc.addTransceiver(video, {
                direction: 'sendonly',
                streams: [this.stream],
                sendEncodings: [{ maxBitrate: preset.maxBitrate, maxFramerate: preset.fps, priority: 'high', networkPriority: 'high' }],
            });
            applyCodecPreferences(videoT, this.codecs);
            pc.addTransceiver(audio ?? 'audio', {
                direction: 'sendonly',
                streams: [this.stream],
                sendEncodings: [{ maxBitrate: AUDIO_BITRATE, priority: 'high', networkPriority: 'high' }],
            });

            pc.addEventListener('connectionstatechange', () => this.onConnectionState(peer, pc));

            await pc.setLocalDescription(await pc.createOffer());
            await waitForIceGathering(pc, ICE_GATHER_MS);

            if (peer.pc !== pc) {
                return; // superseded while gathering
            }

            const response = await fetch(this.urls.offer(peer.id), {
                method: 'POST',
                headers: JSON_HEADERS,
                body: JSON.stringify({ sdp: pc.localDescription.sdp }),
            });

            if (!response.ok) {
                // 404: the viewer was removed, and the next poll drops them. 409: the capture
                // stopped meanwhile. Anything else: the next poll sees no offer and retries.
                throw new Error(`offer refused: HTTP ${response.status}`);
            }

            const { version } = await response.json();
            if (peer.pc === pc) {
                peer.version = version;
                peer.offeredAt = Date.now();
            }
        } catch (error) {
            console.warn('[screen-share] offer failed', error);
            if (peer.pc === pc) {
                this.closePeer(peer);
                peer.phase = 'waiting';
            }
        } finally {
            peer.busy = false;
            this.emit();
        }
    }

    async acceptAnswer(peer, sdp) {
        const pc = peer.pc;
        peer.busy = true;

        try {
            await pc.setRemoteDescription({ type: 'answer', sdp: tuneAnswer(sdp, this.settings.preset) });
        } catch (error) {
            // A bad answer: drop the connection; the next poll sees no connection and re-offers.
            console.warn('[screen-share] answer rejected', error);
            if (peer.pc === pc) {
                this.closePeer(peer);
                peer.phase = 'waiting';
            }
        } finally {
            peer.busy = false;
            this.emit();
        }
    }

    onConnectionState(peer, pc) {
        if (peer.pc !== pc) {
            return;
        }

        const state = pc.connectionState;
        peer.phase = { connected: 'watching', disconnected: 'reconnecting', failed: 'reconnecting' }[state] ?? 'connecting';
        peer.failedAt = state === 'failed' ? (peer.failedAt ?? Date.now()) : null;

        if (state === 'connected') {
            // Belt and braces: re-assert the preset once the encoder is live.
            tuneVideoSender(pc.getTransceivers()[0].sender, this.settings.preset);
        }

        this.emit();
    }

    closePeer(peer) {
        if (peer.pc) {
            peer.pc.close();
        }
        peer.pc = null;
        peer.version = 0;
        peer.stats = null;
        peer.failedAt = null;
    }

    async collectStats() {
        await Promise.all(
            [...this.peers.values()]
                .filter((peer) => peer.pc?.connectionState === 'connected')
                .map(async (peer) => {
                    const pc = peer.pc;
                    try {
                        const stats = await senderStats(pc, peer.stats);
                        if (peer.pc === pc) {
                            peer.stats = stats;
                        }
                    } catch {
                        // Connection closed mid-read.
                    }
                }),
        );
        this.emit();
    }

    /** Tab closing or console unmounting: tell viewers now rather than after the heartbeat times out. */
    sendGoodbye() {
        if (this.expired) {
            return;
        }
        fetch(this.urls.signal, {
            method: 'POST',
            headers: JSON_HEADERS,
            body: JSON.stringify({ sharing: false, reset: true }),
            keepalive: true,
        }).catch(() => {});
    }

    emit() {
        this.onChange(this.snapshot());
    }
}

function captureError(error) {
    if (error?.name === 'NotAllowedError' || error?.name === 'AbortError') {
        return null; // the picker was cancelled
    }
    if (!navigator.mediaDevices?.getDisplayMedia) {
        return 'This browser cannot share its screen. Use Chrome or Edge on a computer.';
    }
    return `Couldn't start sharing: ${error?.message || error}`;
}

/**
 * A 1 s heartbeat that keeps running when this tab is in the background. Chrome throttles
 * background-tab timers to one wake-up a minute after five minutes; timers in a
 * dedicated worker are exempt, so a friend who joins late still connects within seconds.
 */
function createTicker(callback, ms) {
    try {
        const source = `const t = setInterval(() => postMessage(0), ${ms}); onmessage = () => { clearInterval(t); close(); };`;
        const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
        const worker = new Worker(url);
        worker.onmessage = callback;

        return () => {
            worker.terminate();
            URL.revokeObjectURL(url);
        };
    } catch {
        const timer = setInterval(callback, ms);
        return () => clearInterval(timer);
    }
}
