<?php

namespace App\Models;

use Illuminate\Database\Eloquent\Model;
use Illuminate\Database\Eloquent\Relations\BelongsTo;
use Illuminate\Database\Eloquent\Relations\HasMany;
use Illuminate\Support\Str;

/**
 * A reusable watch-party room: one link the host sends to friends once. The room is
 * "live" while the host console reports an active capture (sharing_since) and keeps
 * its heartbeat (host_seen_at) fresh; between sessions the link shows a waiting room.
 */
class ScreenShareRoom extends Model
{
    // token, sharing_since and host_seen_at are server-set, never mass-assigned.
    protected $fillable = ['user_id', 'name'];

    protected $casts = [
        'user_id' => 'integer',
        'sharing_since' => 'datetime',
        'host_seen_at' => 'datetime',
    ];

    protected $hidden = ['token'];

    protected static function booted(): void
    {
        static::creating(function (ScreenShareRoom $room): void {
            if (empty($room->token)) {
                $room->token = self::newToken();
            }
        });
    }

    /** 32 alphanumerics, ~190 bits: the link is the only thing guarding the room. */
    public static function newToken(): string
    {
        return Str::random(32);
    }

    public function user(): BelongsTo
    {
        return $this->belongsTo(User::class);
    }

    public function viewers(): HasMany
    {
        return $this->hasMany(ScreenShareViewer::class, 'room_id');
    }

    /** Viewers still polling and not removed by the host. */
    public function activeViewers(): HasMany
    {
        return $this->viewers()
            ->whereNull('removed_at')
            ->where('last_seen_at', '>=', now()->subSeconds((int) config('screen-share.viewer_timeout')));
    }

    public function isLive(): bool
    {
        return $this->sharing_since !== null && $this->hostOnline();
    }

    public function hostOnline(): bool
    {
        return $this->host_seen_at !== null
            && $this->host_seen_at->gte(now()->subSeconds((int) config('screen-share.host_timeout')));
    }

    /** Drop viewers that stopped polling (closed the tab, lost the network). */
    public function pruneStaleViewers(): void
    {
        $this->viewers()
            ->where('last_seen_at', '<', now()->subSeconds((int) config('screen-share.viewer_timeout')))
            ->delete();
    }

    public function partyUrl(): string
    {
        return route('party.show', $this->token);
    }

    /** First name only: the public page never shows more of the host than that. */
    public function hostFirstName(): string
    {
        return Str::before(trim((string) $this->user?->name), ' ') ?: 'The host';
    }
}
