<?php

namespace App\Http\Controllers;

use App\Models\ScreenShareRoom;
use Illuminate\Http\Response;

/**
 * The page a friend opens from the host's link (/party/{token}). A standalone Blade
 * page, deliberately outside the public layout: no ads, nav, or consent banner, just
 * the player. All its live traffic goes to Api\PartyController.
 */
class PartyController extends Controller
{
    public function show(ScreenShareRoom $room): Response
    {
        return response()
            ->view('screen-share.party', [
                'room' => $room,
                'hostName' => $room->hostFirstName(),
                'maxViewers' => (int) config('screen-share.max_viewers'),
                'apiBase' => url('/api/party/'.$room->token),
            ])
            ->withHeaders([
                // The token is the room's only lock: keep it out of every cache and Referer.
                'Cache-Control' => 'no-store, private',
                'Referrer-Policy' => 'no-referrer',
            ]);
    }
}
