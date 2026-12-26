import type { Hono } from 'hono';
import {
  toHarareYmd,
  type CreateOccurrenceBookPayload,
  type OccurrenceBookEntry,
  type OccurrenceBookShift,
  type StartShiftPayload,
  type EndShiftPayload,
  type UserPublic,
} from '../shared/types';
import { recordAudit } from './audit';
import type { RouteAuthDeps } from './directories';
import type { AppEnv } from './types';

function mapObRow(row: Record<string, unknown>): OccurrenceBookEntry {
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    entry_number: Number(row.entry_number),
    shift_id: row.shift_id !== null && row.shift_id !== undefined ? Number(row.shift_id) : null,
    occurred_date: String(row.occurred_date),
    occurred_at: String(row.occurred_at),
    report_text: String(row.report_text),
    reported_by_user_id: Number(row.reported_by_user_id),
    reported_by_name: String(row.reported_by_name),
    read_confirmed: Number(row.read_confirmed) === 1,
    read_confirmed_by_user_id:
      row.read_confirmed_by_user_id !== null && row.read_confirmed_by_user_id !== undefined
        ? Number(row.read_confirmed_by_user_id)
        : null,
    read_confirmed_by_name: row.read_confirmed_by_name
      ? String(row.read_confirmed_by_name)
      : null,
    read_confirmed_at: row.read_confirmed_at ? String(row.read_confirmed_at) : null,
    created_at: String(row.created_at),
  };
}

function mapShiftRow(row: Record<string, unknown>): OccurrenceBookShift {
  return {
    id: Number(row.id),
    tenant_id: Number(row.tenant_id),
    shift_type: String(row.shift_type) as any,
    start_at: String(row.start_at),
    end_at: String(row.end_at),
    officer_user_id: Number(row.officer_user_id),
    officer_name: String(row.officer_name),
    signature: String(row.signature ?? ''),
    status: String(row.status) as any,
    closing_notes: String(row.closing_notes ?? ''),
    closed_at: row.closed_at ? String(row.closed_at) : null,
    closed_by_user_id: row.closed_by_user_id !== null && row.closed_by_user_id !== undefined ? Number(row.closed_by_user_id) : null,
    closed_by_name: row.closed_by_name ? String(row.closed_by_name) : null,
    created_at: String(row.created_at),
    entries_count: row.entries_count !== undefined ? Number(row.entries_count) : undefined,
  };
}

export function registerOccurrenceBookRoutes(
  app: Hono<{ Bindings: AppEnv; Variables: { user?: UserPublic } }>,
  deps: RouteAuthDeps
) {
  const { requireAuth, requirePinChanged, requireRole, getClientIp, getUserAgent } = deps;

  // List OB shifts
  app.get(
    '/occurrence-book/shifts',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const statusFilter = (c.req.query('status') || '').trim().toUpperCase();
      const limit = Math.min(50, Math.max(1, Number(c.req.query('limit') || 20)));

      const clauses = ['s.tenant_id = ?'];
      const params: unknown[] = [tenantId];
      if (statusFilter) {
        clauses.push('s.status = ?');
        params.push(statusFilter);
      }

      const { results } = await c.env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM occurrence_book_entries e WHERE e.shift_id = s.id) AS entries_count
         FROM occurrence_book_shifts s
         WHERE ${clauses.join(' AND ')}
         ORDER BY s.id DESC
         LIMIT ?`
      )
        .bind(...params, limit)
        .all<Record<string, unknown>>();

      const activeShiftRow = await c.env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM occurrence_book_entries e WHERE e.shift_id = s.id) AS entries_count
         FROM occurrence_book_shifts s
         WHERE s.tenant_id = ? AND s.status = 'ACTIVE'
         ORDER BY s.id DESC LIMIT 1`
      )
        .bind(tenantId)
        .first<Record<string, unknown>>();

      return c.json({
        shifts: results.map(mapShiftRow),
        active_shift: activeShiftRow ? mapShiftRow(activeShiftRow) : null,
      });
    }
  );

  // Start a new shift (Day shift 06:00-18:00 or Night shift 18:00-06:00 next day)
  app.post(
    '/occurrence-book/shifts',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;

      let body: StartShiftPayload;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const shiftType = (body.shift_type || 'DAY').toUpperCase();
      if (!['DAY', 'NIGHT', 'CUSTOM'].includes(shiftType)) {
        return c.json({ error: 'Invalid shift type. Must be DAY, NIGHT, or CUSTOM.' }, 400);
      }

      const signature = String(body.signature ?? '').trim();
      if (!signature) {
        return c.json({ error: 'Officer signature is required to start a shift.' }, 400);
      }

      // Check if there is already an active shift for this tenant
      const existingActive = await c.env.DB.prepare(
        `SELECT id FROM occurrence_book_shifts WHERE tenant_id = ? AND status = 'ACTIVE' LIMIT 1`
      )
        .bind(tenantId)
        .first<{ id: number }>();

      if (existingActive) {
        return c.json(
          { error: 'An active shift is already running. Please end the current shift before starting a new one.' },
          400
        );
      }

      const now = new Date();
      const startAt = body.start_at || now.toISOString();
      let endAt = body.end_at;
      if (!endAt) {
        const endDate = new Date(startAt);
        if (shiftType === 'DAY') {
          endDate.setHours(18, 0, 0, 0);
          if (endDate.getTime() <= new Date(startAt).getTime()) {
            endDate.setDate(endDate.getDate() + 1);
          }
        } else if (shiftType === 'NIGHT') {
          endDate.setHours(6, 0, 0, 0);
          endDate.setDate(endDate.getDate() + 1);
        } else {
          endDate.setHours(endDate.getHours() + 12);
        }
        endAt = endDate.toISOString();
      }

      const res = await c.env.DB.prepare(
        `INSERT INTO occurrence_book_shifts (
           tenant_id, shift_type, start_at, end_at, officer_user_id, officer_name, signature, status
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`
      )
        .bind(tenantId, shiftType, startAt, endAt, actor.id, actor.full_name, signature)
        .run();

      const shiftId = Number(res.meta.last_row_id);

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'OB_SHIFT_STARTED',
        entity: 'occurrence_book_shifts',
        entityId: shiftId,
        newValue: {
          shift_type: shiftType,
          start_at: startAt,
          end_at: endAt,
          officer_name: actor.full_name,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const created = await c.env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM occurrence_book_entries e WHERE e.shift_id = s.id) AS entries_count
         FROM occurrence_book_shifts s WHERE s.id = ? AND s.tenant_id = ?`
      )
        .bind(shiftId, tenantId)
        .first<Record<string, unknown>>();

      return c.json({ shift: mapShiftRow(created!) }, 201);
    }
  );

  // End an active shift
  app.patch(
    '/occurrence-book/shifts/:id/end',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const shiftId = Number(c.req.param('id'));

      if (!Number.isInteger(shiftId) || shiftId <= 0) {
        return c.json({ error: 'Invalid shift ID.' }, 400);
      }

      let body: EndShiftPayload;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const signature = String(body.signature ?? '').trim();
      if (!signature) {
        return c.json({ error: 'Officer signature is required to sign off and end a shift.' }, 400);
      }

      const shiftRow = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_shifts WHERE id = ? AND tenant_id = ?`
      )
        .bind(shiftId, tenantId)
        .first<Record<string, unknown>>();

      if (!shiftRow) {
        return c.json({ error: 'Shift not found.' }, 404);
      }
      if (String(shiftRow.status) !== 'ACTIVE') {
        return c.json({ error: 'This shift is already ended or closed.' }, 400);
      }

      const closedAt = new Date().toISOString();
      const closingNotes = String(body.closing_notes ?? '').trim();

      await c.env.DB.prepare(
        `UPDATE occurrence_book_shifts
         SET status = 'ENDED',
             closing_notes = ?,
             signature = ?,
             closed_at = ?,
             closed_by_user_id = ?,
             closed_by_name = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(closingNotes, signature, closedAt, actor.id, actor.full_name, shiftId, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'OB_SHIFT_ENDED',
        entity: 'occurrence_book_shifts',
        entityId: shiftId,
        newValue: {
          closed_by_name: actor.full_name,
          closed_at: closedAt,
          closing_notes: closingNotes,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const updated = await c.env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM occurrence_book_entries e WHERE e.shift_id = s.id) AS entries_count
         FROM occurrence_book_shifts s WHERE s.id = ? AND s.tenant_id = ?`
      )
        .bind(shiftId, tenantId)
        .first<Record<string, unknown>>();

      return c.json({ shift: mapShiftRow(updated!) });
    }
  );

  // Export shift report (compiled data with tenant letterhead branding, officer signature, and incidents)
  app.get(
    '/occurrence-book/shifts/:id/export',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const shiftId = Number(c.req.param('id'));

      if (!Number.isInteger(shiftId) || shiftId <= 0) {
        return c.json({ error: 'Invalid shift ID.' }, 400);
      }

      const shiftRow = await c.env.DB.prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM occurrence_book_entries e WHERE e.shift_id = s.id) AS entries_count
         FROM occurrence_book_shifts s WHERE s.id = ? AND s.tenant_id = ?`
      )
        .bind(shiftId, tenantId)
        .first<Record<string, unknown>>();

      if (!shiftRow) {
        return c.json({ error: 'Shift not found.' }, 404);
      }

      const { results: entries } = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries WHERE shift_id = ? AND tenant_id = ? ORDER BY entry_number ASC`
      )
        .bind(shiftId, tenantId)
        .all<Record<string, unknown>>();

      // Fetch tenant settings / info
      const { results: settingsRows } = await c.env.DB.prepare(
        `SELECT key, value FROM settings WHERE tenant_id = ?`
      )
        .bind(tenantId)
        .all<{ key: string; value: string }>();
      const settingsMap: Record<string, string> = {};
      for (const r of settingsRows) {
        settingsMap[r.key] = r.value;
      }

      const tenantRow = await c.env.DB.prepare(
        `SELECT name, logo_data_url FROM tenants WHERE id = ?`
      )
        .bind(tenantId)
        .first<{ name: string; logo_data_url: string }>();

      const companyName = settingsMap.company_name || tenantRow?.name || 'Fleet Secure';
      const companyLogo = settingsMap.company_logo || tenantRow?.logo_data_url || '';
      const companyAddress = settingsMap.company_address || 'Harare, Zimbabwe';
      const contactNumbers = settingsMap.contact_numbers || '';

      return c.json({
        company: {
          name: companyName,
          logo: companyLogo,
          address: companyAddress,
          contact_numbers: contactNumbers,
        },
        shift: mapShiftRow(shiftRow),
        entries: entries.map(mapObRow),
        compiled_at: new Date().toISOString(),
        compiled_by: actor.full_name,
      });
    }
  );

  // List OB entries (ADMIN & SUPERVISOR only)
  app.get(
    '/occurrence-book',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const q = (c.req.query('q') || '').trim().toLowerCase();
      const date = (c.req.query('date') || '').trim();
      const status = (c.req.query('status') || '').trim();
      const shiftIdParam = c.req.query('shift_id');
      const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') || 50)));

      if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return c.json({ error: 'Date filter must use YYYY-MM-DD format.' }, 400);
      }

      const clauses: string[] = ['tenant_id = ?'];
      const params: unknown[] = [tenantId];

      if (q) {
        clauses.push(
          '(CAST(entry_number AS TEXT) LIKE ? OR LOWER(report_text) LIKE ? OR LOWER(reported_by_name) LIKE ?)'
        );
        const like = `%${q}%`;
        params.push(like, like, like);
      }
      if (date) {
        clauses.push('occurred_date = ?');
        params.push(date);
      }
      if (shiftIdParam) {
        const sId = Number(shiftIdParam);
        if (Number.isInteger(sId) && sId > 0) {
          clauses.push('shift_id = ?');
          params.push(sId);
        }
      }
      if (status === 'pending') {
        clauses.push('read_confirmed = 0');
      } else if (status === 'confirmed') {
        clauses.push('read_confirmed = 1');
      }

      const { results } = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries
         WHERE ${clauses.join(' AND ')}
         ORDER BY entry_number DESC
         LIMIT ?`
      )
        .bind(...params, limit)
        .all<Record<string, unknown>>();

      const pendingRow = await c.env.DB.prepare(
        `SELECT COUNT(*) AS cnt FROM occurrence_book_entries WHERE tenant_id = ? AND read_confirmed = 0`
      )
        .bind(tenantId)
        .first<{ cnt: number }>();

      return c.json({
        items: results.map(mapObRow),
        pendingCount: Number(pendingRow?.cnt ?? 0),
      });
    }
  );

  // Create new OB entry with atomic per-tenant +1 sequential entry number & server date/time & authentic author
  app.post(
    '/occurrence-book',
    requireAuth,
    requirePinChanged(),
    requireRole(['SUPERVISOR', 'ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;

      let body: CreateOccurrenceBookPayload;
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const reportText = String(body.report_text ?? '').trim();
      if (reportText.length < 3) {
        return c.json(
          { error: 'Please enter a full occurrence report (at least 3 characters).' },
          400
        );
      }
      if (reportText.length > 10000) {
        return c.json(
          { error: 'Occurrence report must be 10,000 characters or fewer.' },
          400
        );
      }

      // Determine active shift_id
      let shiftId = body.shift_id !== undefined ? Number(body.shift_id) : null;
      if (!shiftId || !Number.isInteger(shiftId)) {
        const activeShift = await c.env.DB.prepare(
          `SELECT id FROM occurrence_book_shifts WHERE tenant_id = ? AND status = 'ACTIVE' ORDER BY id DESC LIMIT 1`
        )
          .bind(tenantId)
          .first<{ id: number }>();
        shiftId = activeShift ? Number(activeShift.id) : null;
      }

      const now = new Date();
      const occurredAt = now.toISOString();
      const occurredDate = toHarareYmd(now);

      let insertedId: number | null = null;
      let assignedEntryNumber = 1;

      // Retry up to 3 times if concurrent OB insert hits UNIQUE(tenant_id, entry_number)
      for (let attempt = 0; attempt < 3; attempt++) {
        const maxRow = await c.env.DB.prepare(
          `SELECT COALESCE(MAX(entry_number), 0) AS max_num FROM occurrence_book_entries WHERE tenant_id = ?`
        )
          .bind(tenantId)
          .first<{ max_num: number }>();
        assignedEntryNumber = Number(maxRow?.max_num ?? 0) + 1;

        try {
          const res = await c.env.DB.prepare(
            `INSERT INTO occurrence_book_entries (
               tenant_id, entry_number, shift_id, occurred_date, occurred_at, report_text,
               reported_by_user_id, reported_by_name, read_confirmed
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)`
          )
            .bind(
              tenantId,
              assignedEntryNumber,
              shiftId,
              occurredDate,
              occurredAt,
              reportText,
              actor.id,
              actor.full_name
            )
            .run();
          insertedId = Number(res.meta.last_row_id);
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : '';
          if (msg.includes('UNIQUE') && attempt < 2) {
            continue;
          }
          throw err;
        }
      }

      if (!insertedId) {
        return c.json({ error: 'Could not allocate sequential OB entry number.' }, 500);
      }

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'OB_ENTRY_CREATED',
        entity: 'occurrence_book_entries',
        entityId: insertedId,
        newValue: {
          entry_number: assignedEntryNumber,
          shift_id: shiftId,
          occurred_date: occurredDate,
          occurred_at: occurredAt,
          reported_by_name: actor.full_name,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const created = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries WHERE id = ? AND tenant_id = ?`
      )
        .bind(insertedId, tenantId)
        .first<Record<string, unknown>>();

      return c.json({ entry: mapObRow(created!) }, 201);
    }
  );

  // Confirm OB entry as Read & Checked (ADMIN ONLY)
  app.post(
    '/occurrence-book/:id/confirm-read',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'Invalid Occurrence Book entry ID.' }, 400);
      }

      const existing = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries WHERE id = ? AND tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      if (!existing) {
        return c.json({ error: 'Occurrence Book entry not found.' }, 404);
      }

      if (Number(existing.read_confirmed) === 1) {
        return c.json({ entry: mapObRow(existing) });
      }

      const confirmedAt = new Date().toISOString();
      await c.env.DB.prepare(
        `UPDATE occurrence_book_entries
         SET read_confirmed = 1,
             read_confirmed_by_user_id = ?,
             read_confirmed_by_name = ?,
             read_confirmed_at = ?
         WHERE id = ? AND tenant_id = ?`
      )
        .bind(actor.id, actor.full_name, confirmedAt, id, tenantId)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'OB_ENTRY_READ_CONFIRMED',
        entity: 'occurrence_book_entries',
        entityId: id,
        newValue: {
          entry_number: Number(existing.entry_number),
          read_confirmed_by_name: actor.full_name,
          read_confirmed_at: confirmedAt,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const updated = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries WHERE id = ? AND tenant_id = ?`
      )
        .bind(id, tenantId)
        .first<Record<string, unknown>>();

      return c.json({ entry: mapObRow(updated!) });
    }
  );

  // Batch / "Mark All Read & Checked" OB entries (ADMIN ONLY)
  app.post(
    '/occurrence-book/confirm-read-batch',
    requireAuth,
    requirePinChanged(),
    requireRole(['ADMIN']),
    async (c) => {
      const actor = c.get('user')!;
      const tenantId = actor.tenant_id ?? 1;

      let body: { entry_ids?: unknown } = {};
      try {
        const text = await c.req.text();
        if (text.trim()) {
          body = JSON.parse(text);
        }
      } catch {
        return c.json({ error: 'Invalid request body.' }, 400);
      }

      const hasExplicitIds = body.entry_ids !== undefined && body.entry_ids !== null;
      let targetIds: number[] = [];

      if (hasExplicitIds) {
        if (!Array.isArray(body.entry_ids) || body.entry_ids.length === 0) {
          return c.json({ error: 'Select at least one Occurrence Book entry to confirm.' }, 400);
        }
        if (body.entry_ids.length > 200) {
          return c.json({ error: 'You can batch-confirm up to 200 entries at once.' }, 400);
        }
        targetIds = Array.from(new Set(body.entry_ids.map(Number)));
        if (targetIds.some((id) => !Number.isInteger(id) || id <= 0)) {
          return c.json({ error: 'All entry IDs must be valid positive integers.' }, 400);
        }

        const placeholders = targetIds.map(() => '?').join(', ');
        const { results: existingInTenant } = await c.env.DB.prepare(
          `SELECT id FROM occurrence_book_entries WHERE tenant_id = ? AND id IN (${placeholders})`
        )
          .bind(tenantId, ...targetIds)
          .all<{ id: number }>();

        if (existingInTenant.length === 0) {
          return c.json({ error: 'No matching Occurrence Book entries found.' }, 404);
        }
      }

      const pendingSelectSql = hasExplicitIds
        ? `SELECT id, entry_number FROM occurrence_book_entries
           WHERE tenant_id = ? AND read_confirmed = 0 AND id IN (${targetIds.map(() => '?').join(', ')})`
        : `SELECT id, entry_number FROM occurrence_book_entries
           WHERE tenant_id = ? AND read_confirmed = 0`;

      const { results: pendingRows } = await c.env.DB.prepare(pendingSelectSql)
        .bind(tenantId, ...(hasExplicitIds ? targetIds : []))
        .all<{ id: number; entry_number: number }>();

      if (pendingRows.length === 0) {
        return c.json({ updatedCount: 0, entries: [] });
      }

      const pendingIds = pendingRows.map((r) => Number(r.id));
      const pendingPlaceholders = pendingIds.map(() => '?').join(', ');
      const confirmedAt = new Date().toISOString();

      await c.env.DB.prepare(
        `UPDATE occurrence_book_entries
         SET read_confirmed = 1,
             read_confirmed_by_user_id = ?,
             read_confirmed_by_name = ?,
             read_confirmed_at = ?
         WHERE tenant_id = ? AND read_confirmed = 0 AND id IN (${pendingPlaceholders})`
      )
        .bind(actor.id, actor.full_name, confirmedAt, tenantId, ...pendingIds)
        .run();

      await recordAudit(c.env.DB, {
        tenantId,
        userId: actor.id,
        username: actor.username,
        userRole: actor.role,
        action: 'OB_ENTRIES_BATCH_READ_CONFIRMED',
        entity: 'occurrence_book_entries',
        entityId: pendingIds.join(','),
        newValue: {
          updated_count: pendingIds.length,
          entry_numbers: pendingRows.map((r) => Number(r.entry_number)),
          mode: hasExplicitIds ? 'selected' : 'all',
          read_confirmed_by_name: actor.full_name,
          read_confirmed_at: confirmedAt,
        },
        ip: getClientIp(c),
        userAgent: getUserAgent(c),
      });

      const { results: updatedRows } = await c.env.DB.prepare(
        `SELECT * FROM occurrence_book_entries
         WHERE tenant_id = ? AND id IN (${pendingPlaceholders})
         ORDER BY entry_number DESC`
      )
        .bind(tenantId, ...pendingIds)
        .all<Record<string, unknown>>();

      return c.json({
        updatedCount: updatedRows.length,
        entries: updatedRows.map(mapObRow),
      });
    }
  );
}

