import AuthenticatedLayout from '@/Layouts/AuthenticatedLayout';
import { Head, Link, router, useForm, usePage } from '@inertiajs/react';
import { useState } from 'react';

// Watch-party rooms. A room is a link you send friends once and reuse every time you
// share: they can open it early and the picture starts by itself when you start.
export default function ScreenShareIndex({ rooms }) {
    const { flash } = usePage().props;
    const form = useForm({ name: '' });
    const [copied, setCopied] = useState(null);

    function submit(event) {
        event.preventDefault();
        form.post(route('admin.tools.screen-share.store'));
    }

    function copy(room) {
        navigator.clipboard?.writeText(room.url).then(() => {
            setCopied(room.id);
            setTimeout(() => setCopied((id) => (id === room.id ? null : id)), 2000);
        });
    }

    function destroy(room) {
        if (confirm(`Delete "${room.name}"? Its link stops working for everyone.`)) {
            router.delete(route('admin.tools.screen-share.destroy', room.id));
        }
    }

    return (
        <AuthenticatedLayout header={<h2 className="text-xl font-semibold text-gray-800">Screen Share</h2>}>
            <Head title="Screen Share" />

            <div className="py-8 px-4 max-w-3xl mx-auto space-y-6">
                {flash?.success && (
                    <div className="bg-green-50 border border-green-200 text-green-700 px-4 py-3 rounded-lg text-sm">
                        {flash.success}
                    </div>
                )}

                <form onSubmit={submit} className="bg-white border border-gray-200 rounded-xl p-6 space-y-3">
                    <div>
                        <h3 className="font-semibold text-gray-800">New watch party</h3>
                        <p className="text-sm text-gray-500 mt-0.5">
                            Share a tab, window, or your whole screen, with sound, to friends who have the link. Video goes straight from
                            your browser to theirs, never through the server.
                        </p>
                    </div>
                    <div className="flex flex-col gap-3 sm:flex-row">
                        <input
                            type="text"
                            value={form.data.name}
                            onChange={(e) => form.setData('name', e.target.value)}
                            maxLength={80}
                            placeholder="Room name, e.g. Movie night"
                            aria-label="Room name"
                            className="min-w-0 flex-1 text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-indigo-400"
                        />
                        <button
                            type="submit"
                            disabled={form.processing}
                            className="rounded-lg bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:opacity-50">
                            Create room
                        </button>
                    </div>
                    {form.errors.name && <p className="text-sm text-red-600">{form.errors.name}</p>}
                </form>

                {rooms.length === 0 ? (
                    <p className="text-sm text-gray-500 text-center py-6">
                        No rooms yet. Create one above, then send its link to your friends.
                    </p>
                ) : (
                    <ul className="bg-white border border-gray-200 rounded-xl divide-y divide-gray-100">
                        {rooms.map((room) => (
                            <li key={room.id} className="px-6 py-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                                <div className="min-w-0 flex-1">
                                    <p className="flex items-center gap-2 font-medium text-gray-900">
                                        <span className="truncate">{room.name}</span>
                                        {room.live && (
                                            <span className="shrink-0 rounded-full bg-red-50 px-2 py-0.5 text-xs font-semibold text-red-700">
                                                Live
                                            </span>
                                        )}
                                    </p>
                                    <p className="text-xs text-gray-500 mt-0.5">
                                        {room.viewers > 0 ? `${room.viewers} in the room · ` : ''}
                                        Created {new Date(room.created_at).toLocaleDateString()}
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => copy(room)}
                                    className="text-xs font-semibold text-gray-600 hover:text-gray-900">
                                    {copied === room.id ? 'Copied' : 'Copy link'}
                                </button>
                                <button
                                    type="button"
                                    onClick={() => destroy(room)}
                                    className="text-xs font-semibold text-red-600 hover:text-red-800">
                                    Delete
                                </button>
                                <Link
                                    href={route('admin.tools.screen-share.show', room.id)}
                                    className="rounded-lg bg-indigo-600 px-4 py-2 text-xs font-semibold text-white hover:bg-indigo-700">
                                    Open
                                </Link>
                            </li>
                        ))}
                    </ul>
                )}
            </div>
        </AuthenticatedLayout>
    );
}
