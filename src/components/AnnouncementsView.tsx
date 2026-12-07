import React, { useCallback, useEffect, useState } from 'react';
import {
  Megaphone,
  MessageSquare,
  Pin,
  PinOff,
  RefreshCw,
  Send,
  Share2,
  ThumbsDown,
  ThumbsUp,
  Trash2,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import {
  ROLE_LABELS,
  formatHarareTime,
  type AnnouncementItem,
  type AnnouncementPriority,
  type AnnouncementReactionType,
  type UserPublic,
} from '../shared/types';

interface AnnouncementsViewProps {
  currentUser: UserPublic;
  companyName: string;
  companyLogo?: string;
}

export const AnnouncementsView: React.FC<AnnouncementsViewProps> = ({
  currentUser,
  companyName,
  companyLogo,
}) => {
  const [items, setItems] = useState<AnnouncementItem[]>([]);
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<AnnouncementPriority>('NORMAL');
  const [pinned, setPinned] = useState(false);

  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
  const [expandedReplies, setExpandedReplies] = useState<Record<number, boolean>>({});
  const [shareFeedbackId, setShareFeedbackId] = useState<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [replyingId, setReplyingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canCreate =
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'FLEET_MANAGER' ||
    currentUser.role === 'SUPERVISOR';

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listAnnouncements();
      setItems(res.items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load announcements.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!canCreate) return;
    const cleanTitle = title.trim();
    const cleanBody = body.trim();
    if (cleanTitle.length < 3 || cleanBody.length < 3) {
      setError('Enter both a title and message (at least 3 characters each).');
      return;
    }

    setCreating(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createAnnouncement({
        title: cleanTitle,
        body: cleanBody,
        priority,
        pinned,
      });
      setTitle('');
      setBody('');
      setPriority('NORMAL');
      setPinned(false);
      setItems((prev) => {
        const next = [res.announcement, ...prev.filter((i) => i.id !== res.announcement.id)];
        return next.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.id - a.id);
      });
      setNotice(`Announcement "${res.announcement.title}" posted to ${companyName}.`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to publish announcement.');
    } finally {
      setCreating(false);
    }
  };

  const handleReact = async (item: AnnouncementItem, clicked: AnnouncementReactionType) => {
    const nextReaction: AnnouncementReactionType | null =
      item.my_reaction === clicked ? null : clicked;
    try {
      const res = await api.reactAnnouncement(item.id, nextReaction);
      setItems((prev) =>
        prev.map((a) =>
          a.id === item.id
            ? {
                ...a,
                like_count: res.like_count,
                dislike_count: res.dislike_count,
                my_reaction: res.my_reaction,
              }
            : a
        )
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update reaction.');
    }
  };

  const handleReplySubmit = async (e: React.FormEvent, itemId: number) => {
    e.preventDefault();
    const draft = (replyDrafts[itemId] || '').trim();
    if (!draft) return;

    setReplyingId(itemId);
    setError(null);
    try {
      const res = await api.replyAnnouncement(itemId, draft);
      setReplyDrafts((prev) => ({ ...prev, [itemId]: '' }));
      setExpandedReplies((prev) => ({ ...prev, [itemId]: true }));
      setItems((prev) =>
        prev.map((a) =>
          a.id === itemId
            ? {
                ...a,
                reply_count: a.reply_count + 1,
                replies: [...a.replies, res.reply],
              }
            : a
        )
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not post reply.');
    } finally {
      setReplyingId(null);
    }
  };

  const handleShare = async (item: AnnouncementItem) => {
    const shareText = `[${companyName} Notice] ${item.title}\n\n${item.body}\n\n— Posted by ${item.created_by_name} (${formatHarareTime(item.created_at)})`;
    try {
      if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
        await navigator.share({
          title: `${companyName}: ${item.title}`,
          text: shareText,
        });
      } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(shareText);
      }
      const res = await api.shareAnnouncement(item.id);
      setItems((prev) =>
        prev.map((a) => (a.id === item.id ? { ...a, share_count: res.share_count } : a))
      );
      setShareFeedbackId(item.id);
      window.setTimeout(() => {
        setShareFeedbackId((curr) => (curr === item.id ? null : curr));
      }, 2500);
    } catch (err) {
      // If user dismissed native share dialog, do not treat as fatal error
      if (err instanceof Error && err.name === 'AbortError') return;
      try {
        const res = await api.shareAnnouncement(item.id);
        setItems((prev) =>
          prev.map((a) => (a.id === item.id ? { ...a, share_count: res.share_count } : a))
        );
        setShareFeedbackId(item.id);
      } catch {
        // Ignore silent clipboard failure
      }
    }
  };

  const handleTogglePin = async (item: AnnouncementItem) => {
    try {
      const res = await api.toggleAnnouncementPin(item.id, !item.pinned);
      setItems((prev) =>
        prev
          .map((a) => (a.id === item.id ? res.announcement : a))
          .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.id - a.id)
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not update pin state.');
    }
  };

  const handleDelete = async (item: AnnouncementItem) => {
    try {
      await api.deleteAnnouncement(item.id);
      setItems((prev) => prev.filter((a) => a.id !== item.id));
      setNotice(`Removed announcement "${item.title}".`);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not delete announcement.');
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3 min-w-0">
          {companyLogo && (
            <img
              src={companyLogo}
              alt={`${companyName} logo`}
              referrerPolicy="no-referrer"
              className="h-11 w-11 rounded-xl border border-blue-200 bg-white object-contain p-1 shrink-0"
            />
          )}
          <div className="min-w-0">
            <h1 className="font-display text-2xl font-bold text-blue-950 flex items-center gap-2">
              <Megaphone className="h-6 w-6 text-cyan-600 shrink-0" aria-hidden="true" />
              <span className="truncate">Announcements &amp; Notices</span>
            </h1>
            <p className="mt-0.5 text-sm sm:text-base text-slate-600">
              Central organization notices for <strong className="text-blue-950">{companyName}</strong>.{' '}
              {canCreate
                ? 'Post updates, pin urgent bulletins, and engage with team replies.'
                : 'Read company updates and like, dislike, share, or reply below.'}
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={() => void load()}
          className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap self-start sm:self-auto"
        >
          <RefreshCw className={`h-4 w-4 text-cyan-600 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
          <span>Refresh Feed</span>
        </button>
      </div>

      {error && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800">
          {error}
        </div>
      )}

      {notice && (
        <div role="status" className="rounded-xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-medium text-emerald-800">
          {notice}
        </div>
      )}

      {/* Composer — Strictly ADMIN, FLEET_MANAGER, SUPERVISOR only */}
      {canCreate && (
        <form
          onSubmit={handleCreate}
          className="rounded-2xl border border-blue-200/80 bg-white p-5 sm:p-6 shadow-xs space-y-4"
        >
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-blue-100 pb-3">
            <div>
              <h2 className="font-display text-lg font-bold text-blue-950">Create New Announcement</h2>
              <p className="text-xs text-slate-500">
                Visible to every staff member and driver inside {companyName} only.
              </p>
            </div>
            <span className="text-xs text-slate-500">
              Posting as <strong className="text-blue-950">{currentUser.full_name}</strong> · {ROLE_LABELS[currentUser.role]}
            </span>
          </div>

          <div className="grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-2">
              <label
                htmlFor="announcement-title"
                className="block text-sm font-semibold text-blue-950 mb-1"
              >
                Notice Title
              </label>
              <input
                id="announcement-title"
                type="text"
                maxLength={180}
                required
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. Updated Weekend Dispatch & Yard Lockup Schedule"
                className="w-full rounded-xl border border-blue-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="announcement-priority"
                className="block text-sm font-semibold text-blue-950 mb-1"
              >
                Priority Level
              </label>
              <select
                id="announcement-priority"
                value={priority}
                onChange={(e) => setPriority(e.target.value as AnnouncementPriority)}
                className="w-full rounded-xl border border-blue-200 bg-white px-3 py-2.5 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none"
              >
                <option value="NORMAL">Normal Notice</option>
                <option value="IMPORTANT">Important Update</option>
                <option value="URGENT">Urgent Alert</option>
              </select>
            </div>
          </div>

          <div>
            <label
              htmlFor="announcement-body"
              className="block text-sm font-semibold text-blue-950 mb-1"
            >
              Announcement Message
            </label>
            <textarea
              id="announcement-body"
              rows={4}
              maxLength={5000}
              required
              value={body}
              onChange={(e) => setBody(e.target.value)}
              placeholder="Write the full announcement, operational directive, or safety briefing for your organization..."
              className="w-full rounded-xl border border-blue-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3">
            <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-medium text-blue-950">
              <input
                type="checkbox"
                checked={pinned}
                onChange={(e) => setPinned(e.target.checked)}
                className="h-4 w-4 rounded border-blue-300 accent-cyan-600"
              />
              <Pin className="h-4 w-4 text-cyan-700" aria-hidden="true" />
              <span>Pin to top of organization feed</span>
            </label>

            <button
              type="submit"
              disabled={creating}
              className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-2 rounded-xl px-5 text-sm font-semibold disabled:opacity-60"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              <span>{creating ? 'Publishing...' : 'Publish Notice'}</span>
            </button>
          </div>
        </form>
      )}

      {/* Feed */}
      {loading && items.length === 0 ? (
        <div className="rounded-2xl border border-blue-200/80 bg-white p-8 text-center text-sm text-slate-500">
          Loading organization announcements...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-blue-200/80 bg-white p-10 text-center">
          <Megaphone className="mx-auto h-10 w-10 text-cyan-500" aria-hidden="true" />
          <h2 className="mt-3 text-lg font-semibold text-blue-950">No announcements posted yet</h2>
          <p className="mt-1 text-sm text-slate-600">
            {canCreate
              ? 'Publish your first organization-wide notice above.'
              : 'Company announcements and notices from management will appear here.'}
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {items.map((item) => {
            const canDelete =
              canCreate &&
              (currentUser.role === 'ADMIN' || item.created_by_user_id === currentUser.id);
            const isRepliesOpen = expandedReplies[item.id] ?? true;

            return (
              <article
                key={item.id}
                className={`rounded-2xl border p-5 sm:p-6 shadow-xs space-y-4 ${
                  item.priority === 'URGENT'
                    ? 'border-red-300 bg-red-50/25'
                    : item.pinned
                      ? 'border-cyan-300 bg-cyan-50/20'
                      : 'border-blue-200/80 bg-white'
                }`}
              >
                {/* Header & Metadata */}
                <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                  <div className="space-y-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                      {item.pinned && (
                        <>
                          <span className="inline-flex items-center gap-1 font-bold text-cyan-800">
                            <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                            PINNED
                          </span>
                          <span className="text-slate-400">·</span>
                        </>
                      )}
                      {item.priority !== 'NORMAL' && (
                        <>
                          <span
                            className={`font-bold uppercase tracking-wide ${
                              item.priority === 'URGENT' ? 'text-red-700' : 'text-amber-700'
                            }`}
                          >
                            {item.priority}
                          </span>
                          <span className="text-slate-400">·</span>
                        </>
                      )}
                      <span className="font-semibold text-blue-950">{item.created_by_name}</span>
                      <span className="text-slate-400">·</span>
                      <span className="text-slate-600">{ROLE_LABELS[item.created_by_role]}</span>
                      <span className="text-slate-400">·</span>
                      <span className="font-mono tabular-nums text-slate-500">
                        {formatHarareTime(item.created_at)}
                      </span>
                    </div>

                    <h2 className="font-display text-lg sm:text-xl font-bold text-blue-950">
                      {item.title}
                    </h2>
                  </div>

                  {canCreate && (
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => void handleTogglePin(item)}
                        title={item.pinned ? 'Unpin notice' : 'Pin notice to top'}
                        className="inline-flex h-9 items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 text-xs font-semibold text-blue-900 hover:bg-blue-50"
                      >
                        {item.pinned ? (
                          <PinOff className="h-3.5 w-3.5" aria-hidden="true" />
                        ) : (
                          <Pin className="h-3.5 w-3.5" aria-hidden="true" />
                        )}
                        <span>{item.pinned ? 'Unpin' : 'Pin'}</span>
                      </button>
                      {canDelete && (
                        <button
                          type="button"
                          onClick={() => void handleDelete(item)}
                          title="Delete announcement"
                          aria-label={`Delete ${item.title}`}
                          className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-50"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {/* Body */}
                <div className="text-sm sm:text-base text-slate-800 whitespace-pre-wrap leading-relaxed">
                  {item.body}
                </div>

                {/* Social Action Bar (Like / Dislike / Reply / Share for ALL tenant users) */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-y border-blue-100 py-2.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleReact(item, 'LIKE')}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors ${
                        item.my_reaction === 'LIKE'
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-blue-200 bg-white text-slate-700 hover:bg-blue-50'
                      }`}
                    >
                      <ThumbsUp className="h-4 w-4" aria-hidden="true" />
                      <span>Like</span>
                      <span className="font-mono tabular-nums">{item.like_count}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleReact(item, 'DISLIKE')}
                      className={`inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border px-3 text-xs font-semibold transition-colors ${
                        item.my_reaction === 'DISLIKE'
                          ? 'border-red-600 bg-red-600 text-white'
                          : 'border-blue-200 bg-white text-slate-700 hover:bg-red-50'
                      }`}
                    >
                      <ThumbsDown className="h-4 w-4" aria-hidden="true" />
                      <span>Dislike</span>
                      <span className="font-mono tabular-nums">{item.dislike_count}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() =>
                        setExpandedReplies((prev) => ({
                          ...prev,
                          [item.id]: !(prev[item.id] ?? true),
                        }))
                      }
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-blue-50"
                    >
                      <MessageSquare className="h-4 w-4 text-cyan-600" aria-hidden="true" />
                      <span>Replies</span>
                      <span className="font-mono tabular-nums">{item.reply_count}</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => void handleShare(item)}
                      className="inline-flex min-h-[38px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-cyan-50"
                    >
                      <Share2 className="h-4 w-4 text-cyan-600" aria-hidden="true" />
                      <span>Share</span>
                      <span className="font-mono tabular-nums">{item.share_count}</span>
                    </button>
                  </div>

                  {shareFeedbackId === item.id && (
                    <span className="text-xs font-semibold text-emerald-700">
                      Notice shared / copied to clipboard
                    </span>
                  )}
                </div>

                {/* Threaded Replies + Reply Composer (ALL users including DRIVER) */}
                {isRepliesOpen && (
                  <div className="space-y-3">
                    {item.replies.length > 0 && (
                      <div className="space-y-2">
                        {item.replies.map((reply) => (
                          <div
                            key={reply.id}
                            className="rounded-xl bg-slate-50/90 px-3.5 py-2.5 text-sm"
                          >
                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                              <span className="font-semibold text-blue-950">{reply.author_name}</span>
                              <span className="text-slate-400">·</span>
                              <span className="text-slate-600">{ROLE_LABELS[reply.author_role]}</span>
                              <span className="text-slate-400">·</span>
                              <span className="font-mono tabular-nums text-slate-500">
                                {formatHarareTime(reply.created_at)}
                              </span>
                            </div>
                            <p className="mt-1 text-slate-800 whitespace-pre-wrap">{reply.body}</p>
                          </div>
                        ))}
                      </div>
                    )}

                    <form
                      onSubmit={(e) => void handleReplySubmit(e, item.id)}
                      className="flex flex-col gap-2 sm:flex-row sm:items-center"
                    >
                      <input
                        type="text"
                        maxLength={2000}
                        value={replyDrafts[item.id] || ''}
                        onChange={(e) =>
                          setReplyDrafts((prev) => ({ ...prev, [item.id]: e.target.value }))
                        }
                        placeholder="Write a reply to this announcement..."
                        aria-label={`Reply to ${item.title}`}
                        className="flex-1 rounded-xl border border-blue-200 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
                      />
                      <button
                        type="submit"
                        disabled={replyingId === item.id || !(replyDrafts[item.id] || '').trim()}
                        className="cyan-glow-outline inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-blue-200 bg-white px-4 text-xs font-semibold text-blue-900 disabled:opacity-50 whitespace-nowrap"
                      >
                        <Send className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                        <span>{replyingId === item.id ? 'Posting...' : 'Reply'}</span>
                      </button>
                    </form>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
};
