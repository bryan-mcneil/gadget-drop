<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Models\ScreenShareRoom;
use App\Services\ScreenShareIceServers;
use Illuminate\Http\RedirectResponse;
use Illuminate\Http\Request;
use Inertia\Inertia;
use Inertia\Response as InertiaResponse;

/**
 * Admin screen share: the room list and the host console pages. The console's live
 * handshake traffic goes through ScreenShareSignalController; friends watch at
 * /party/{token} (PartyController).
 */
class ScreenShareController extends Controller
{
    public function index(Request $request): InertiaResponse
    {
        $rooms = ScreenShareRoom::query()
            ->where('user_id', $request->user()->id)
            ->withCount('activeViewers')
            ->latest()
            ->get();

        return Inertia::render('Admin/Tools/ScreenShare/Index', [
            'rooms' => $rooms->map(fn (ScreenShareRoom $room) => [
                'id' => $room->id,
                'name' => $room->name,
                'url' => $room->partyUrl(),
                'live' => $room->isLive(),
                'viewers' => $room->active_viewers_count,
                'created_at' => $room->created_at?->toIso8601String(),
            ]),
        ]);
    }

    public function store(Request $request): RedirectResponse
    {
        $data = $request->validate(['name' => ['required', 'string', 'max:80']]);

        $room = ScreenShareRoom::create([
            'user_id' => $request->user()->id,
            'name' => trim($data['name']),
        ]);

        return redirect()->route('admin.tools.screen-share.show', $room);
    }

    public function show(Request $request, ScreenShareRoom $room, ScreenShareIceServers $iceServers): InertiaResponse
    {
        $this->authorizeRoom($request, $room);

        return Inertia::render('Admin/Tools/ScreenShare/Room', [
            'room' => [
                'id' => $room->id,
                'name' => $room->name,
                'url' => $room->partyUrl(),
            ],
            'iceServers' => $iceServers->get(),
            'maxViewers' => (int) config('screen-share.max_viewers'),
        ]);
    }

    /** New link: every copy of the old one stops working, and everyone in the room is dropped. */
    public function rotate(Request $request, ScreenShareRoom $room): RedirectResponse
    {
        $this->authorizeRoom($request, $room);

        $room->forceFill(['token' => ScreenShareRoom::newToken()])->save();
        $room->viewers()->delete();

        return back()->with('success', 'New link created. The old one no longer works.');
    }

    public function destroy(Request $request, ScreenShareRoom $room): RedirectResponse
    {
        $this->authorizeRoom($request, $room);

        $room->delete();

        return redirect()->route('admin.tools.screen-share.index')->with('success', 'Room deleted.');
    }

    private function authorizeRoom(Request $request, ScreenShareRoom $room): void
    {
        abort_unless($room->user_id === $request->user()->id, 404);
    }
}
