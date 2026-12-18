<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Support\Str;

/**
 * One friend's seat in a room, and the mailbox for their WebRTC handshake: the host
 * posts an offer (bumping offer_version), the viewer posts the answer for that version.
 */
class ScreenShareViewer extends Model
{
    protected $fillable = ['name', 'key_hash', 'last_seen_at'];

    protected $casts = [
        'offer_version' => 'integer',
        'removed_at' => 'datetime',
        'last_seen_at' => 'datetime',
    ];

    protected $hidden = ['key_hash', 'offer', 'answer'];

    public function room(): BelongsTo
    {
        return $this->belongsTo(ScreenShareRoom::class, 'room_id');
    }

    /**
     * A new bearer key for a viewer. Returned once to the joining browser; only its
     * hash is stored.
     *
     * @return array{0: string, 1: string} [key, hash]
     */
    public static function newKey(): array
    {
        $key = Str::random(40);

        return [$key, self::hashKey($key)];
    }

    public static function hashKey(string $key): string
    {
        return hash('sha256', $key);
    }

    public function matchesKey(?string $key): bool
    {
        return is_string($key) && $key !== '' && hash_equals($this->key_hash, self::hashKey($key));
    }

    public function isRemoved(): bool
    {
        return $this->removed_at !== null;
    }

    /** Clear the handshake so the host console sends this viewer a fresh offer. */
    public function resetHandshake(): void
    {
        $this->forceFill(['offer' => null, 'answer' => null])->save();
    }
}
