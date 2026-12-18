<?php

/*
 | Admin screen share / watch party (/admin/tools/screen-share → /party/{token}).
 |
 | Media flows browser-to-browser over WebRTC, one direct connection per viewer;
 | this server only relays the connection handshake (SDP offer/answer) through
 | short HTTP polls. Nothing here carries video.
 */
return [

    // Each viewer gets their own encode of the stream, so the host's upload is
    // roughly bitrate x viewers. Six at 1080p60 is ~70 Mbps up at the top preset.
    'max_viewers' => (int) env('SCREEN_SHARE_MAX_VIEWERS', 6),

    // Seconds without a host-console heartbeat before viewers see "host offline".
    // The console polls every 1-4 s.
    'host_timeout' => 20,

    // Seconds without a viewer poll before the viewer is dropped from the room.
    // A connected viewer polls every 8 s.
    'viewer_timeout' => 45,

    // Ceiling on one SDP blob. Real ones are 3-10 KB.
    'max_sdp_bytes' => 65536,

    // Public STUN: enough for most home connections to reach each other directly.
    'stun_urls' => [
        'stun:stun.cloudflare.com:3478',
        'stun:stun.l.google.com:19302',
    ],

    // Optional TURN relay, for viewers whose network blocks a direct connection
    // (strict corporate NAT, some mobile carriers). Relayed video is billed by the
    // TURN provider per GB, so it is only used when a direct path fails.
    //
    // Either a static server (coturn, metered.ca, ...): comma-separated URLs.
    'turn' => [
        'urls' => env('SCREEN_SHARE_TURN_URLS'),
        'username' => env('SCREEN_SHARE_TURN_USERNAME'),
        'credential' => env('SCREEN_SHARE_TURN_CREDENTIAL'),
    ],

    // ...or Cloudflare Realtime TURN, which mints short-lived credentials per
    // viewer so no long-lived secret ever reaches a browser. key_id is the TURN
    // key's uid, key_token the secret returned when the key was created.
    'cloudflare_turn' => [
        'key_id' => env('CLOUDFLARE_TURN_KEY_ID'),
        'key_token' => env('CLOUDFLARE_TURN_KEY_API_TOKEN'),
        // Seconds. Outlasts a long movie: TURN allocations refresh with the same
        // credentials, so they must stay valid for the whole session.
        'ttl' => 43200,
    ],

];
