import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  DEFAULT_SETTINGS,
  type PlateScanResult,
  type SubhireReceipt,
  type TripSummary,
  type UserPublic,
  type Vehicle,
} from '../shared/types';
import { recordAudit } from './audit';
import { mapVehicleRow } from './directories';
import { SUBHIRE_LIST_SELECT, mapSubhireRow } from './subhires';
import { TRIP_SUMMARY_SELECT, mapTripSummaryRow } from './trips';
import type { AppEnv, D1DatabaseLike } from './types';

const PLATE_DATA_URL_RE = /^data:(image\/(?:png|jpeg|jpg|webp));base64,([A-Za-z0-9+/=]+)$/i;

export function normalizePlateString(raw: string): string {
  return raw
    .toUpperCase()
    .replace(/[^A-Z0-9 ]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function compactPlateKey(raw: string): string {
  return normalizePlateString(raw).replace(/\s+/g, '');
}

export async function matchPlateInDirectory(
  db: D1DatabaseLike,
  rawPlate: string
): Promise<Omit<PlateScanResult, 'confidence' | 'notes'>> {
  const normalized = normalizePlateString(rawPlate);
  const compact = compactPlateKey(normalized);

  if (!compact || compact.length < 3) {
    return {
      detected_plate: normalized,
      normalized_plate: '',
      matched_vehicle: null,
      inactive_vehicle: null,
      open_trip: null,
      active_subhire: null,
    };
  }

  const { results: candidateRows } = await db
    .prepare(
      `SELECT v.*,
              ot.id AS open_trip_id,
              ot.trip_type AS open_trip_type
       FROM vehicles v
       LEFT JOIN trips ot ON ot.vehicle_id = v.id AND ot.status = 'OPEN'
       WHERE REPLACE(REPLACE(REPLACE(UPPER(v.reg_number), ' ', ''), '-', ''), '.', '') = ?
       ORDER BY v.active DESC, v.id DESC
       LIMIT 5`
    )
    .bind(compact)
    .all<Record<string, unknown>>();

  const activeRow = candidateRows.find((r) => Number(r.active) === 1) ?? null;
  const inactiveRow = !activeRow ? (candidateRows[0] ?? null) : null;

  const matchedVehicle: Vehicle | null = activeRow ? mapVehicleRow(activeRow) : null;
  const inactiveVehicle = inactiveRow
    ? {
        id: Number(inactiveRow.id),
        reg_number: String(inactiveRow.reg_number),
        make_model: String(inactiveRow.make_model),
        vehicle_type: String(inactiveRow.vehicle_type),
      }
    : null;

  let openTrip: TripSummary | null = null;
  let activeSubhire: SubhireReceipt | null = null;

  if (matchedVehicle) {
    const [tripRow, subhireRow, overdueSetting] = await Promise.all([
      db
        .prepare(`${TRIP_SUMMARY_SELECT} WHERE t.vehicle_id = ? AND t.status = 'OPEN' ORDER BY t.id DESC LIMIT 1`)
        .bind(matchedVehicle.id)
        .first<Record<string, unknown>>(),
      db
        .prepare(`${SUBHIRE_LIST_SELECT} WHERE sr.vehicle_id = ? AND sr.status = 'ACTIVE' ORDER BY sr.id DESC LIMIT 1`)
        .bind(matchedVehicle.id)
        .first<Record<string, unknown>>(),
      db
        .prepare("SELECT value FROM settings WHERE key = 'overdue_hire_hours'")
        .first<{ value: string }>(),
    ]);

    if (tripRow) {
      const overdueHours = Number(overdueSetting?.value ?? DEFAULT_SETTINGS.overdue_hire_hours);
      openTrip = mapTripSummaryRow(tripRow, overdueHours, Date.now());
    }
    if (subhireRow) {
      activeSubhire = mapSubhireRow(subhireRow);
    }
  }

  return {
    detected_plate: normalized,
    normalized_plate: normalized,
    matched_vehicle: matchedVehicle,
    inactive_vehicle: inactiveVehicle,
    open_trip: openTrip,
    active_subhire: activeSubhire,
  };
}

function resolveGeminiApiKey(env: AppEnv): string {
  const candidates = [
    env.GEMINI_API_KEY,
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];
  for (const candidate of candidates) {
    const trimmed = (candidate || '').trim();
    if (trimmed && trimmed !== 'MY_GEMINI_API_KEY') {
      return trimmed;
    }
  }
  return '';
}

async function logPlateScanToDatabase(params: {
  db: D1DatabaseLike;
  matched: Omit<PlateScanResult, 'confidence' | 'notes'>;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  source: 'CAMERA_AI' | 'MANUAL_LOOKUP';
  mode?: string;
  actor: UserPublic;
}): Promise<void> {
  try {
    const status: 'MATCHED' | 'INACTIVE' | 'NOT_FOUND' = params.matched.matched_vehicle
      ? 'MATCHED'
      : params.matched.inactive_vehicle
        ? 'INACTIVE'
        : 'NOT_FOUND';

    await params.db
      .prepare(
        `INSERT INTO plate_scans (
          tenant_id, detected_plate, normalized_plate, confidence, source,
          matched_vehicle_id, matched_status, mode, scanned_by
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        params.actor.tenant_id ?? 1,
        params.matched.detected_plate || '',
        params.matched.normalized_plate || '',
        params.confidence,
        params.source,
        params.matched.matched_vehicle?.id ?? params.matched.inactive_vehicle?.id ?? null,
        status,
        String(params.mode || '').slice(0, 40),
        params.actor.id
      )
      .run();
  } catch (err) {
    console.warn('Could not persist plate_scans history:', err);
  }
}

export async function lookupVehiclePlateInDb(params: {
  db: D1DatabaseLike;
  plate: string;
  mode?: string;
  actor: UserPublic;
  ip?: string;
  userAgent?: string;
}): Promise<
  | { ok: true; result: PlateScanResult }
  | { ok: false; status: 400; error: string }
> {
  const normalized = normalizePlateString(params.plate || '');
  const compact = compactPlateKey(normalized);
  if (!compact || compact.length < 3) {
    return {
      ok: false,
      status: 400,
      error: 'Enter at least 3 letters or numbers from the registration plate to check the database.',
    };
  }

  const matched = await matchPlateInDirectory(params.db, normalized);

  await logPlateScanToDatabase({
    db: params.db,
    matched,
    confidence: 'HIGH',
    source: 'MANUAL_LOOKUP',
    mode: params.mode,
    actor: params.actor,
  });

  await recordAudit(params.db, {
    userId: params.actor.id,
    username: params.actor.username,
    userRole: params.actor.role,
    action: 'PLATE_DB_LOOKUP',
    entity: 'vehicles',
    entityId: matched.matched_vehicle?.id ?? matched.normalized_plate,
    newValue: {
      detected_plate: matched.detected_plate,
      matched_vehicle_id: matched.matched_vehicle?.id ?? null,
      matched_reg: matched.matched_vehicle?.reg_number ?? null,
      mode: params.mode ?? '',
    },
    ip: params.ip,
    userAgent: params.userAgent,
  });

  return {
    ok: true,
    result: {
      ...matched,
      confidence: 'HIGH',
      notes: '',
    },
  };
}

export async function scanVehiclePlateWithGemini(params: {
  db: D1DatabaseLike;
  imageDataUrl: string;
  mode?: string;
  env: AppEnv;
  actor: UserPublic;
  ip?: string;
  userAgent?: string;
}): Promise<
  | { ok: true; result: PlateScanResult }
  | { ok: false; status: 400 | 502 | 503; error: string }
> {
  const imageStr = String(params.imageDataUrl || '').trim();
  const match = imageStr.match(PLATE_DATA_URL_RE);
  if (!match) {
    return {
      ok: false,
      status: 400,
      error: 'Upload or capture a valid PNG, JPG, or WEBP license plate photo.',
    };
  }
  if (imageStr.length > 900_000) {
    return {
      ok: false,
      status: 400,
      error: 'Captured plate photo is too large. Retake closer or upload a smaller image.',
    };
  }

  const rawKey = resolveGeminiApiKey(params.env);
  if (!rawKey) {
    return {
      ok: false,
      status: 503,
      error:
        'AI camera plate reading needs GEMINI_API_KEY in Settings > Secrets. You can still type the plate in Quick Plate Lookup below to match or register it in the database.',
    };
  }

  const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
  const base64Data = match[2];

  const ai = new GoogleGenAI({
    apiKey: rawKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });

  let detectedRaw = '';
  let confidence: 'HIGH' | 'MEDIUM' | 'LOW' = 'LOW';
  let notes = '';

  try {
    const response = await ai.models.generateContent({
      model: 'gemini-4-hydrogen',
      contents: {
        parts: [
          {
            inlineData: {
              mimeType,
              data: base64Data,
            },
          },
          {
            text: 'Read the vehicle registration / license plate number clearly shown in this photo. Return only the alphanumeric plate characters (preserve a space between prefix and number if visible, e.g. AFX 4821), your confidence (HIGH, MEDIUM, or LOW), and brief notes if obscured or illegible.',
          },
        ],
      },
      config: {
        systemInstruction:
          'You are an accurate vehicle license plate OCR assistant. Never guess plates when no plate is visible; return an empty detected_plate and LOW confidence instead.',
        thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            detected_plate: {
              type: Type.STRING,
              description: 'Uppercase alphanumeric registration plate text, or empty string if unreadable.',
            },
            confidence: {
              type: Type.STRING,
              description: 'One of HIGH, MEDIUM, or LOW.',
            },
            notes: {
              type: Type.STRING,
              description: 'Short explanation if plate is blurry or partially obstructed.',
            },
          },
          required: ['detected_plate', 'confidence'],
        },
      },
    });

    const parsed = JSON.parse((response.text ?? '{}').trim()) as {
      detected_plate?: unknown;
      confidence?: unknown;
      notes?: unknown;
    };
    detectedRaw = typeof parsed.detected_plate === 'string' ? parsed.detected_plate : '';
    const confStr = typeof parsed.confidence === 'string' ? parsed.confidence.toUpperCase() : 'LOW';
    confidence =
      confStr === 'HIGH' || confStr === 'MEDIUM' || confStr === 'LOW' ? confStr : 'LOW';
    notes = typeof parsed.notes === 'string' ? parsed.notes.slice(0, 200) : '';
  } catch (err) {
    console.error('Gemini plate scan failed:', err);
    const errMsg = err instanceof Error ? err.message : String(err);
    if (/PERMISSION_DENIED|API_KEY_INVALID|403|401/i.test(errMsg)) {
      return {
        ok: false,
        status: 502,
        error:
          'The server Gemini API key was rejected. Check GEMINI_API_KEY in Settings > Secrets, or type the plate below to check the database.',
      };
    }
    if (/RESOURCE_EXHAUSTED|429/i.test(errMsg)) {
      return {
        ok: false,
        status: 502,
        error:
          'Plate recognition quota temporarily exceeded. Wait a moment or type the plate below to check the database.',
      };
    }
    return {
      ok: false,
      status: 502,
      error:
        'Could not read the plate image right now. Try taking a clearer photo or type the plate below to match it in the database.',
    };
  }

  const matched = await matchPlateInDirectory(params.db, detectedRaw);

  await logPlateScanToDatabase({
    db: params.db,
    matched,
    confidence,
    source: 'CAMERA_AI',
    mode: params.mode,
    actor: params.actor,
  });

  await recordAudit(params.db, {
    userId: params.actor.id,
    username: params.actor.username,
    userRole: params.actor.role,
    action: 'PLATE_SCANNED_OCR',
    entity: 'vehicles',
    entityId: matched.matched_vehicle?.id ?? (matched.normalized_plate || 'UNREADABLE'),
    newValue: {
      detected_plate: matched.detected_plate,
      confidence,
      matched_vehicle_id: matched.matched_vehicle?.id ?? null,
      matched_reg: matched.matched_vehicle?.reg_number ?? null,
      mode: params.mode ?? '',
    },
    ip: params.ip,
    userAgent: params.userAgent,
  });

  return {
    ok: true,
    result: {
      ...matched,
      confidence,
      notes,
    },
  };
}
