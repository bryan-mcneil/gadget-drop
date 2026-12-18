<?php

namespace App\Http\Controllers\Api;

use App\Http\Controllers\Controller;
use App\Models\ScreenShareRoom;
use App\Models\ScreenShareViewer;
use App\Services\ScreenShareIceServers;
use Illuminate\Http\JsonResponse;
use Illuminate\Http\Request;
use Illuminate\Http\Response;
use Illuminate\Validation\ValidationException;

/**
 * The viewer's side of the watch-party handshake (routes/api.php: stateless, so the
 * polls never touch the sessions table). Each viewer authenticates with the bearer
 * key it got from join(), sent as X-Viewer-Key; a wrong key and a missing viewer
 * both answer 404, so the API never confirms which viewer ids exist.
 */
class PartyController extends Controller
{
    public function join(Request $request, ScreenShareRoom $room, ScreenShareIceServers $iceServers): JsonResponse
    {
        $data = $request->validate(['name' => ['required', 'string', 'max:40']]);

        // Control and format characters (bidi overrides, zero-widths) out; the name is shown to the host.
        $name = trim((string) preg_replace('/\p{C}+/u', '', $data['name']));

        if ($name === '') {
            throw ValidationException::withMessages(['name' => 'Enter a name.']);
        }

        $room->pruneStaleViewers();

        if ($room->activeViewers()->count() >= (int) config('screen-share.max_viewers')) {
            return response()->json(['message' => 'This watch party is full.'], 409);
        }

        [$key, $hash] = ScreenShareViewer::newKey();

        $viewer = $room->viewers()->create([
            'name' => $name,
            'key_hash' => $hash,
            'last_seen_at' => now(),
        ]);

        return response()->json([
            'viewer' => $viewer->id,
            'key' => $key,
            'ice_servers' => $iceServers->get(),
        ], 201);
    }

    /**
     * Heartbeat + mailbox check. The offer SDP is only sent when it is newer than the
     * version the viewer already answered, so a connected viewer's polls stay tiny.
     */
    public function poll(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): JsonResponse
    {
        $this->authenticate($request, $viewer);

        if ($viewer->isRemoved()) {
            return response()->json(['status' => 'removed']);
        }

        $viewer->forceFill(['last_seen_at' => now()])->save();

        $live = $room->isLive();
        $known = (int) $request->input('version', 0);

        $payload = [
            'status' => $live ? 'live' : 'waiting',
            'host_online' => $room->hostOnline(),
            'viewers' => $room->activeViewers()->count(),
            'offer_version' => $viewer->offer_version,
            'has_offer' => $live && $viewer->offer !== null,
        ];

        if ($live && $viewer->offer !== null && $viewer->offer_version > $known) {
            $payload['offer'] = $viewer->offer;
        }

        return response()->json($payload);
    }

    public function answer(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): Response|JsonResponse
    {
        $this->authenticate($request, $viewer);
        abort_if($viewer->isRemoved(), 404);

        $data = $request->validate([
            'version' => ['required', 'integer'],
            'sdp' => ['required', 'string', 'max:'.(int) config('screen-share.max_sdp_bytes')],
        ]);

        // An answer to an offer the host has since replaced would only confuse the console.
        if ($viewer->offer === null || (int) $data['version'] !== $viewer->offer_version) {
            return response()->json(['message' => 'That offer is no longer current.'], 409);
        }

        $viewer->forceFill(['answer' => $data['sdp'], 'last_seen_at' => now()])->save();

        return response()->noContent();
    }

    /** The viewer's connection failed: clear the handshake so the host console sends a fresh offer. */
    public function reconnect(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): Response
    {
        $this->authenticate($request, $viewer);
        abort_if($viewer->isRemoved(), 404);

        $viewer->resetHandshake();

        return response()->noContent();
    }

    public function leave(Request $request, ScreenShareRoom $room, ScreenShareViewer $viewer): Response
    {
        $this->authenticate($request, $viewer);

        $viewer->delete();

        return response()->noContent();
    }

    private function authenticate(Request $request, ScreenShareViewer $viewer): void
    {
        abort_unless($viewer->matchesKey($request->header('X-Viewer-Key')), 404);
    }
}
