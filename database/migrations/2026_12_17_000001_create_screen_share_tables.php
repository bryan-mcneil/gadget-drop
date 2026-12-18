<?php

use Illuminate\Database\Migrations\Migration;
use Illuminate\Database\Schema\Blueprint;
use Illuminate\Support\Facades\Schema;

return new class extends Migration
{
    public function up(): void
    {
        Schema::create('screen_share_rooms', function (Blueprint $table) {
            $table->id();
            $table->foreignId('user_id')->constrained()->cascadeOnDelete();
            $table->string('name', 80);
            // The capability in the friends' link (/party/{token}). Rotating it kills every old link.
            $table->string('token', 64)->unique();
            // Set while the host's capture is running; null between sessions.
            $table->timestamp('sharing_since')->nullable();
            // Host-console heartbeat; a stale one reads as "host offline" to viewers.
            $table->timestamp('host_seen_at')->nullable();
            $table->timestamps();
        });

        Schema::create('screen_share_viewers', function (Blueprint $table) {
            $table->id();
            $table->foreignId('room_id')->constrained('screen_share_rooms')->cascadeOnDelete();
            $table->string('name', 40);
            // sha256 of the viewer's bearer key; the key itself is only ever held by that browser.
            $table->char('key_hash', 64);
            // Bumped on every offer the host posts, so both sides can tell a fresh handshake from a stale one.
            $table->unsignedInteger('offer_version')->default(0);
            $table->longText('offer')->nullable();
            $table->longText('answer')->nullable();
            $table->timestamp('removed_at')->nullable();
            $table->timestamp('last_seen_at');
            $table->timestamps();

            $table->index(['room_id', 'last_seen_at']);
        });
    }

    public function down(): void
    {
        Schema::dropIfExists('screen_share_viewers');
        Schema::dropIfExists('screen_share_rooms');
    }
};
