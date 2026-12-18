<?php

namespace Tests\Feature\Admin;

use App\Models\ScreenShareRoom;
use App\Models\ScreenShareViewer;
use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Illuminate\Support\Facades\Http;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

/**
 * The admin side of the screen share: room pages, link rotation, and the host
 * console's handshake endpoints (ScreenShareSignalController).
 */
class ScreenShareTest extends TestCase
{
    use RefreshDatabase;

    private const SDP = "v=0\r\no=- 1 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n";

    private ?User $admin = null;

    protected function setUp(): void
    {
        parent::setUp();

        Http::preventStrayRequests();
    }

    // ------------------------------------------------------------------ pages

    public function test_the_pages_require_login(): void
    {
        $room = $this->room();

        $this->get('/admin/tools/screen-share')->assertRedirect('/login');
        $this->get("/admin/tools/screen-share/{$room->id}")->assertRedirect('/login');
        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true])->assertUnauthorized();
    }

    public function test_the_index_lists_the_admins_rooms_and_is_kept_out_of_search(): void
    {
        $room = $this->room(['name' => 'Movie night']);
        $this->room(['name' => 'Someone else'], User::factory()->create());

        $this->actingAs($this->admin())
            ->get('/admin/tools/screen-share')
            ->assertOk()
            ->assertHeader('X-Robots-Tag', 'noindex, nofollow')
            ->assertInertia(fn (Assert $page) => $page
                ->component('Admin/Tools/ScreenShare/Index')
                ->has('rooms', 1)
                ->where('rooms.0.name', 'Movie night')
                ->where('rooms.0.url', route('party.show', $room->token))
                ->where('rooms.0.live', false));
    }

    public function test_creating_a_room_issues_an_unguessable_link_and_opens_its_console(): void
    {
        $response = $this->actingAs($this->admin())
            ->post('/admin/tools/screen-share', ['name' => '  Movie night  ']);

        $room = ScreenShareRoom::sole();
        $response->assertRedirect(route('admin.tools.screen-share.show', $room));

        $this->assertSame('Movie night', $room->name);
        $this->assertSame($this->admin()->id, $room->user_id);
        $this->assertMatchesRegularExpression('/^[A-Za-z0-9]{32}$/', $room->token);
    }

    public function test_a_room_needs_a_name(): void
    {
        $this->actingAs($this->admin())
            ->post('/admin/tools/screen-share', ['name' => ''])
            ->assertSessionHasErrors('name');

        $this->assertSame(0, ScreenShareRoom::count());
    }

    public function test_the_console_renders_with_the_invite_link_and_stun_servers(): void
    {
        $room = $this->room();

        $this->actingAs($this->admin())
            ->get("/admin/tools/screen-share/{$room->id}")
            ->assertOk()
            ->assertHeader('X-Robots-Tag', 'noindex, nofollow')
            ->assertInertia(fn (Assert $page) => $page
                ->component('Admin/Tools/ScreenShare/Room')
                ->where('room.url', route('party.show', $room->token))
                ->where('iceServers.0.urls', config('screen-share.stun_urls'))
                ->where('maxViewers', (int) config('screen-share.max_viewers')));
    }

    public function test_another_users_room_is_a_404_everywhere(): void
    {
        $room = $this->room([], User::factory()->create());
        $viewer = $this->viewer($room);
        $this->actingAs($this->admin());

        $this->get("/admin/tools/screen-share/{$room->id}")->assertNotFound();
        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true])->assertNotFound();
        $this->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}/offer", ['sdp' => self::SDP])->assertNotFound();
        $this->deleteJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}")->assertNotFound();
        $this->post("/admin/tools/screen-share/{$room->id}/rotate")->assertNotFound();
        $this->delete("/admin/tools/screen-share/{$room->id}")->assertNotFound();

        $this->assertNull($room->fresh()->host_seen_at);
        $this->assertNull($viewer->fresh()->removed_at);
    }

    public function test_a_new_link_kills_the_old_one_and_empties_the_room(): void
    {
        $room = $this->room();
        $old = $room->token;
        $this->viewer($room);

        $this->actingAs($this->admin())
            ->post("/admin/tools/screen-share/{$room->id}/rotate")
            ->assertRedirect();

        $room->refresh();
        $this->assertNotSame($old, $room->token);
        $this->assertSame(0, $room->viewers()->count());
        $this->get("/party/{$old}")->assertNotFound();
        $this->get("/party/{$room->token}")->assertOk();
    }

    public function test_deleting_a_room_deletes_its_viewers(): void
    {
        $room = $this->room();
        $this->viewer($room);

        $this->actingAs($this->admin())
            ->delete("/admin/tools/screen-share/{$room->id}")
            ->assertRedirect(route('admin.tools.screen-share.index'));

        $this->assertSame(0, ScreenShareRoom::count());
        $this->assertSame(0, ScreenShareViewer::count());
    }

    // ----------------------------------------------------------------- signal

    public function test_signal_records_the_heartbeat_and_the_sharing_state(): void
    {
        $room = $this->room();
        $this->actingAs($this->admin());

        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true])->assertOk();
        $room->refresh();
        $this->assertNotNull($room->host_seen_at);
        $this->assertNotNull($since = $room->sharing_since);
        $this->assertTrue($room->isLive());

        $this->travel(5)->seconds();
        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true])->assertOk();
        $this->assertTrue($since->equalTo($room->fresh()->sharing_since), 'a running share keeps its start time');

        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => false])->assertOk();
        $this->assertNull($room->fresh()->sharing_since);
        $this->assertFalse($room->fresh()->isLive());
    }

    public function test_signal_lists_viewers_without_their_sdp_unless_an_answer_is_awaited(): void
    {
        $room = $this->room();
        $answered = $this->viewer($room, ['name' => 'Sam'], offer: 'offer-1', answer: 'answer-1', version: 3);
        $fresh = $this->viewer($room, ['name' => 'Alex']);

        $json = $this->actingAs($this->admin())
            ->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true])
            ->assertOk()
            ->assertJsonCount(2, 'viewers')
            ->json('viewers');

        $this->assertSame(
            ['id' => $answered->id, 'name' => 'Sam', 'offer_version' => 3, 'has_offer' => true, 'answer' => null],
            array_intersect_key($json[0], array_flip(['id', 'name', 'offer_version', 'has_offer', 'answer'])),
        );
        $this->assertFalse($json[1]['has_offer']);
        $this->assertStringNotContainsString('offer-1', json_encode($json));

        $this->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true, 'awaiting' => [$answered->id, $fresh->id]])
            ->assertJsonPath('viewers.0.answer', 'answer-1')
            ->assertJsonPath('viewers.1.answer', null);
    }

    public function test_reset_clears_every_handshake_so_each_viewer_gets_a_fresh_offer(): void
    {
        $room = $this->room();
        $viewer = $this->viewer($room, offer: 'old-offer', answer: 'old-answer', version: 2);

        $this->actingAs($this->admin())
            ->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => true, 'reset' => true])
            ->assertJsonPath('viewers.0.has_offer', false);

        $viewer->refresh();
        $this->assertNull($viewer->offer);
        $this->assertNull($viewer->answer);
        $this->assertSame(2, $viewer->offer_version, 'versions only ever grow');
    }

    public function test_signal_prunes_viewers_that_stopped_polling_and_hides_removed_ones(): void
    {
        $room = $this->room();
        $this->viewer($room, ['last_seen_at' => now()->subSeconds(config('screen-share.viewer_timeout') + 1)]);
        $removed = $this->viewer($room);
        $removed->forceFill(['removed_at' => now()])->save();
        $present = $this->viewer($room);

        $this->actingAs($this->admin())
            ->postJson("/admin/tools/screen-share/{$room->id}/signal", ['sharing' => false])
            ->assertJsonCount(1, 'viewers')
            ->assertJsonPath('viewers.0.id', $present->id);

        $this->assertSame(2, $room->viewers()->count(), 'only the stale viewer is deleted');
    }

    // ------------------------------------------------------------------ offer

    public function test_an_offer_is_stored_with_a_new_version_and_clears_the_old_answer(): void
    {
        $room = $this->room(['sharing_since' => now(), 'host_seen_at' => now()]);
        $viewer = $this->viewer($room, offer: 'old', answer: 'stale-answer', version: 4);

        $this->actingAs($this->admin())
            ->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}/offer", ['sdp' => self::SDP])
            ->assertOk()
            ->assertExactJson(['version' => 5]);

        $viewer->refresh();
        $this->assertSame(self::SDP, $viewer->offer);
        $this->assertNull($viewer->answer);
        $this->assertSame(5, $viewer->offer_version);
    }

    public function test_an_offer_is_refused_when_not_sharing_removed_oversized_or_for_another_rooms_viewer(): void
    {
        $room = $this->room(['sharing_since' => now(), 'host_seen_at' => now()]);
        $viewer = $this->viewer($room);
        $removed = $this->viewer($room);
        $removed->forceFill(['removed_at' => now()])->save();
        $elsewhere = $this->viewer($this->room(['sharing_since' => now()]));
        $this->actingAs($this->admin());

        $this->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$removed->id}/offer", ['sdp' => self::SDP])->assertNotFound();
        $this->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$elsewhere->id}/offer", ['sdp' => self::SDP])->assertNotFound();
        $this->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}/offer", [
            'sdp' => str_repeat('a', config('screen-share.max_sdp_bytes') + 1),
        ])->assertUnprocessable();

        $room->forceFill(['sharing_since' => null])->save();
        $this->postJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}/offer", ['sdp' => self::SDP])->assertStatus(409);

        $this->assertNull($viewer->fresh()->offer);
    }

    public function test_removing_a_viewer_marks_them_removed_and_drops_their_handshake(): void
    {
        $room = $this->room();
        $viewer = $this->viewer($room, offer: 'o', answer: 'a', version: 1);

        $this->actingAs($this->admin())
            ->deleteJson("/admin/tools/screen-share/{$room->id}/viewers/{$viewer->id}")
            ->assertNoContent();

        $viewer->refresh();
        $this->assertNotNull($viewer->removed_at);
        $this->assertNull($viewer->offer);
        $this->assertNull($viewer->answer);
    }

    public function test_the_tool_stays_off_the_public_tools_index_and_the_sitemap(): void
    {
        $room = $this->room();

        $this->assertArrayNotHasKey('screen-share', config('tools'));
        $this->get('/sitemap.xml')->assertOk()->assertDontSee('/party/')->assertDontSee($room->token);
    }

    // ---------------------------------------------------------------- helpers

    private function admin(): User
    {
        return $this->admin ??= User::factory()->create();
    }

    private function room(array $attributes = [], ?User $owner = null): ScreenShareRoom
    {
        $room = ScreenShareRoom::create(['user_id' => ($owner ?? $this->admin())->id, 'name' => $attributes['name'] ?? 'Room']);
        $room->forceFill(array_diff_key($attributes, ['name' => true]))->save();

        return $room;
    }

    private function viewer(ScreenShareRoom $room, array $attributes = [], ?string $offer = null, ?string $answer = null, int $version = 0): ScreenShareViewer
    {
        $viewer = $room->viewers()->create([
            'name' => $attributes['name'] ?? 'Friend',
            'key_hash' => ScreenShareViewer::hashKey('key'),
            'last_seen_at' => $attributes['last_seen_at'] ?? now(),
        ]);
        $viewer->forceFill(['offer' => $offer, 'answer' => $answer, 'offer_version' => $version])->save();

        return $viewer;
    }
}
