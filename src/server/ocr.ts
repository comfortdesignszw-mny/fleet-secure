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
       WHERE REPLACE(UPPER(v.reg_number), ' ', '') = ?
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

export async function scanVehiclePlateWithGemini(params: {
  db: D1DatabaseLike;
  imageDataUrl: string;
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

  const rawKey = (params.env.GEMINI_API_KEY || process.env.GEMINI_API_KEY || '').trim();
  if (!rawKey || rawKey === 'MY_GEMINI_API_KEY') {
    return {
      ok: false,
      status: 503,
      error: 'Automatic plate recognition is not configured on the server yet. Select or enter the registration manually.',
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
    return {
      ok: false,
      status: 502,
      error: 'Could not read the plate image right now. Try taking a clearer photo or select the vehicle manually.',
    };
  }

  const matched = await matchPlateInDirectory(params.db, detectedRaw);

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
