// Shared WebRTC plumbing for the screen share: the host console (lib/screen-share/host.js,
// Pages/Admin/Tools/ScreenShare/Room.jsx) and the watch-party viewer (lib/screen-share/viewer.js).
//
// Quality strategy: one direct peer connection per viewer, so every friend gets their own
// encode at the bitrate their connection can take. Video is capped by the chosen preset;
// audio is stereo Opus at a music-grade bitrate with all voice processing turned off.

export const PRESETS = {
    source: {
        label: 'Source',
        detail: 'Native resolution, 60 fps, up to 20 Mbps per viewer',
        width: null,
        height: null,
        fps: 60,
        maxBitrate: 20_000_000,
    },
    '1080p60': {
        label: '1080p60',
        detail: '1920×1080, 60 fps, up to 12 Mbps per viewer',
        width: 1920,
        height: 1080,
        fps: 60,
        maxBitrate: 12_000_000,
    },
    '1080p30': {
        label: '1080p30',
        detail: '1920×1080, 30 fps, up to 6 Mbps per viewer',
        width: 1920,
        height: 1080,
        fps: 30,
        maxBitrate: 6_000_000,
    },
    '720p30': {
        label: '720p30',
        detail: '1280×720, 30 fps, up to 3 Mbps per viewer (slow upload or many friends)',
        width: 1280,
        height: 720,
        fps: 30,
        maxBitrate: 3_000_000,
    },
};

export const DEFAULT_PRESET = '1080p60';

// Stereo Opus well past transparency. Chrome sends mono at ~32 kbps unless told otherwise.
export const AUDIO_BITRATE = 256_000;

export const CODEC_CHOICES = ['auto', 'AV1', 'VP9', 'H264', 'VP8'];

// When the GPU can't encode anything for us, the cheapest software encoders go first:
// several viewers means several simultaneous encodes.
const SOFTWARE_ORDER = ['H264', 'VP8', 'VP9', 'AV1'];

// Smoother playout for the viewer at the cost of ~150 ms of extra delay, which a watch
// party never notices.
export const JITTER_BUFFER_MS = 150;

export function videoConstraints(presetKey) {
    const preset = PRESETS[presetKey] ?? PRESETS[DEFAULT_PRESET];
    const constraints = { frameRate: { ideal: preset.fps, max: preset.fps } };

    if (preset.width) {
        constraints.width = { max: preset.width };
        constraints.height = { max: preset.height };
    }

    return constraints;
}

/** getDisplayMedia() options: tab first (smoothest, and Chrome can share its audio), switchable mid-share. */
export function captureOptions(presetKey) {
    return {
        video: { ...videoConstraints(presetKey), displaySurface: 'browser' },
        audio: {
            // Voice processing wrecks music and film audio.
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
            // The host keeps hearing what they share.
            suppressLocalAudioPlayback: false,
            channelCount: { ideal: 2 },
            sampleRate: { ideal: 48000 },
        },
        systemAudio: 'include',
        windowAudio: 'system',
        surfaceSwitching: 'include',
        selfBrowserSurface: 'exclude',
        preferCurrentTab: false,
        monitorTypeSurfaces: 'include',
    };
}

export function contentHintFor(optimize) {
    return optimize === 'detail' ? 'detail' : 'motion';
}

/**
 * Video codecs in preference order. 'auto' puts the codecs this machine can encode in
 * hardware first (best of AV1 > VP9 > H.264), then the software fallbacks. Each viewer's
 * browser picks the first one it can decode.
 *
 * @returns {Promise<{order: string[], hardware: string[]}>}
 */
export async function codecOrder(choice, presetKey) {
    if (choice && choice !== 'auto') {
        return { order: [choice, ...SOFTWARE_ORDER.filter((codec) => codec !== choice)], hardware: [] };
    }

    const preset = PRESETS[presetKey] ?? PRESETS[DEFAULT_PRESET];
    const width = preset.width ?? Math.round(window.screen.width * (window.devicePixelRatio || 1));
    const height = preset.height ?? Math.round(window.screen.height * (window.devicePixelRatio || 1));
    const hardware = [];

    if (navigator.mediaCapabilities?.encodingInfo) {
        for (const codec of ['AV1', 'VP9', 'H264']) {
            try {
                const info = await navigator.mediaCapabilities.encodingInfo({
                    type: 'webrtc',
                    video: { contentType: `video/${codec}`, width, height, bitrate: preset.maxBitrate, framerate: preset.fps },
                });
                if (info.supported && info.powerEfficient) {
                    hardware.push(codec);
                }
            } catch {
                // This browser can't answer for 'webrtc' configurations; fall back to the software order.
            }
        }
    }

    return { order: [...hardware, ...SOFTWARE_ORDER.filter((codec) => !hardware.includes(codec))], hardware };
}

/** Reorder (never drop) the transceiver's codecs; RTX/RED/FEC entries keep their place after the media codecs. */
export function applyCodecPreferences(transceiver, order) {
    const capabilities = window.RTCRtpReceiver?.getCapabilities?.('video');

    if (!order?.length || !capabilities || typeof transceiver.setCodecPreferences !== 'function') {
        return;
    }

    const rank = (codec) => {
        const index = order.indexOf(codec.mimeType.split('/')[1]?.toUpperCase());
        return index === -1 ? order.length : index;
    };

    try {
        transceiver.setCodecPreferences([...capabilities.codecs].sort((a, b) => rank(a) - rank(b)));
    } catch (error) {
        console.warn('[screen-share] codec preferences refused', error);
    }
}

/** Cap and prioritise the video encode for a preset. Safe to call again mid-stream. */
export async function tuneVideoSender(sender, presetKey) {
    const preset = PRESETS[presetKey] ?? PRESETS[DEFAULT_PRESET];
    const params = sender.getParameters();

    if (!params.encodings?.length) {
        return;
    }

    params.encodings[0] = {
        ...params.encodings[0],
        maxBitrate: preset.maxBitrate,
        maxFramerate: preset.fps,
        priority: 'high',
        networkPriority: 'high',
    };

    try {
        await sender.setParameters(params);
    } catch (error) {
        console.warn('[screen-share] sender parameters refused', error);
    }
}

/**
 * Merge parameters into the a=fmtp line of every payload type mapped to `codec`,
 * adding the line when the codec has none. The SDP is otherwise left untouched.
 */
export function withFmtp(sdp, codec, params) {
    const eol = sdp.includes('\r\n') ? '\r\n' : '\n';
    const lines = sdp.split(eol);
    const rtpmap = new RegExp(`^a=rtpmap:(\\d+) ${codec}/`, 'i');
    const payloadTypes = new Set(lines.map((line) => line.match(rtpmap)?.[1]).filter(Boolean));

    if (payloadTypes.size === 0) {
        return sdp;
    }

    const patched = new Set();
    const out = lines.map((line) => {
        const fmtp = line.match(/^a=fmtp:(\d+) (.*)$/);
        if (!fmtp || !payloadTypes.has(fmtp[1])) {
            return line;
        }
        patched.add(fmtp[1]);
        return `a=fmtp:${fmtp[1]} ${mergeParams(fmtp[2], params)}`;
    });

    for (const pt of payloadTypes) {
        if (!patched.has(pt)) {
            const at = out.findIndex((line) => line.startsWith(`a=rtpmap:${pt} `));
            out.splice(at + 1, 0, `a=fmtp:${pt} ${mergeParams('', params)}`);
        }
    }

    return out.join(eol);
}

function mergeParams(existing, params) {
    const merged = new Map();

    for (const part of existing.split(';').map((p) => p.trim()).filter(Boolean)) {
        const eq = part.indexOf('=');
        merged.set(eq === -1 ? part : part.slice(0, eq).trim(), eq === -1 ? null : part.slice(eq + 1).trim());
    }
    for (const [key, value] of Object.entries(params)) {
        merged.set(key, String(value));
    }

    return [...merged].map(([key, value]) => (value === null ? key : `${key}=${value}`)).join(';');
}

/**
 * Viewer side, before setLocalDescription: declare that this browser wants stereo.
 * Chrome builds its Opus decoder from the local description, and decodes mono without this.
 */
export function stereoAnswer(sdp) {
    return withFmtp(sdp, 'opus', { stereo: 1, 'sprop-stereo': 1 });
}

/**
 * Host side, on the viewer's answer before setRemoteDescription: the encoder reads these
 * from the remote description. Stereo at AUDIO_BITRATE, and a higher starting video
 * estimate so the picture is sharp within seconds instead of ramping up from ~300 kbps.
 */
export function tuneAnswer(sdp, presetKey) {
    const preset = PRESETS[presetKey] ?? PRESETS[DEFAULT_PRESET];
    const startKbps = Math.round(Math.min(preset.maxBitrate / 2, 4_000_000) / 1000);

    let out = withFmtp(sdp, 'opus', {
        stereo: 1,
        'sprop-stereo': 1,
        maxaveragebitrate: AUDIO_BITRATE,
        useinbandfec: 1,
    });
    for (const codec of ['AV1', 'VP9', 'H264', 'VP8']) {
        out = withFmtp(out, codec, { 'x-google-start-bitrate': startKbps });
    }

    return out;
}

/**
 * Wait for ICE gathering so the SDP carries every candidate (no trickle: the handshake
 * rides HTTP polls, so one complete message each way is simplest). Gives up after
 * `timeoutMs` and sends what it has; host and STUN candidates arrive well before that.
 */
export function waitForIceGathering(pc, timeoutMs = 4000) {
    if (pc.iceGatheringState === 'complete') {
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const done = () => {
            clearTimeout(timer);
            pc.removeEventListener('icegatheringstatechange', onState);
            pc.removeEventListener('icecandidate', onCandidate);
            resolve();
        };
        const onState = () => pc.iceGatheringState === 'complete' && done();
        const onCandidate = (event) => !event.candidate && done();
        const timer = setTimeout(done, timeoutMs);

        pc.addEventListener('icegatheringstatechange', onState);
        pc.addEventListener('icecandidate', onCandidate);
    });
}

// ---------------------------------------------------------------- stats

function indexReport(report) {
    const byId = new Map();
    report.forEach((stat) => byId.set(stat.id, stat));
    return byId;
}

function selectedPair(byId) {
    for (const stat of byId.values()) {
        if (stat.type === 'transport' && stat.selectedCandidatePairId) {
            return byId.get(stat.selectedCandidatePairId) ?? null;
        }
    }
    for (const stat of byId.values()) {
        if (stat.type === 'candidate-pair' && (stat.selected || (stat.nominated && stat.state === 'succeeded'))) {
            return stat;
        }
    }
    return null;
}

function route(byId, pair) {
    if (!pair) {
        return null;
    }
    const local = byId.get(pair.localCandidateId);
    const remote = byId.get(pair.remoteCandidateId);
    return local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct';
}

function codecName(byId, codecId) {
    return byId.get(codecId)?.mimeType?.split('/')[1] ?? null;
}

function kbps(bytes, prevBytes, ms) {
    return prevBytes === undefined || ms <= 0 ? null : Math.max(0, Math.round(((bytes - prevBytes) * 8) / ms));
}

/** What the host is sending one viewer. Pass the previous result back in for rates. */
export async function senderStats(pc, prev = null) {
    const byId = indexReport(await pc.getStats());
    const at = performance.now();
    const elapsed = prev ? at - prev.at : 0;
    const out = { at, raw: {} };

    for (const stat of byId.values()) {
        if (stat.type === 'outbound-rtp' && stat.kind === 'video') {
            out.raw.video = stat.bytesSent;
            out.videoKbps = kbps(stat.bytesSent, prev?.raw.video, elapsed);
            out.width = stat.frameWidth ?? null;
            out.height = stat.frameHeight ?? null;
            out.fps = stat.framesPerSecond ?? null;
            out.codec = codecName(byId, stat.codecId);
            out.encoder = stat.encoderImplementation ?? null;
            out.hardware = stat.powerEfficientEncoder ?? null;
            out.limitation = stat.qualityLimitationReason ?? null;
        } else if (stat.type === 'outbound-rtp' && stat.kind === 'audio') {
            out.raw.audio = stat.bytesSent;
            out.audioKbps = kbps(stat.bytesSent, prev?.raw.audio, elapsed);
        } else if (stat.type === 'remote-inbound-rtp' && stat.kind === 'video') {
            out.lossPct = stat.fractionLost != null ? Math.round(stat.fractionLost * 1000) / 10 : null;
        }
    }

    const pair = selectedPair(byId);
    out.route = route(byId, pair);
    out.rttMs = pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;
    out.availableKbps = pair?.availableOutgoingBitrate != null ? Math.round(pair.availableOutgoingBitrate / 1000) : null;

    return out;
}

/** What a viewer is receiving. Pass the previous result back in for rates. */
export async function receiverStats(pc, prev = null) {
    const byId = indexReport(await pc.getStats());
    const at = performance.now();
    const elapsed = prev ? at - prev.at : 0;
    const out = { at, raw: {} };

    for (const stat of byId.values()) {
        if (stat.type === 'inbound-rtp' && stat.kind === 'video') {
            out.raw.video = stat.bytesReceived;
            out.raw.lost = stat.packetsLost ?? 0;
            out.raw.received = stat.packetsReceived ?? 0;
            out.videoKbps = kbps(stat.bytesReceived, prev?.raw.video, elapsed);
            out.width = stat.frameWidth ?? null;
            out.height = stat.frameHeight ?? null;
            out.fps = stat.framesPerSecond ?? null;
            out.codec = codecName(byId, stat.codecId);
            out.framesDropped = stat.framesDropped ?? null;
            out.freezes = stat.freezeCount ?? null;
            out.jitterBufferMs = stat.jitterBufferEmittedCount
                ? Math.round((stat.jitterBufferDelay / stat.jitterBufferEmittedCount) * 1000)
                : null;

            if (prev?.raw.received !== undefined) {
                const lost = out.raw.lost - prev.raw.lost;
                const total = lost + (out.raw.received - prev.raw.received);
                out.lossPct = total > 0 ? Math.round((Math.max(0, lost) / total) * 1000) / 10 : 0;
            }
        } else if (stat.type === 'inbound-rtp' && stat.kind === 'audio') {
            out.raw.audio = stat.bytesReceived;
            out.audioKbps = kbps(stat.bytesReceived, prev?.raw.audio, elapsed);
            out.audioCodec = codecName(byId, stat.codecId);
        }
    }

    const pair = selectedPair(byId);
    out.route = route(byId, pair);
    out.rttMs = pair?.currentRoundTripTime != null ? Math.round(pair.currentRoundTripTime * 1000) : null;

    return out;
}

export function formatKbps(value) {
    if (value == null) {
        return null;
    }
    return value >= 1000 ? `${(value / 1000).toFixed(1)} Mbps` : `${value} kbps`;
}
