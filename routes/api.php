<?php

use App\Http\Controllers\Api\PartyController;
use App\Http\Controllers\Api\ReviewedProductsController;
use App\Http\Middleware\NoIndex;
use Illuminate\Support\Facades\Route;

Route::middleware('api.key')->group(function () {
    Route::get('/reviewed-products', [ReviewedProductsController::class, 'index']);
});

// Watch-party viewer handshake (see App\Http\Controllers\Api\PartyController). Here
// rather than in web.php so the polls run without sessions, cookies or CSRF: each
// viewer authenticates with its own bearer key, not a cookie.
Route::prefix('party/{room:token}')
    ->middleware(['throttle:party', NoIndex::class])
    ->scopeBindings()
    ->name('party.')
    ->group(function () {
        Route::post('join', [PartyController::class, 'join'])->middleware('throttle:party-join')->name('join');
        Route::post('viewers/{viewer}/poll', [PartyController::class, 'poll'])->name('poll');
        Route::post('viewers/{viewer}/answer', [PartyController::class, 'answer'])->name('answer');
        Route::post('viewers/{viewer}/reconnect', [PartyController::class, 'reconnect'])->name('reconnect');
        Route::post('viewers/{viewer}/leave', [PartyController::class, 'leave'])->name('leave');
    });
