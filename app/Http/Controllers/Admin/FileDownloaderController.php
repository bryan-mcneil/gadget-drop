<?php

namespace App\Http\Controllers\Admin;

use App\Http\Controllers\Controller;
use Inertia\Inertia;
use Inertia\Response as InertiaResponse;

/**
 * Admin-only downloader for large single files served in byte ranges (206 Partial
 * Content). The browser does the work (resources/js/lib/file-download.js) and falls back
 * to the HLS downloader's proxy, HlsDownloaderController::proxy, with all its guards.
 */
class FileDownloaderController extends Controller
{
    public function index(): InertiaResponse
    {
        return Inertia::render('Admin/Tools/FileDownloader');
    }
}
