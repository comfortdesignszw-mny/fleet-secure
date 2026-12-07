import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AtSign,
  ImagePlus,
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
  X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { compressAnnouncementPhoto } from '../lib/imageCompression';
import {
  ROLE_LABELS,
  formatHarareTime,
  type AnnouncementItem,
  type AnnouncementPriority,
  type AnnouncementReactionType,
  type MentionableUser,
  type UserPublic,
} from '../shared/types';

interface AnnouncementsViewProps {
  currentUser: UserPublic;
  companyName: string;
  companyLogo?: string;
}

const MAX_PHOTOS = 4;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function renderTextWithMentions(
  text: string,
  users: MentionableUser[]
): React.ReactNode {
  if (!text.includes('@') || users.length === 0) return text;
  const tokens = Array.from(
    new Set(
      users
        .flatMap((u) => [`@${u.username}`, `@${u.full_name}`])
        .filter((t) => t.length > 1)
    )
  ).sort((a, b) => b.length - a.length);

  if (tokens.length === 0) return text;
  const pattern = new RegExp(`(${tokens.map(escapeRegex).join('|')})`, 'gi');
  const parts = text.split(pattern);

  return parts.map((part, idx) => {
    if (part.startsWith('@') && tokens.some((t) => t.toLowerCase() === part.toLowerCase())) {
      return (
        <span
          key={idx}
          className="rounded bg-cyan-100/80 px-1 py-0.5 font-semibold text-blue-900"
        >
          {part}
        </span>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

function detectActiveAtQuery(text: string, cursorPos: number): {
  active: boolean;
  startIndex: number;
  query: string;
} {
  const before = text.slice(0, cursorPos);
  const match = before.match(/(?:^|\s)@([^\s@]*)$/);
  if (!match) {
    return { active: false, startIndex: -1, query: '' };
  }
  const atIndex = before.lastIndexOf('@');
  return {
    active: true,
    startIndex: atIndex,
    query: match[1].toLowerCase(),
  };
}

export const AnnouncementsView: React.FC<AnnouncementsViewProps> = ({
  currentUser,
  companyName,
  companyLogo,
}) => {
  const [items, setItems] = useState<AnnouncementItem[]>([]);
  const [mentionableUsers, setMentionableUsers] = useState<MentionableUser[]>([]);

  // Composer state
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [priority, setPriority] = useState<AnnouncementPriority>('NORMAL');
  const [pinned, setPinned] = useState(false);
  const [attachedPhotos, setAttachedPhotos] = useState<string[]>([]);
  const [compressingPhoto, setCompressingPhoto] = useState(false);
  const [taggedUserIds, setTaggedUserIds] = useState<number[]>([]);
  const [composerMentionQuery, setComposerMentionQuery] = useState<string | null>(null);
  const [composerAtStart, setComposerAtStart] = useState<number | null>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);

  // Feed / Reply state
  const [replyDrafts, setReplyDrafts] = useState<Record<number, string>>({});
  const [replyTaggedIds, setReplyTaggedIds] = useState<Record<number, number[]>>({});
  const [replyMentionPicker, setReplyMentionPicker] = useState<{
    announcementId: number;
    query: string;
    atStart: number | null;
  } | null>(null);
  const [expandedReplies, setExpandedReplies] = useState<Record<number, boolean>>({});
  const [shareFeedbackId, setShareFeedbackId] = useState<number | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const [loading, setLoading] = useState(true);
  const [creating, setCreating] = useState(false);
  const [replyingId, setReplyingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const canCreate =
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'FLEET_MANAGER' ||
    currentUser.role === 'SUPERVISOR';

  const userById = useMemo(
    () => new Map(mentionableUsers.map((u) => [u.id, u])),
    [mentionableUsers]
  );

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [feedRes, usersRes] = await Promise.all([
        api.listAnnouncements(),
        api.listMentionableUsers(),
      ]);
      setItems(feedRes.items);
      setMentionableUsers(usersRes.items);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load announcements.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const filterMentionSuggestions = useCallback(
    (query: string) => {
      const q = query.trim().toLowerCase();
      return mentionableUsers
        .filter((u) => {
          if (!q) return true;
          return (
            u.full_name.toLowerCase().includes(q) ||
            u.username.toLowerCase().includes(q)
          );
        })
        .slice(0, 8);
    },
    [mentionableUsers]
  );

  const handlePhotoSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    const remainingSlots = MAX_PHOTOS - attachedPhotos.length;
    if (remainingSlots <= 0) {
      setError(`You can attach up to ${MAX_PHOTOS} photos per announcement.`);
      return;
    }

    setCompressingPhoto(true);
    setError(null);
    try {
      const toProcess = files.slice(0, remainingSlots);
      const compressedList: string[] = [];
      for (const file of toProcess) {
        const dataUrl = await compressAnnouncementPhoto(file);
        compressedList.push(dataUrl);
      }
      setAttachedPhotos((prev) => [...prev, ...compressedList].slice(0, MAX_PHOTOS));
      if (files.length > remainingSlots) {
        setNotice(`Attached first ${remainingSlots} photo(s); maximum ${MAX_PHOTOS} per notice.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not process selected photo.');
    } finally {
      setCompressingPhoto(false);
    }
  };

  const handleBodyChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const nextVal = e.target.value;
    const cursor = e.target.selectionStart ?? nextVal.length;
    setBody(nextVal);
    const detected = detectActiveAtQuery(nextVal, cursor);
    if (detected.active) {
      setComposerMentionQuery(detected.query);
      setComposerAtStart(detected.startIndex);
    } else {
      setComposerMentionQuery(null);
      setComposerAtStart(null);
    }
  };

  const insertComposerMention = (target: MentionableUser) => {
    const mentionText = `@${target.username} `;
    if (composerAtStart !== null && bodyTextareaRef.current) {
      const cursor = bodyTextareaRef.current.selectionStart ?? body.length;
      const before = body.slice(0, composerAtStart);
      const after = body.slice(cursor);
      setBody(`${before}${mentionText}${after}`);
    } else {
      const separator = body && !/\s$/.test(body) ? ' ' : '';
      setBody(`${body}${separator}${mentionText}`);
    }
    setTaggedUserIds((prev) => (prev.includes(target.id) ? prev : [...prev, target.id]));
    setComposerMentionQuery(null);
    setComposerAtStart(null);
    window.setTimeout(() => bodyTextareaRef.current?.focus(), 0);
  };

  const handleReplyDraftChange = (
    announcementId: number,
    e: React.ChangeEvent<HTMLInputElement>
  ) => {
    const nextVal = e.target.value;
    const cursor = e.target.selectionStart ?? nextVal.length;
    setReplyDrafts((prev) => ({ ...prev, [announcementId]: nextVal }));
    const detected = detectActiveAtQuery(nextVal, cursor);
    if (detected.active) {
      setReplyMentionPicker({
        announcementId,
        query: detected.query,
        atStart: detected.startIndex,
      });
    } else if (replyMentionPicker?.announcementId === announcementId) {
      setReplyMentionPicker(null);
    }
  };

  const insertReplyMention = (announcementId: number, target: MentionableUser) => {
    const current = replyDrafts[announcementId] || '';
    const mentionText = `@${target.username} `;
    if (
      replyMentionPicker &&
      replyMentionPicker.announcementId === announcementId &&
      replyMentionPicker.atStart !== null
    ) {
      const before = current.slice(0, replyMentionPicker.atStart);
      const endOfTokenMatch = current.slice(replyMentionPicker.atStart).match(/^@[^\s]*/);
      const afterStart =
        replyMentionPicker.atStart + (endOfTokenMatch ? endOfTokenMatch[0].length : 1);
      const after = current.slice(afterStart).replace(/^\s+/, '');
      setReplyDrafts((prev) => ({
        ...prev,
        [announcementId]: `${before}${mentionText}${after}`,
      }));
    } else {
      const separator = current && !/\s$/.test(current) ? ' ' : '';
      setReplyDrafts((prev) => ({
        ...prev,
        [announcementId]: `${current}${separator}${mentionText}`,
      }));
    }
    setReplyTaggedIds((prev) => {
      const existing = prev[announcementId] ?? [];
      return existing.includes(target.id)
        ? prev
        : { ...prev, [announcementId]: [...existing, target.id] };
    });
    setReplyMentionPicker(null);
  };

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
        images: attachedPhotos,
        tagged_user_ids: taggedUserIds,
      });
      setTitle('');
      setBody('');
      setPriority('NORMAL');
      setPinned(false);
      setAttachedPhotos([]);
      setTaggedUserIds([]);
      setComposerMentionQuery(null);
      setComposerAtStart(null);
      setItems((prev) => {
        const next = [res.announcement, ...prev.filter((i) => i.id !== res.announcement.id)];
        return next.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.id - a.id);
      });
      const taggedCount = res.announcement.tagged_user_ids.length;
      setNotice(
        taggedCount > 0
          ? `Announcement "${res.announcement.title}" published to ${companyName}. Instant alert sent to ${taggedCount} tagged user(s) and notice alert sent to all staff.`
          : `Announcement "${res.announcement.title}" published to ${companyName}. All staff notified to read and implement.`
      );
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
      const res = await api.replyAnnouncement(itemId, draft, replyTaggedIds[itemId]);
      setReplyDrafts((prev) => ({ ...prev, [itemId]: '' }));
      setReplyTaggedIds((prev) => ({ ...prev, [itemId]: [] }));
      setReplyMentionPicker(null);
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

  const composerSuggestions =
    composerMentionQuery !== null ? filterMentionSuggestions(composerMentionQuery) : [];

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
                ? 'Post updates with photos, @tag specific people for instant direct alerts, and broadcast to all staff.'
                : 'Read company updates and like, dislike, share, or reply with @mentions below.'}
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
                Publishing notifies everyone in {companyName} to read and implement; @tagged staff receive an urgent personal alert.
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

          <div className="relative space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label
                htmlFor="announcement-body"
                className="block text-sm font-semibold text-blue-950"
              >
                Announcement Message (type @username to tag someone)
              </label>
              <button
                type="button"
                onClick={() => {
                  setComposerMentionQuery((prev) => (prev === null ? '' : null));
                  setComposerAtStart(null);
                }}
                className="inline-flex min-h-[34px] items-center gap-1.5 rounded-lg border border-cyan-200 bg-cyan-50/70 px-2.5 text-xs font-semibold text-blue-900 hover:bg-cyan-100"
              >
                <AtSign className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                <span>Tag Staff Member</span>
              </button>
            </div>

            <textarea
              ref={bodyTextareaRef}
              id="announcement-body"
              rows={4}
              maxLength={5000}
              required
              value={body}
              onChange={handleBodyChange}
              placeholder="Write the announcement or type @ to tag a specific user for an instant personal alert..."
              className="w-full rounded-xl border border-blue-200 bg-white px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
            />

            {/* @Mention Picker Popover */}
            {composerMentionQuery !== null && (
              <div
                role="listbox"
                aria-label="Tag organization user"
                className="z-20 rounded-xl border border-cyan-200 bg-white shadow-md divide-y divide-slate-100 max-h-56 overflow-y-auto"
              >
                {composerSuggestions.length === 0 ? (
                  <div className="px-3.5 py-2.5 text-xs text-slate-500">
                    No matching staff member found in {companyName}.
                  </div>
                ) : (
                  composerSuggestions.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => insertComposerMention(u)}
                      className="w-full flex items-center justify-between gap-2 px-3.5 py-2 text-left text-xs hover:bg-cyan-50 transition-colors"
                    >
                      <div>
                        <span className="font-semibold text-blue-950">{u.full_name}</span>
                        <span className="ml-2 font-mono text-cyan-700">@{u.username}</span>
                      </div>
                      <span className="text-[11px] font-medium text-slate-500">
                        {ROLE_LABELS[u.role]}
                      </span>
                    </button>
                  ))
                )}
              </div>
            )}

            {/* Selected Tagged Recipients */}
            {taggedUserIds.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                <span className="text-xs font-semibold text-slate-600">
                  Direct @Tag Alert To:
                </span>
                {taggedUserIds.map((uid) => {
                  const u = userById.get(uid);
                  if (!u) return null;
                  return (
                    <span
                      key={uid}
                      className="inline-flex items-center gap-1 rounded-lg border border-cyan-300 bg-cyan-50 px-2.5 py-1 text-xs font-semibold text-blue-950"
                    >
                      <span>@{u.full_name}</span>
                      <button
                        type="button"
                        aria-label={`Remove tag for ${u.full_name}`}
                        onClick={() =>
                          setTaggedUserIds((prev) => prev.filter((id) => id !== uid))
                        }
                        className="text-slate-500 hover:text-red-700"
                      >
                        <X className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    </span>
                  );
                })}
              </div>
            )}
          </div>

          {/* Photo Attachments */}
          <div className="space-y-2.5 rounded-xl border border-blue-100 bg-slate-50/60 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs text-slate-600">
                <strong className="text-blue-950">Visual Photos (Optional)</strong> · Up to {MAX_PHOTOS} images (auto-compressed for fast sync).
              </div>
              <input
                ref={photoInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                onChange={(e) => void handlePhotoSelect(e)}
                className="hidden"
              />
              <button
                type="button"
                disabled={compressingPhoto || attachedPhotos.length >= MAX_PHOTOS}
                onClick={() => photoInputRef.current?.click()}
                className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 hover:bg-blue-50 disabled:opacity-50"
              >
                <ImagePlus className="h-4 w-4 text-cyan-600" aria-hidden="true" />
                <span>
                  {compressingPhoto
                    ? 'Optimizing Photo...'
                    : `Attach Photo (${attachedPhotos.length}/${MAX_PHOTOS})`}
                </span>
              </button>
            </div>

            {attachedPhotos.length > 0 && (
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                {attachedPhotos.map((src, idx) => (
                  <div
                    key={idx}
                    className="relative overflow-hidden rounded-xl border border-blue-200 bg-white"
                  >
                    <img
                      src={src}
                      alt={`Announcement attachment ${idx + 1}`}
                      className="h-28 w-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={() =>
                        setAttachedPhotos((prev) => prev.filter((_, i) => i !== idx))
                      }
                      aria-label={`Remove photo ${idx + 1}`}
                      className="absolute right-1.5 top-1.5 inline-flex h-7 w-7 items-center justify-center rounded-lg bg-slate-900/75 text-white hover:bg-red-700"
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
            )}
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
              disabled={creating || compressingPhoto}
              className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-2 rounded-xl px-5 text-sm font-semibold disabled:opacity-60"
            >
              <Send className="h-4 w-4" aria-hidden="true" />
              <span>{creating ? 'Publishing...' : 'Publish & Alert Staff'}</span>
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
            const itemTaggedNames = item.tagged_user_ids
              .map((uid) => userById.get(uid)?.full_name)
              .filter((n): n is string => Boolean(n));

            const replyPickerActive =
              replyMentionPicker?.announcementId === item.id;
            const replySuggestions = replyPickerActive
              ? filterMentionSuggestions(replyMentionPicker.query)
              : [];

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

                    {itemTaggedNames.length > 0 && (
                      <div className="text-xs font-medium text-cyan-800">
                        Tagged: {itemTaggedNames.join(', ')}
                      </div>
                    )}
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
                  {renderTextWithMentions(item.body, mentionableUsers)}
                </div>

                {/* Attached Images */}
                {item.images && item.images.length > 0 && (
                  <div
                    className={`grid gap-2.5 ${
                      item.images.length === 1
                        ? 'grid-cols-1 max-w-xl'
                        : 'grid-cols-1 sm:grid-cols-2'
                    }`}
                  >
                    {item.images.map((src, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setLightboxSrc(src)}
                        className="group relative overflow-hidden rounded-xl border border-blue-200 bg-slate-50 text-left"
                      >
                        <img
                          src={src}
                          alt={`${item.title} visual ${idx + 1}`}
                          className="max-h-72 w-full object-cover transition-transform group-hover:scale-[1.01]"
                        />
                      </button>
                    ))}
                  </div>
                )}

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
                            <p className="mt-1 text-slate-800 whitespace-pre-wrap">
                              {renderTextWithMentions(reply.body, mentionableUsers)}
                            </p>
                          </div>
                        ))}
                      </div>
                    )}

                    <form
                      onSubmit={(e) => void handleReplySubmit(e, item.id)}
                      className="space-y-2"
                    >
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                        <input
                          type="text"
                          maxLength={2000}
                          value={replyDrafts[item.id] || ''}
                          onChange={(e) => handleReplyDraftChange(item.id, e)}
                          placeholder="Write a reply (type @username to tag someone)..."
                          aria-label={`Reply to ${item.title}`}
                          className="flex-1 rounded-xl border border-blue-200 bg-white px-3.5 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
                        />
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() =>
                              setReplyMentionPicker((prev) =>
                                prev?.announcementId === item.id
                                  ? null
                                  : { announcementId: item.id, query: '', atStart: null }
                              )
                            }
                            aria-label={`Tag staff in reply to ${item.title}`}
                            className="inline-flex min-h-[40px] items-center gap-1 rounded-xl border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 hover:bg-cyan-50 whitespace-nowrap"
                          >
                            <AtSign className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                            <span>Tag</span>
                          </button>
                          <button
                            type="submit"
                            disabled={replyingId === item.id || !(replyDrafts[item.id] || '').trim()}
                            className="cyan-glow-outline inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl border border-blue-200 bg-white px-4 text-xs font-semibold text-blue-900 disabled:opacity-50 whitespace-nowrap"
                          >
                            <Send className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                            <span>{replyingId === item.id ? 'Posting...' : 'Reply'}</span>
                          </button>
                        </div>
                      </div>

                      {replyPickerActive && (
                        <div className="rounded-xl border border-cyan-200 bg-white shadow-sm divide-y divide-slate-100 max-h-44 overflow-y-auto">
                          {replySuggestions.length === 0 ? (
                            <div className="px-3 py-2 text-xs text-slate-500">
                              No matching staff member found.
                            </div>
                          ) : (
                            replySuggestions.map((u) => (
                              <button
                                key={u.id}
                                type="button"
                                onClick={() => insertReplyMention(item.id, u)}
                                className="w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs hover:bg-cyan-50"
                              >
                                <span>
                                  <strong className="text-blue-950">{u.full_name}</strong>{' '}
                                  <span className="font-mono text-cyan-700">@{u.username}</span>
                                </span>
                                <span className="text-[11px] text-slate-500">
                                  {ROLE_LABELS[u.role]}
                                </span>
                              </button>
                            ))
                          )}
                        </div>
                      )}
                    </form>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}

      {/* Full-size Photo Lightbox */}
      {lightboxSrc && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Announcement photo preview"
          onClick={() => setLightboxSrc(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[90vh] max-w-4xl overflow-hidden rounded-2xl bg-white p-2 shadow-2xl"
          >
            <button
              type="button"
              onClick={() => setLightboxSrc(null)}
              aria-label="Close photo preview"
              className="absolute right-3 top-3 inline-flex h-9 w-9 items-center justify-center rounded-xl bg-slate-900/80 text-white hover:bg-slate-900"
            >
              <X className="h-5 w-5" aria-hidden="true" />
            </button>
            <img
              src={lightboxSrc}
              alt="Full-size announcement visual"
              className="max-h-[84vh] w-auto rounded-xl object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
};
