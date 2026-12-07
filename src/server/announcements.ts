import type { Hono } from 'hono';
import type {
  AnnouncementItem,
  AnnouncementPriority,
  AnnouncementReactionType,
  AnnouncementReply,
  CreateAnnouncementPayload,
  MentionableUser,
  ReplyAnnouncementPayload,
  Role,
  UserPublic,
} from '../shared/types';
import { recordAudit } from './audit';
import type { RouteAuthDeps } from './directories';
import { notifyManagersInApp, notifySpecificUsersInApp } from './notifications';
import type { AppEnv, D1DatabaseLike } from './types';

const VALID_PRIORITIES: readonly AnnouncementPriority[] = ['NORMAL', 'IMPORTANT', 'URGENT'];
const SAFE_ANNOUNCEMENT_IMAGE_RE =
  /^data:image\/(?:png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_ANNOUNCEMENT_IMAGES = 4;
const MAX_ANNOUNCEMENT_IMAGE_LENGTH = 650_000;

function parseJsonStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((v): v is string => typeof v === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseJsonNumberArray(raw: unknown): number[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(parsed.map(Number).filter((n) => Number.isInteger(n) && n > 0))
    );
  } catch {
    return [];
  }
}

function validateAnnouncementImages(
  rawImages: unknown
): { ok: true; images: string[] } | { ok: false; error: string } {
  if (rawImages === undefined || rawImages === null) {
    return { ok: true, images: [] };
  }
  if (!Array.isArray(rawImages)) {
    return { ok: false, error: 'Announcement photos must be provided as an array.' };
  }
  if (rawImages.length > MAX_ANNOUNCEMENT_IMAGES) {
    return {
      ok: false,
      error: `Up to ${MAX_ANNOUNCEMENT_IMAGES} photos can be attached to an announcement.`,
    };
  }
  const clean: string[] = [];
  for (const img of rawImages) {
    if (typeof img !== 'string') {
      return { ok: false, error: 'Invalid photo attachment format.' };
    }
    const trimmed = img.trim();
    if (!trimmed) continue;
    if (!SAFE_ANNOUNCEMENT_IMAGE_RE.test(trimmed)) {
      return {
        ok: false,
        error: 'Attached photos must be PNG, JPEG, WEBP, or GIF images.',
      };
    }
    if (trimmed.length > MAX_ANNOUNCEMENT_IMAGE_LENGTH) {
      return {
        ok: false,
        error: 'One of the attached photos is too large after compression. Please choose a smaller image.',
      };
    }
    clean.push(trimmed);
  }
  return { ok: true, images: clean };
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function resolveMentionedTenantUsers(
  db: D1DatabaseLike,
  tenantId: number,
  explicitIds: unknown,
  texts: string[]
): Promise<number[]> {
  const { results: tenantUsers } = await db
    .prepare(
      `SELECT id, username, full_name
       FROM users
       WHERE tenant_id = ? AND active = 1`
    )
    .bind(tenantId)
    .all<{ id: number; username: string; full_name: string }>();

  if (tenantUsers.length === 0) return [];

  const validIdSet = new Set(tenantUsers.map((u) => Number(u.id)));
  const resolved = new Set<number>();

  if (Array.isArray(explicitIds)) {
    for (const rawId of explicitIds) {
      const id = Number(rawId);
      if (Number.isInteger(id) && id > 0 && validIdSet.has(id)) {
        resolved.add(id);
      }
    }
  }

  const combinedText = texts.join(' ');
  if (combinedText.includes('@')) {
    for (const u of tenantUsers) {
      const uname = u.username.trim();
      const fname = u.full_name.trim();
      const unameMatch =
        uname.length > 0 &&
        new RegExp(`(^|[\\s(])@${escapeRegExp(uname)}(?=$|[\\s.,!?:;)])`, 'i').test(combinedText);
      const fnameMatch =
        fname.length > 0 &&
        new RegExp(`(^|[\\s(])@${escapeRegExp(fname)}(?=$|[\\s.,!?:;)])`, 'i').test(combinedText);
      if (unameMatch || fnameMatch) {
        resolved.add(Number(u.id));
      }
    }
  }

  return Array.from(resolved).sort((a, b) => a - b);
}

function getWaitUntil(c: unknown): ((p: Promise<unknown>) => void) | undefined {
  try {
    const ctx = (c as { executionCtx?: { waitUntil?: (p: Promise<unknown>) => void } }).executionCtx;
    if (ctx && typeof ctx.waitUntil === 'function') {
      return (p: Promise<unknown>) => ctx.waitUntil!(p);
    }
  } catch {
    // Ignore outside Workers runtime
  }
  return undefined;
}

async function hydrateTenantAnnouncements(
  db: D1DatabaseLike,
  tenantId: number,
  currentUserId: number,
  limit = 100
): Promise<AnnouncementItem[]> {
  const { results: rows } = await db
    .prepare(
      `SELECT * FROM announcements
       WHERE tenant_id = ?
       ORDER BY pinned DESC, id DESC
       LIMIT ?`
    )
    .bind(tenantId, limit)
    .all<Record<string, unknown>>();

  if (rows.length === 0) return [];

  const ids = rows.map((r) => Number(r.id));
  const placeholders = ids.map(() => '?').join(', ');

  const { results: reactionRows } = await db
    .prepare(
      `SELECT announcement_id, user_id, reaction
       FROM announcement_reactions
       WHERE tenant_id = ? AND announcement_id IN (${placeholders})`
    )
    .bind(tenantId, ...ids)
    .all<{ announcement_id: number; user_id: number; reaction: AnnouncementReactionType }>();

  const { results: replyRows } = await db
    .prepare(
      `SELECT id, announcement_id, user_id, author_name, author_role, body, tagged_user_ids_json, created_at
       FROM announcement_replies
       WHERE tenant_id = ? AND announcement_id IN (${placeholders})
       ORDER BY id ASC`
    )
    .bind(tenantId, ...ids)
    .all<Record<string, unknown>>();

  const likesMap = new Map<number, number>();
  const dislikesMap = new Map<number, number>();
  const myReactionMap = new Map<number, AnnouncementReactionType>();

  for (const r of reactionRows) {
    const aid = Number(r.announcement_id);
    if (r.reaction === 'LIKE') {
      likesMap.set(aid, (likesMap.get(aid) ?? 0) + 1);
    } else if (r.reaction === 'DISLIKE') {
      dislikesMap.set(aid, (dislikesMap.get(aid) ?? 0) + 1);
    }
    if (Number(r.user_id) === currentUserId) {
      myReactionMap.set(aid, r.reaction);
    }
  }

  const repliesMap = new Map<number, AnnouncementReply[]>();
  for (const rp of replyRows) {
    const aid = Number(rp.announcement_id);
    const list = repliesMap.get(aid) ?? [];
    list.push({
      id: Number(rp.id),
      announcement_id: aid,
      user_id: Number(rp.user_id),
      author_name: String(rp.author_name),
      author_role: rp.author_role as Role,
      body: String(rp.body),
      tagged_user_ids: parseJsonNumberArray(rp.tagged_user_ids_json),
      created_at: String(rp.created_at),
    });
    repliesMap.set(aid, list);
  }

  return rows.map((a) => {
    const id = Number(a.id);
    const replies = repliesMap.get(id) ?? [];
    return {
      id,
      tenant_id: Number(a.tenant_id),
      title: String(a.title),
      body: String(a.body),
      images: parseJsonStringArray(a.images_json),
      tagged_user_ids: parseJsonNumberArray(a.tagged_user_ids_json),
      priority: VALID_PRIORITIES.includes(a.priority as AnnouncementPriority)
        ? (a.priority as AnnouncementPriority)
        : 'NORMAL',
      pinned: Number(a.pinned) === 1,
      share_count: Number(a.share_count ?? 0),
      created_by_user_id: Number(a.created_by_user_id),
      created_by_name: String(a.created_by_name),
      created_by_role: a.created_by_role as Role,
      created_at: String(a.created_at),
      updated_at: String(a.updated_at),
      like_count: likesMap.get(id) ?? 0,
      dislike_count: dislikesMap.get(id) ?? 0,
      my_reaction: myReactionMap.get(id) ?? null,
      reply_count: replies.length,
      replies,
    };
  });
}

export function registerAnnouncementRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // Mentionable users within caller's organization ONLY (safe public identity fields for @ tagging)
  app.get('/announcements/mentionable-users', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const { results } = await c.env.DB.prepare(
      `SELECT id, username, full_name, role
       FROM users
       WHERE tenant_id = ? AND active = 1
       ORDER BY full_name ASC`
    )
      .bind(tenantId)
      .all<MentionableUser>();

    return c.json({ items: results });
  });

  // Tenant-global feed (ALL signed-in roles in the tenant: ADMIN, FLEET_MANAGER, SUPERVISOR, DRIVER)
  app.get('/announcements', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const items = await hydrateTenantAnnouncements(c.env.DB, tenantId, actor.id, 100);
    return c.json({ items });
  });

  // Create announcement (ADMIN, FLEET_MANAGER, SUPERVISOR only; DRIVER -> 403)
  app.post(
    '/announcements',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN', 'FLEET_MANAGER', 'SUPERVISOR']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;

      let body: CreateAnnouncementPayload;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const title = String(body.title ?? '').trim();
      const message = String(body.body ?? '').trim();
      const priority: AnnouncementPriority = VALID_PRIORITIES.includes(
        body.priority as AnnouncementPriority
      )
        ? (body.priority as AnnouncementPriority)
        : 'NORMAL';
      const pinned = body.pinned ? 1 : 0;

      if (title.length < 3 || title.length > 180) {
        return c.json(
          { error: 'Announcement title must be between 3 and 180 characters.' },
          400
        );
      }
      if (message.length < 3 || message.length > 5000) {
        return c.json(
          { error: 'Announcement message must be between 3 and 5,000 characters.' },
          400
        );
      }

      const imgCheck = validateAnnouncementImages(body.images);
      if (imgCheck.ok === false) {
        return c.json({ error: imgCheck.error }, 400);
      }

      const taggedUserIds = await resolveMentionedTenantUsers(
        c.env.DB,
        tenantId,
        body.tagged_user_ids,
        [title, message]
      );

      const nowIso = new Date().toISOString();
      const res = await c.env.DB.prepare(
        `INSERT INTO announcements (
           tenant_id, title, body, images_json, tagged_user_ids_json,
           priority, pinned, share_count,
           created_by_user_id, created_by_name, created_by_role, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      )
        .bind(
          tenantId,
          title,
          message,
          JSON.stringify(imgCheck.images),
          JSON.stringify(taggedUserIds),
          priority,
          pinned,
          actor.id,
          actor.full_name,
          actor.role,
          nowIso,
          nowIso
        )
        .run();

      const insertedId = Number(res.meta.last_row_id);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'ANNOUNCEMENT_CREATED',
        entity: 'announcements',
        entityId: insertedId,
        newValue: {
          title,
          priority,
          pinned: pinned === 1,
          photo_count: imgCheck.images.length,
          tagged_user_ids: taggedUserIds,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const waitUntil = getWaitUntil(c);
      const snippet = message.length > 140 ? `${message.slice(0, 140)}…` : message;

      // 1) Send instant targeted notification ONLY to tagged users
      if (taggedUserIds.length > 0) {
        await notifySpecificUsersInApp(
          c.env.DB,
          taggedUserIds,
          {
            eventType: 'ANNOUNCEMENT_TAG',
            priority: 'HIGH',
            title: `You were tagged in notice: ${title}`,
            body: `${actor.full_name} tagged you in "${title}": ${snippet}. Open Announcements & Notices to read and respond.`,
          },
          { env: c.env, waitUntil, tenantId }
        );
      }

      // 2) Broadcast announcement publish alert to ALL active tenant users (ADMIN, FLEET_MANAGER, SUPERVISOR, DRIVER)
      // so everyone reads and implements the notice. Exclude the publisher and any already-tagged user to avoid duplicate alerts.
      await notifyManagersInApp(
        c.env.DB,
        {
          eventType: 'ANNOUNCEMENT_PUBLISHED',
          priority: priority === 'URGENT' ? 'HIGH' : 'NORMAL',
          title: `New Notice: ${title}`,
          body: `${actor.full_name} published an announcement: "${title}". Please open Announcements & Notices to read and implement.`,
        },
        {
          env: c.env,
          waitUntil,
          tenantId,
          roles: ['ADMIN', 'FLEET_MANAGER', 'SUPERVISOR', 'DRIVER'],
          excludeUserIds: Array.from(new Set([actor.id, ...taggedUserIds])),
        }
      );

      const items = await hydrateTenantAnnouncements(c.env.DB, tenantId, actor.id, 100);
      const created = items.find((i) => i.id === insertedId) ?? items[0];
      return c.json({ announcement: created }, 201);
    }
  );

  // Pin / Unpin announcement (ADMIN, FLEET_MANAGER, SUPERVISOR)
  app.patch(
    '/announcements/:id/pin',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN', 'FLEET_MANAGER', 'SUPERVISOR']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid announcement ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM announcements WHERE id = ? AND tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Announcement not found.' }, 404);
      }

      let body: { pinned?: boolean };
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }

      const nextPinned =
        body.pinned !== undefined ? (body.pinned ? 1 : 0) : Number(existing.pinned) === 1 ? 0 : 1;

      await c.env.DB.prepare(
        `UPDATE announcements SET pinned = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`
      )
        .bind(nextPinned, new Date().toISOString(), id, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'ANNOUNCEMENT_PIN_UPDATED',
        entity: 'announcements',
        entityId: id,
        newValue: { pinned: nextPinned === 1 },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const items = await hydrateTenantAnnouncements(c.env.DB, tenantId, actor.id, 100);
      const updated = items.find((i) => i.id === id);
      return c.json({ announcement: updated });
    }
  );

  // Delete announcement (ADMIN can delete any in tenant; FLEET_MANAGER/SUPERVISOR can delete own)
  app.delete(
    '/announcements/:id',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN', 'FLEET_MANAGER', 'SUPERVISOR']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid announcement ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM announcements WHERE id = ? AND tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Announcement not found.' }, 404);
      }

      if (actor.role !== 'ADMIN' && Number(existing.created_by_user_id) !== actor.id) {
        return c.json(
          { error: 'Only an Administrator or the original author can delete this notice.' },
          403
        );
      }

      await c.env.DB.prepare(`DELETE FROM announcements WHERE id = ? AND tenant_id = ?`)
        .bind(id, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'ANNOUNCEMENT_DELETED',
        entity: 'announcements',
        entityId: id,
        oldValue: { title: String(existing.title) },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      return c.json({ ok: true });
    }
  );

  // Reply to an announcement (ALL tenant users including DRIVER)
  app.post('/announcements/:id/replies', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid announcement ID.' }, 400);
    }

    const parent = await c.env.DB.prepare(
      `SELECT id, title FROM announcements WHERE id = ? AND tenant_id = ?`
    )
      .bind(id, tenantId)
      .first<{ id: number; title: string }>();

    if (!parent) {
      return c.json({ error: 'Announcement not found.' }, 404);
    }

    let body: ReplyAnnouncementPayload;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request body.' }, 400);
    }

    const replyBody = String(body.body ?? '').trim();
    if (replyBody.length < 1 || replyBody.length > 2000) {
      return c.json(
        { error: 'Reply message must be between 1 and 2,000 characters.' },
        400
      );
    }

    const taggedUserIds = await resolveMentionedTenantUsers(
      c.env.DB,
      tenantId,
      body.tagged_user_ids,
      [replyBody]
    );

    const nowIso = new Date().toISOString();
    const res = await c.env.DB.prepare(
      `INSERT INTO announcement_replies (
         tenant_id, announcement_id, user_id, author_name, author_role, body, tagged_user_ids_json, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        tenantId,
        id,
        actor.id,
        actor.full_name,
        actor.role,
        replyBody,
        JSON.stringify(taggedUserIds),
        nowIso
      )
      .run();

    const replyId = Number(res.meta.last_row_id);

    await recordAudit(c.env.DB, {
      tenantId,
      userId: actor.id,
      username: actor.username,
      userRole: actor.role,
      action: 'ANNOUNCEMENT_REPLY_CREATED',
      entity: 'announcement_replies',
      entityId: replyId,
      newValue: { announcement_id: id, tagged_user_ids: taggedUserIds },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    if (taggedUserIds.length > 0) {
      const snippet = replyBody.length > 140 ? `${replyBody.slice(0, 140)}…` : replyBody;
      await notifySpecificUsersInApp(
        c.env.DB,
        taggedUserIds,
        {
          eventType: 'ANNOUNCEMENT_TAG',
          priority: 'HIGH',
          title: `You were tagged in a reply on "${parent.title}"`,
          body: `${actor.full_name} tagged you in a reply: "${snippet}". Open Announcements & Notices to respond.`,
        },
        { env: c.env, waitUntil: getWaitUntil(c), tenantId }
      );
    }

    const reply: AnnouncementReply = {
      id: replyId,
      announcement_id: id,
      user_id: actor.id,
      author_name: actor.full_name,
      author_role: actor.role,
      body: replyBody,
      tagged_user_ids: taggedUserIds,
      created_at: nowIso,
    };

    return c.json({ reply }, 201);
  });

  // Like / Dislike / Clear reaction (ALL tenant users including DRIVER)
  app.post('/announcements/:id/react', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid announcement ID.' }, 400);
    }

    const parent = await c.env.DB.prepare(
      `SELECT id FROM announcements WHERE id = ? AND tenant_id = ?`
    )
      .bind(id, tenantId)
      .first<{ id: number }>();

    if (!parent) {
      return c.json({ error: 'Announcement not found.' }, 404);
    }

    let body: { reaction?: AnnouncementReactionType | null };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid request body.' }, 400);
    }

    const reaction = body.reaction ?? null;
    if (reaction !== null && reaction !== 'LIKE' && reaction !== 'DISLIKE') {
      return c.json({ error: 'Reaction must be LIKE, DISLIKE, or null.' }, 400);
    }

    if (reaction === null) {
      await c.env.DB.prepare(
        `DELETE FROM announcement_reactions WHERE tenant_id = ? AND announcement_id = ? AND user_id = ?`
      )
        .bind(tenantId, id, actor.id)
        .run();
    } else {
      await c.env.DB.prepare(
        `INSERT INTO announcement_reactions (tenant_id, announcement_id, user_id, reaction, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(announcement_id, user_id) DO UPDATE SET reaction = excluded.reaction, created_at = excluded.created_at`
      )
        .bind(tenantId, id, actor.id, reaction, new Date().toISOString())
        .run();
    }

    const countsRow = await c.env.DB.prepare(
      `SELECT
         SUM(CASE WHEN reaction = 'LIKE' THEN 1 ELSE 0 END) AS likes,
         SUM(CASE WHEN reaction = 'DISLIKE' THEN 1 ELSE 0 END) AS dislikes
       FROM announcement_reactions
       WHERE tenant_id = ? AND announcement_id = ?`
    )
      .bind(tenantId, id)
      .first<{ likes: number | null; dislikes: number | null }>();

    return c.json({
      like_count: Number(countsRow?.likes ?? 0),
      dislike_count: Number(countsRow?.dislikes ?? 0),
      my_reaction: reaction,
    });
  });

  // Track interactive Share count (ALL tenant users including DRIVER)
  app.post('/announcements/:id/share', requireAuth, requirePinChanged(), async (c) => {
    const actor = c.get('user')!;
    const tenantId = actor.tenant_id ?? 1;
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'Invalid announcement ID.' }, 400);
    }

    const res = await c.env.DB.prepare(
      `UPDATE announcements SET share_count = share_count + 1 WHERE id = ? AND tenant_id = ?`
    )
      .bind(id, tenantId)
      .run();

    if ((res.meta?.changes ?? 0) === 0) {
      return c.json({ error: 'Announcement not found.' }, 404);
    }

    const row = await c.env.DB.prepare(
      `SELECT share_count FROM announcements WHERE id = ? AND tenant_id = ?`
    )
      .bind(id, tenantId)
      .first<{ share_count: number }>();

    return c.json({ share_count: Number(row?.share_count ?? 0) });
  });
}
