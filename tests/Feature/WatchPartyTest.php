<?php

namespace Tests\Feature;

use App\Models\ScreenShareRoom;
use App\Models\ScreenShareViewer;
use App\Models\User;
use App\Services\ScreenShareIceServers;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Http\Client\Request as OutgoingRequest;
use Illuminate\Support\Facades\Http;
use Illuminate\Testing\TestResponse;
use Tests\TestCase;

/**
 * The friends' side of the screen share: the /party/{token} page and its stateless
 * handshake API (Api\PartyController), plus the ICE servers handed to both ends.
 */
class WatchPartyTest extends TestCase
{
    use RefreshDatabase;

    private const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

    private ScreenShareRoom $room;

    protected function setUp(): void
    {
        parent::setUp();

        Http::preventStrayRequests();

        $this->room = ScreenShareRoom::create([
            'user_id' => User::factory()->create(['name' => 'Bryan McNeil'])->id,
            'name' => 'Movie night',
        ]);
    }

    // ------------------------------------------------------------------- page

    public function test_the_party_page_renders_without_the_site_chrome_and_leaks_nothing(): void
    {
        $this->get("/party/{$this->room->token}")
            ->assertOk()
            ->assertSee('Movie night')
            ->assertSee('Bryan’s watch party', false)
            ->assertDontSee('McNeil')
            ->assertSee('<meta name="robots" content="noindex, nofollow">', false)
            ->assertSee('data-api="'.url('/api/party/'.$this->room->token).'"', false)
            ->assertHeader('X-Robots-Tag', 'noindex, nofollow')
            ->assertHeader('Referrer-Policy', 'no-referrer')
            ->assertHeader('Cache-Control', 'no-store, private')
            ->assertDontSee('adsbygoogle');
    }

    public function test_an_unknown_link_is_a_404(): void
    {
        $this->get('/party/not-a-real-token')->assertNotFound();
        $this->postJson('/api/party/not-a-real-token/join', ['name' => 'Sam'])->assertNotFound();
    }

    // ------------------------------------------------------------------- join

    public function test_joining_returns_a_bearer_key_and_stores_only_its_hash(): void
    {
        $response = $this->join('Sam')
            ->assertCreated()
            ->assertJsonStructure(['viewer', 'key', 'ice_servers']);

        $viewer = ScreenShareViewer::findOrFail($response->json('viewer'));
        $this->assertSame('Sam', $viewer->name);
        $this->assertSame($this->room->id, $viewer->room_id);
        $this->assertSame(hash('sha256', $response->json('key')), $viewer->key_hash);
        $this->assertStringNotContainsString($response->json('key'), json_encode($viewer->getAttributes()));
        $this->assertSame(config('screen-share.stun_urls'), $response->json('ice_servers.0.urls'));
    }

    public function test_joining_needs_a_printable_name(): void
    {
        $this->join('')->assertUnprocessable()->assertJsonValidationErrors('name');
        $this->join(str_repeat('x', 41))->assertUnprocessable();
        $this->join("\u{202E}\u{200B}")->assertUnprocessable()->assertJsonValidationErrors('name');

        $this->join("Sam\u{202E}")->assertCreated();
        $this->assertSame('Sam', ScreenShareViewer::sole()->name);
    }

    public function test_a_full_room_turns_new_viewers_away_but_stale_seats_are_freed(): void
    {
        config(['screen-share.max_viewers' => 2]);

        $this->join('One')->assertCreated();
        $this->join('Two')->assertCreated();
        $this->join('Three')->assertStatus(409);

        // One viewer stops polling; their seat frees up once they time out.
        ScreenShareViewer::where('name', 'One')->update(['last_seen_at' => now()->subMinutes(5)]);
        $this->join('Three')->assertCreated();
    }

    // ------------------------------------------------------------------- poll

    public function test_polling_needs_the_viewers_own_key(): void
    {
        ['viewer' => $id] = $this->join('Sam')->json();
        ['key' => $otherKey] = $this->join('Alex')->json();

        $this->postJson($this->api($id, 'poll'))->assertNotFound();
        $this->postJson($this->api($id, 'poll'), [], ['X-Viewer-Key' => $otherKey])->assertNotFound();
        $this->postJson($this->api(999, 'poll'), [], ['X-Viewer-Key' => $otherKey])->assertNotFound();
    }

    public function test_a_viewer_cannot_reach_into_another_room(): void
    {
        ['viewer' => $id, 'key' => $key] = $this->join('Sam')->json();
        $other = ScreenShareRoom::create(['user_id' => $this->room->user_id, 'name' => 'Other']);

        $this->postJson("/api/party/{$other->token}/viewers/{$id}/poll", [], ['X-Viewer-Key' => $key])->assertNotFound();
    }

    public function test_polling_waits_until_the_host_is_live_then_hands_over_the_offer_once(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $viewer->forceFill(['offer' => self::SDP, 'offer_version' => 1])->save();

        // Host console not running: no offer, whatever is in the mailbox.
        $this->poll($viewer, $key)
            ->assertOk()
            ->assertJson(['status' => 'waiting', 'host_online' => false, 'has_offer' => false, 'viewers' => 1])
            ->assertJsonMissingPath('offer');

        $this->goLive();

        $this->poll($viewer, $key, version: 0)
            ->assertJson(['status' => 'live', 'host_online' => true, 'has_offer' => true, 'offer_version' => 1, 'offer' => self::SDP]);

        // Already answered version 1: the SDP is not sent again.
        $this->poll($viewer, $key, version: 1)
            ->assertJson(['status' => 'live', 'has_offer' => true])
            ->assertJsonMissingPath('offer');
    }

    public function test_a_stale_host_heartbeat_reads_as_offline(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $this->goLive();

        $this->travel(config('screen-share.host_timeout') + 1)->seconds();

        $this->poll($viewer, $key)->assertJson(['status' => 'waiting', 'host_online' => false]);
    }

    public function test_polling_refreshes_the_viewers_heartbeat(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $this->travel(30)->seconds();

        $this->poll($viewer, $key)->assertOk();

        $this->assertTrue($viewer->fresh()->last_seen_at->gte(now()->subSecond()));
    }

    public function test_a_removed_viewer_is_told_so(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $viewer->forceFill(['removed_at' => now()])->save();

        $this->poll($viewer, $key)->assertExactJson(['status' => 'removed']);
        $this->postJson($this->api($viewer->id, 'answer'), ['version' => 0, 'sdp' => self::SDP], ['X-Viewer-Key' => $key])->assertNotFound();
        $this->postJson($this->api($viewer->id, 'reconnect'), [], ['X-Viewer-Key' => $key])->assertNotFound();
    }

    // ----------------------------------------------------------------- answer

    public function test_an_answer_is_only_accepted_for_the_current_offer(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $headers = ['X-Viewer-Key' => $key];

        // No offer yet.
        $this->postJson($this->api($viewer->id, 'answer'), ['version' => 0, 'sdp' => self::SDP], $headers)->assertStatus(409);

        $viewer->forceFill(['offer' => 'offer', 'offer_version' => 2])->save();

        $this->postJson($this->api($viewer->id, 'answer'), ['version' => 1, 'sdp' => self::SDP], $headers)->assertStatus(409);
        $this->postJson($this->api($viewer->id, 'answer'), ['version' => 2, 'sdp' => str_repeat('a', config('screen-share.max_sdp_bytes') + 1)], $headers)
            ->assertUnprocessable();
        $this->assertNull($viewer->fresh()->answer);

        $this->postJson($this->api($viewer->id, 'answer'), ['version' => 2, 'sdp' => self::SDP], $headers)->assertNoContent();
        $this->assertSame(self::SDP, $viewer->fresh()->answer);
    }

    // ------------------------------------------------------ reconnect / leave

    public function test_reconnect_clears_the_handshake_for_a_fresh_offer(): void
    {
        [$viewer, $key] = $this->joinedViewer();
        $viewer->forceFill(['offer' => 'offer', 'answer' => 'answer', 'offer_version' => 3])->save();

        $this->postJson($this->api($viewer->id, 'reconnect'), [], ['X-Viewer-Key' => $key])->assertNoContent();

        $viewer->refresh();
        $this->assertNull($viewer->offer);
        $this->assertNull($viewer->answer);
        $this->assertSame(3, $viewer->offer_version);
    }

    public function test_leaving_frees_the_seat(): void
    {
        [$viewer, $key] = $this->joinedViewer();

        $this->postJson($this->api($viewer->id, 'leave'), [], ['X-Viewer-Key' => 'wrong'])->assertNotFound();
        $this->postJson($this->api($viewer->id, 'leave'), [], ['X-Viewer-Key' => $key])->assertNoContent();

        $this->assertSame(0, ScreenShareViewer::count());
    }

    public function test_the_api_is_stateless_and_noindexed(): void
    {
        $response = $this->join('Sam');

        $response->assertHeader('X-Robots-Tag', 'noindex, nofollow');
        $this->assertEmpty($response->headers->getCookies(), 'viewer polls must not start sessions');
    }

    public function test_joins_are_rate_limited_per_ip(): void
    {
        for ($i = 0; $i < 12; $i++) {
            $this->join('')->assertUnprocessable();
        }

        $this->join('Sam')->assertTooManyRequests();
    }

    // ------------------------------------------------------------ ICE servers

    public function test_a_static_turn_server_is_appended_after_stun(): void
    {
        config([
            'screen-share.turn.urls' => 'turn:turn.example.com:3478?transport=udp, turns:turn.example.com:5349',
            'screen-share.turn.username' => 'user',
            'screen-share.turn.credential' => 'pass',
        ]);

        $this->assertSame([
            ['urls' => config('screen-share.stun_urls')],
            ['urls' => ['turn:turn.example.com:3478?transport=udp', 'turns:turn.example.com:5349'], 'username' => 'user', 'credential' => 'pass'],
        ], app(ScreenShareIceServers::class)->get());
    }

    public function test_cloudflare_turn_credentials_are_minted_per_call(): void
    {
        config([
            'screen-share.cloudflare_turn.key_id' => 'key-123',
            'screen-share.cloudflare_turn.key_token' => 'secret-token',
            'screen-share.cloudflare_turn.ttl' => 3600,
        ]);

        Http::fake([
            'rtc.live.cloudflare.com/*' => Http::response(['iceServers' => [
                ['urls' => ['stun:stun.cloudflare.com:3478']],
                ['urls' => ['turn:turn.cloudflare.com:3478?transport=udp'], 'username' => 'u', 'credential' => 'c', 'extra' => 'ignored'],
            ]], 201),
        ]);

        $servers = app(ScreenShareIceServers::class)->get();

        $this->assertSame(['urls' => ['turn:turn.cloudflare.com:3478?transport=udp'], 'username' => 'u', 'credential' => 'c'], $servers[2]);
        Http::assertSent(fn (OutgoingRequest $request) => $request->method() === 'POST'
            && $request->url() === 'https://rtc.live.cloudflare.com/v1/turn/keys/key-123/credentials/generate-ice-servers'
            && $request->hasHeader('Authorization', 'Bearer secret-token')
            && $request['ttl'] === 3600);
    }

    public function test_a_cloudflare_outage_falls_back_to_stun_without_failing_the_join(): void
    {
        config([
            'screen-share.cloudflare_turn.key_id' => 'key-123',
            'screen-share.cloudflare_turn.key_token' => 'secret-token',
        ]);

        Http::fake(['rtc.live.cloudflare.com/*' => Http::sequence()->push('nope', 500)->pushFailedConnection('timed out')]);

        $this->assertSame([['urls' => config('screen-share.stun_urls')]], app(ScreenShareIceServers::class)->get());
        $this->join('Sam')->assertCreated()->assertJsonCount(1, 'ice_servers');
        Http::assertSentCount(2);
    }

    // ---------------------------------------------------------------- helpers

    private function join(string $name): TestResponse
    {
        return $this->postJson("/api/party/{$this->room->token}/join", ['name' => $name]);
    }

    /** @return array{0: ScreenShareViewer, 1: string} */
    private function joinedViewer(): array
    {
        ['viewer' => $id, 'key' => $key] = $this->join('Sam')->assertCreated()->json();

        return [ScreenShareViewer::findOrFail($id), $key];
    }

    private function poll(ScreenShareViewer $viewer, string $key, int $version = 0): TestResponse
    {
        return $this->postJson($this->api($viewer->id, 'poll'), ['version' => $version], ['X-Viewer-Key' => $key]);
    }

    private function api(int $viewerId, string $action): string
    {
        return "/api/party/{$this->room->token}/viewers/{$viewerId}/{$action}";
    }

    private function goLive(): void
    {
        $this->room->forceFill(['sharing_since' => now(), 'host_seen_at' => now()])->save();
    }
}
