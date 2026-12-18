import { JITTER_BUFFER_MS, receiverStats, stereoAnswer, waitForIceGathering } from './media';

// Watch-party viewer engine (the /party/{token} page). Joins the room, polls its mailbox
// on Api\PartyController, answers each offer the host console posts, and hands the
// incoming stream to the page. See lib/screen-share/host.js for the other half.
//
// States: joining → waiting (host not sharing) → connecting → playing, plus
// reconnecting, and the terminal full / removed / gone / error.

const ICE_GATHER_MS = 4000;
// Connected viewers only need a heartbeat; anyone mid-handshake polls fast.
const POLL_MS = { waiting: 3000, connecting: 1000, reconnecting: 1000, playing: 8000 };
// An answered offer that hasn't connected by now is retried from scratch.
const CONNECT_TIMEOUT_MS = 20000;
// "disconnected" often heals itself (a Wi-Fi blip); give it this long before rebuilding.
const DISCONNECT_GRACE_MS = 8000;

const TERMINAL = new Set(['full', 'removed', 'gone', 'error']);

export class ViewerSession {
    constructor({ api, onState, onStream }) {
        this.api = api;
        this.onState = onState;
        this.onStream = onStream;

        this.state = 'idle';
        this.message = null;
        this.viewers = 0;
        this.hostOnline = false;

        this.id = null;
        this.key = null;
        this.name = null;
        this.iceServers = [];
        this.pc = null;
        this.version = 0;
        this.answeredAt = 0;
        this.everPlayed = false;
        this.timer = null;
        this.disconnectTimer = null;
        this.stopped = false;

        this.onPageHide = () => this.leave();
        window.addEventListener('pagehide', this.onPageHide);
    }

    /** `rejoin`: our seat vanished mid-session; take a new one without showing the name form. */
    async join(name, { rejoin = false } = {}) {
        this.name = name;
        if (!rejoin) {
            this.setState('joining');
        }

        let response;
        try {
            response = await fetch(`${this.api}/join`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                body: JSON.stringify({ name }),
            });
        } catch {
            return this.fail('error', 'Could not reach the server. Check your connection and reload.');
        }

        if (response.status === 409) {
            return this.fail('full');
        }
        if (response.status === 404) {
            return this.fail('gone');
        }
        if (response.status === 429) {
            return this.fail('error', 'Too many attempts. Wait a minute, then reload.');
        }
        if (response.status === 422) {
            const body = await response.json().catch(() => ({}));
            this.setState('idle', body?.errors?.name?.[0] ?? 'Enter a name.');
            return false;
        }
        if (!response.ok) {
            return this.fail('error', `The server refused to let you in (HTTP ${response.status}). Reload to try again.`);
        }

        const data = await response.json();
        this.id = data.viewer;
        this.key = data.key;
        this.iceServers = data.ice_servers ?? [];
        this.version = 0;

        this.setState(this.everPlayed ? 'reconnecting' : 'waiting');
        this.schedule(0);
        return true;
    }

    /** Stats for the "stats for nerds" overlay; null while nothing is connected. */
    async stats(previous) {
        if (!this.pc || this.pc.connectionState !== 'connected') {
            return null;
        }
        try {
            return await receiverStats(this.pc, previous);
        } catch {
            return null;
        }
    }

    leave() {
        if (this.stopped) {
            return;
        }
        this.stop();

        if (this.id) {
            fetch(this.url('leave'), { method: 'POST', headers: this.headers(), keepalive: true }).catch(() => {});
        }
    }

    // -------------------------------------------------------------- the loop

    schedule(ms) {
        clearTimeout(this.timer);
        if (!this.stopped) {
            this.timer = setTimeout(() => this.poll(), ms);
        }
    }

    async poll() {
        let data;

        try {
            const response = await fetch(this.url('poll'), {
                method: 'POST',
                headers: this.headers(),
                body: JSON.stringify({ version: this.version }),
            });

            if (response.status === 404) {
                // Our seat is gone: pruned after the tab slept, or the link was replaced.
                // Rejoin once; join() schedules the next poll or ends in a terminal state.
                this.closePc();
                await this.join(this.name, { rejoin: true });
                return;
            }
            if (response.status === 429) {
                return this.schedule(10000);
            }
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            data = await response.json();
        } catch {
            return this.schedule(3000); // network blip: keep trying quietly
        }

        if (data.status === 'removed') {
            return this.fail('removed');
        }

        this.viewers = data.viewers ?? this.viewers;
        this.hostOnline = Boolean(data.host_online);

        if (data.status !== 'live') {
            this.closePc();
            this.setState('waiting');
        } else if (data.offer) {
            await this.answer(data.offer, data.offer_version);
        } else if (!data.has_offer) {
            // The host is (re)building our connection; an offer is on its way.
            this.closePc();
            this.setState(this.everPlayed ? 'reconnecting' : 'connecting');
        } else if (!this.pc || (this.pc.connectionState !== 'connected' && Date.now() - this.answeredAt > CONNECT_TIMEOUT_MS)) {
            await this.requestReconnect();
        } else {
            this.emit();
        }

        this.schedule(POLL_MS[this.state] ?? 3000);
    }

    // ------------------------------------------------------------- handshake

    async answer(offer, version) {
        this.closePc();
        this.version = version;
        this.answeredAt = Date.now();
        this.setState(this.everPlayed ? 'reconnecting' : 'connecting');

        const pc = new RTCPeerConnection({ iceServers: this.iceServers, bundlePolicy: 'max-bundle' });
        this.pc = pc;

        pc.addEventListener('track', (event) => {
            if ('jitterBufferTarget' in event.receiver) {
                try {
                    event.receiver.jitterBufferTarget = JITTER_BUFFER_MS;
                } catch {
                    // Out of range for this browser; keep its default.
                }
            }
            if (this.pc === pc) {
                this.onStream(event.streams[0] ?? new MediaStream([event.track]));
            }
        });
        pc.addEventListener('connectionstatechange', () => this.onConnectionState(pc));

        try {
            await pc.setRemoteDescription({ type: 'offer', sdp: offer });
            const answer = await pc.createAnswer();
            try {
                await pc.setLocalDescription({ type: 'answer', sdp: stereoAnswer(answer.sdp) });
            } catch {
                await pc.setLocalDescription(answer); // the browser refused the stereo hint: mono beats nothing
            }
            await waitForIceGathering(pc, ICE_GATHER_MS);

            if (this.pc !== pc) {
                return;
            }

            const response = await fetch(this.url('answer'), {
                method: 'POST',
                headers: this.headers(),
                body: JSON.stringify({ version, sdp: pc.localDescription.sdp }),
            });

            // 409: the host already replaced this offer; the next poll brings the new one.
            if (!response.ok && response.status !== 409) {
                throw new Error(`HTTP ${response.status}`);
            }
        } catch (error) {
            console.warn('[party] answer failed', error);
            if (this.pc === pc) {
                await this.requestReconnect();
            }
        }
    }

    onConnectionState(pc) {
        if (this.pc !== pc) {
            return;
        }

        clearTimeout(this.disconnectTimer);

        switch (pc.connectionState) {
            case 'connected':
                this.everPlayed = true;
                this.setState('playing');
                break;
            case 'disconnected':
                this.setState('reconnecting');
                this.disconnectTimer = setTimeout(() => {
                    if (this.pc === pc && pc.connectionState !== 'connected') {
                        this.requestReconnect();
                    }
                }, DISCONNECT_GRACE_MS);
                break;
            case 'failed':
                this.requestReconnect();
                break;
        }
    }

    async requestReconnect() {
        this.closePc();
        this.setState(this.everPlayed ? 'reconnecting' : 'connecting');
        this.answeredAt = Date.now();

        await fetch(this.url('reconnect'), { method: 'POST', headers: this.headers() }).catch(() => {});
        this.schedule(1000);
    }

    // --------------------------------------------------------------- helpers

    closePc() {
        clearTimeout(this.disconnectTimer);
        if (this.pc) {
            this.pc.close();
            this.pc = null;
        }
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
        this.closePc();
        window.removeEventListener('pagehide', this.onPageHide);
    }

    fail(state, message = null) {
        this.stop();
        this.setState(state, message);
        return false;
    }

    setState(state, message = null) {
        if (TERMINAL.has(this.state) && state !== this.state) {
            return;
        }
        this.state = state;
        this.message = message;
        this.emit();
    }

    emit() {
        this.onState({
            state: this.state,
            message: this.message,
            viewers: this.viewers,
            hostOnline: this.hostOnline,
        });
    }

    url(action) {
        return `${this.api}/viewers/${this.id}/${action}`;
    }

    headers() {
        return { 'Content-Type': 'application/json', Accept: 'application/json', 'X-Viewer-Key': this.key };
    }
}
