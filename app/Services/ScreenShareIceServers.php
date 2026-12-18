<?php

namespace App\Services;

use Illuminate\Support\Facades\Http;
use Illuminate\Support\Facades\Log;
use Throwable;

/**
 * The RTCPeerConnection iceServers list for the watch party: public STUN always,
 * plus a TURN relay when one is configured (config/screen-share.php). Never throws:
 * without TURN most connections still go direct, so a TURN outage must not take
 * the page down with it.
 */
class ScreenShareIceServers
{
    private const CLOUDFLARE_URL = 'https://rtc.live.cloudflare.com/v1/turn/keys/%s/credentials/generate-ice-servers';

    /**
     * @return list<array{urls: string|list<string>, username?: string, credential?: string}>
     */
    public function get(): array
    {
        $servers = [['urls' => array_values(config('screen-share.stun_urls', []))]];

        if ($static = $this->staticTurn()) {
            $servers[] = $static;
        }

        return [...$servers, ...$this->cloudflareTurn()];
    }

    /** @return array{urls: list<string>, username: string, credential: string}|null */
    private function staticTurn(): ?array
    {
        $urls = array_values(array_filter(array_map('trim', explode(',', (string) config('screen-share.turn.urls')))));

        if ($urls === []) {
            return null;
        }

        return [
            'urls' => $urls,
            'username' => (string) config('screen-share.turn.username'),
            'credential' => (string) config('screen-share.turn.credential'),
        ];
    }

    /**
     * Short-lived credentials minted per call, so each viewer holds their own and no
     * long-lived secret reaches a browser.
     *
     * @return list<array{urls: string|list<string>, username?: string, credential?: string}>
     */
    private function cloudflareTurn(): array
    {
        $keyId = (string) config('screen-share.cloudflare_turn.key_id');
        $token = (string) config('screen-share.cloudflare_turn.key_token');

        if ($keyId === '' || $token === '') {
            return [];
        }

        try {
            $response = Http::timeout(5)
                ->connectTimeout(3)
                ->withToken($token)
                ->acceptJson()
                ->post(sprintf(self::CLOUDFLARE_URL, rawurlencode($keyId)), [
                    'ttl' => (int) config('screen-share.cloudflare_turn.ttl', 43200),
                ]);
        } catch (Throwable $e) {
            Log::warning('screen-share: Cloudflare TURN request failed', ['error' => $e->getMessage()]);

            return [];
        }

        if (! $response->successful()) {
            Log::warning('screen-share: Cloudflare TURN refused credentials', ['status' => $response->status()]);

            return [];
        }

        $servers = $response->json('iceServers');

        // The older credentials/generate endpoint answered with a single object; accept both.
        if (is_array($servers) && isset($servers['urls'])) {
            $servers = [$servers];
        }

        $valid = [];

        foreach (is_array($servers) ? $servers : [] as $server) {
            $urls = is_array($server) ? ($server['urls'] ?? null) : null;

            if (! is_string($urls) && ! is_array($urls)) {
                continue;
            }

            // Pass through only the fields RTCPeerConnection reads.
            $valid[] = array_filter([
                'urls' => $urls,
                'username' => is_string($server['username'] ?? null) ? $server['username'] : null,
                'credential' => is_string($server['credential'] ?? null) ? $server['credential'] : null,
            ], fn ($value) => $value !== null);
        }

        return $valid;
    }
}
