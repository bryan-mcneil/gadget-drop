<?php

namespace Tests\Feature\Admin;

use App\Models\User;
use Illuminate\Foundation\Testing\RefreshDatabase;
use Inertia\Testing\AssertableInertia as Assert;
use Tests\TestCase;

/**
 * The admin file downloader's page. Its server-side fetches go through the HLS
 * downloader's proxy, which HlsDownloaderTest covers, upstream file name included.
 */
class FileDownloaderTest extends TestCase
{
    use RefreshDatabase;

    private const PAGE = '/admin/tools/file-downloader';

    public function test_the_page_requires_login(): void
    {
        $this->get(self::PAGE)->assertRedirect('/login');
    }

    public function test_the_page_renders_for_the_admin_and_is_kept_out_of_search(): void
    {
        $this->actingAs(User::factory()->create())
            ->get(self::PAGE)
            ->assertOk()
            ->assertHeader('X-Robots-Tag', 'noindex, nofollow')
            ->assertInertia(fn (Assert $page) => $page->component('Admin/Tools/FileDownloader'));
    }

    public function test_the_tool_stays_off_the_public_tools_index_and_the_sitemap(): void
    {
        $this->assertArrayNotHasKey('file-downloader', config('tools'));
        $this->get('/tools')->assertOk()->assertDontSee('file-downloader');
        $this->get('/sitemap.xml')->assertOk()->assertDontSee('file-downloader');
    }
}
