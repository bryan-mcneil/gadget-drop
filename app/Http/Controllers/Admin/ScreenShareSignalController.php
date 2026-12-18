<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use App\Models\ScreenShareRoom;
use App\Models\ScreenShareViewer;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;

/**
 * The host console's side of the WebRTC handshake. The console polls signal() to
 * keep its heartbeat fresh and learn who is in the room, posts one offer per viewer,
 * and reads each viewer's answer back on a later poll. Shared hosting has no
 * websockets and no long-running workers, so short polls are the transport.
 */
class ScreenShareSignalController extends Controller
{
    public function signal(Request $request, ScreenShareRoom $room): JsonResponse
    {
        $this->authorizeRoom($request, $room);

        $data = $request->validate([
            'sharing' => ['required', 'boolean'],
            'reset' => ['sometimes', 'boolean'],
            // Viewers the console holds an unanswered offer for: only their answers are sent back.
            'awaiting' => ['sometimes', 'array', 'max:100'],
            'awaiting.*' => ['integer'],
        ]);

        $sharing = (bool) $data['sharing'];

        $room->forceFill([
            'host_seen_at' => now(),
            'sharing_since' => $sharing ? ($room->sharing_since ?? now()) : null,
        ])->save();

        // A capture starting or stopping invalidates every handshake: each viewer then
        // gets a fresh offer for the new capture (or waits for the next one).
        if ($request->boolean('reset')) {
            $room->viewers()->update(['offer' => null, 'answer' => null]);
        }

        $room->pruneStaleViewers();

        $viewers = $room->viewers()
            ->whereNull('removed_at')
            ->orderBy('id')
            ->select(['id', 'name', 'offer_version', 'created_at', 'last_seen_at'])
            ->selectRaw('(offer IS NOT NULL) as has_offer')
            ->get();

        $awaiting = array_map('intval', $data['awaiting'] ?? []);
        $answers = $awaiting === [] ? collect() : $room->viewers()
            ->whereIn('id', $awaiting)
            ->whereNotNull('answer')
            ->pluck('answer', 'id');

        return response()->json([
            'viewers' => $viewers->map(fn (ScreenShareViewer $viewer) => [
                'id' => $viewer->id,
                'name' => $viewer->name,
                'offer_version' => $viewer->offer_version,
                'has_offer' => (bool) $viewer->has_offer,
                'answer' => $answers->get($viewer->id),
                'joined_at' => $viewer->created_at?->toIso8601String(),
            ])->values(),
        ]);
    }

    public function offer(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): JsonResponse
    {
        $this->authorizeRoom($request, $room);
        abort_if($viewer->isRemoved(), 404);
        abort_if($room->sharing_since === null, 409, 'The room is not sharing.');

        $data = $request->validate([
            'sdp' => ['required', 'string', 'max:'.(int) config('screen-share.max_sdp_bytes')],
        ]);

        $viewer->forceFill([
            'offer' => $data['sdp'],
            'answer' => null,
            'offer_version' => $viewer->offer_version + 1,
        ])->save();

        return response()->json(['version' => $viewer->offer_version]);
    }

    /** Drop a viewer's connection. Their page says so and stops; a new link keeps them out for good. */
    public function remove(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): Response
    {
        $this->authorizeRoom($request, $room);

        $viewer->forceFill(['removed_at' => now(), 'offer' => null, 'answer' => null])->save();

        return response()->noContent();
    }

    private function authorizeRoom(Request $request, ScreenShareRoom $room): void
    {
        abort_unless($room->user_id === $request->user()->id, 404);
    }
}
