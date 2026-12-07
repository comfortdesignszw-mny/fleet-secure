import type { Hono } from 'hono';
import type {
  AnnouncementItem,
  AnnouncementPriority,
  AnnouncementReactionType,
  AnnouncementReply,
  CreateAnnouncementPayload,
  Role,
  UserPublic,
} from '../shared/types';
import { recordAudit } from './audit';
import type { RouteAuthDeps } from './directories';
import type { AppEnv, D1DatabaseLike } from './types';

const VALID_PRIORITIES: readonly AnnouncementPriority[] = ['NORMAL', 'IMPORTANT', 'URGENT'];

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
      `SELECT id, announcement_id, user_id, author_name, author_role, body, created_at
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

      const nowIso = new Date().toISOString();
      const res = await c.env.DB.prepare(
        `INSERT INTO announcements (
           tenant_id, title, body, priority, pinned, share_count,
           created_by_user_id, created_by_name, created_by_role, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`
      )
        .bind(
          tenantId,
          title,
          message,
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
        newValue: { title, priority, pinned: pinned === 1 },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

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
      `SELECT id FROM announcements WHERE id = ? AND tenant_id = ?`
    )
      .bind(id, tenantId)
      .first<{ id: number }>();

    if (!parent) {
      return c.json({ error: 'Announcement not found.' }, 404);
    }

    let body: { body?: string };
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

    const nowIso = new Date().toISOString();
    const res = await c.env.DB.prepare(
      `INSERT INTO announcement_replies (
         tenant_id, announcement_id, user_id, author_name, author_role, body, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(tenantId, id, actor.id, actor.full_name, actor.role, replyBody, nowIso)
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
      newValue: { announcement_id: id },
      ip: getClientIp(c),
      userAgent: getUserAgent(c),
    });

    const reply: AnnouncementReply = {
      id: replyId,
      announcement_id: id,
      user_id: actor.id,
      author_name: actor.full_name,
      author_role: actor.role,
      body: replyBody,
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
