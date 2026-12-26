import type {
  AnnouncementItem,
  AnnouncementPriority,
  AnnouncementReactionType,
  AnnouncementReply,
  AppSettings,
  AuditLogEntry,
  AuditVerifyResult,
  ChecklistDetail,
  ChecklistInputType,
  ChecklistItem,
  ChecklistItemTemplate,
  ChecklistItemValue,
  ChecklistSummary,
  CompleteChecklistPayload,
  CreateAnnouncementPayload,
  CreateChecklistPayload,
  CreateOccurrenceBookPayload,
  CreateSubhirePayload,
  CreateTripOutPayload,
  CreateVehicleNightLogPayload,
  DashboardData,
  Driver,
  DriverTempCredentials,
  ExternalGarage,
  FleetMaintenanceOverview,
  FuelLevel,
  GarageVisit,
  GarageVisitStatus,
  MaintenanceRecordType,
  MentionableUser,
  NightLogReminderStatus,
  NotificationChannel,
  NotificationRecipient,
  NotificationRecord,
  OccurrenceBookBatchConfirmResult,
  OccurrenceBookEntry,
  OccurrenceBookShift,
  StartShiftPayload,
  EndShiftPayload,
  PartsInventoryCategory,
  PartsInventoryItem,
  PartsPurchaseRequest,
  ReleaseSubhirePayload,
  ReportPreviewData,
  ReportType,
  ExportFormat,
  Role,
  SubhireReceipt,
  TripCorrection,
  TripDetail,
  TripSummary,
  TripType,
  UserPublic,
  Vehicle,
  VehicleCondition,
  VehicleDirectoryStatsResponse,
  VehicleFuelType,
  VehicleMaintenanceLog,
  VehicleNightLogRecord,
  VehicleNightLogTemplateRow,
  VehicleOwnershipType,
  VehiclePartTrackingItem,
  VehicleServiceDueSummary,
} from '../shared/types';
import {
  CACHE_KEYS,
  clearTenantCachesAndDrafts,
  computeCacheScope,
  pruneHeavyOfflineCaches,
  setActiveCacheScope,
  writeCachedEntry,
} from './offlineCache';
import { notifyMaintenanceUpdated, requestNotificationsRefresh } from './pushNotifications';

export class ApiError extends Error {
  status: number;
  requiresCompany?: boolean;
  constructor(message: string, status: number, requiresCompany = false) {
    super(message);
    this.status = status;
    this.requiresCompany = requiresCompany;
  }
}

const SESSION_TOKEN_KEY = 'fleet_secure_session_token';
const CACHED_USER_KEY = 'fleet_secure_cached_user';
const CACHED_SETTINGS_KEY = 'fleet_secure_cached_settings';
const CACHED_BRANDING_KEY = 'fleet_secure_public_branding';

export interface PublicBranding {
  company_name: string;
  company_logo: string;
}

function readStoredToken(): string | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    return localStorage.getItem(SESSION_TOKEN_KEY);
  } catch {
    return null;
  }
}

let inMemorySessionToken: string | null = readStoredToken();

function setSessionToken(token: string | null): void {
  inMemorySessionToken = token;
  try {
    if (typeof localStorage === 'undefined') return;
    if (token) {
      localStorage.setItem(SESSION_TOKEN_KEY, token);
    } else {
      localStorage.removeItem(SESSION_TOKEN_KEY);
    }
  } catch {
    // Ignore storage quota / privacy mode errors
  }
}

export function getCachedUser(): UserPublic | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CACHED_USER_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as UserPublic;
  } catch {
    return null;
  }
}

export function setCachedUser(user: UserPublic | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (user) {
      const prev = getCachedUser();
      if (prev && computeCacheScope(prev) !== computeCacheScope(user)) {
        clearTenantCachesAndDrafts();
        setCachedSettings(null);
        setCachedPublicBranding(null);
      }
      setActiveCacheScope(user);
      localStorage.setItem(CACHED_USER_KEY, JSON.stringify(user));
    } else {
      localStorage.removeItem(CACHED_USER_KEY);
      setActiveCacheScope(null);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getCachedSettings(): AppSettings | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CACHED_SETTINGS_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as AppSettings;
  } catch {
    return null;
  }
}

let settingsSyncSeq = 0;

export function setCachedSettings(settings: AppSettings | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (settings) {
      const serialized = JSON.stringify(settings);
      try {
        localStorage.setItem(CACHED_SETTINGS_KEY, serialized);
      } catch {
        pruneHeavyOfflineCaches();
        localStorage.setItem(CACHED_SETTINGS_KEY, serialized);
      }
      setCachedPublicBranding({
        company_name: settings.company_name,
        company_logo: settings.company_logo || '',
      });
    } else {
      localStorage.removeItem(CACHED_SETTINGS_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function getCachedPublicBranding(): PublicBranding | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(CACHED_BRANDING_KEY);
    if (raw) {
      return JSON.parse(raw) as PublicBranding;
    }
    const settings = getCachedSettings();
    if (settings) {
      return {
        company_name: settings.company_name,
        company_logo: settings.company_logo || '',
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function setCachedPublicBranding(branding: PublicBranding | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (branding) {
      const serialized = JSON.stringify(branding);
      try {
        localStorage.setItem(CACHED_BRANDING_KEY, serialized);
      } catch {
        pruneHeavyOfflineCaches();
        localStorage.setItem(CACHED_BRANDING_KEY, serialized);
      }
    } else {
      localStorage.removeItem(CACHED_BRANDING_KEY);
    }
  } catch {
    // Ignore storage errors
  }
}

export function clearCachedSession(): void {
  setSessionToken(null);
  setCachedUser(null);
  setCachedSettings(null);
  setCachedPublicBranding(null);
  clearTenantCachesAndDrafts();
}

export async function checkServerReachable(timeoutMs = 3000): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return false;
  }
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetch('/api/health', {
      method: 'GET',
      cache: 'no-store',
      signal: controller?.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const token = inMemorySessionToken ?? readStoredToken();
  if (token && !headers.has('Authorization')) {
    headers.set('Authorization', `Bearer ${token}`);
  }

  const method = (init.method || 'GET').toUpperCase();
  const isIdempotent = method === 'GET' || method === 'HEAD';
  const maxAttempts = isIdempotent ? 2 : 1;

  let res!: Response;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    res = await fetch(`/api${path}`, {
      ...init,
      headers,
      credentials: 'include',
    });
    if (
      attempt < maxAttempts &&
      isIdempotent &&
      (res.status === 502 || res.status === 503 || res.status === 504)
    ) {
      await new Promise((resolve) => setTimeout(resolve, 600));
      continue;
    }
    break;
  }

  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      const isHtml = /^\s*</.test(text);
      data = {
        error: isHtml
          ? `Server returned an unexpected ${res.status} error. Please reload the page and try again.`
          : text,
      };
    }
  }

  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login') {
      clearCachedSession();
    }
    const msg =
      typeof data.error === 'string' && data.error.trim()
        ? data.error
        : 'Something went wrong. Please try again.';
    throw new ApiError(msg, res.status, data.requiresCompany === true);
  }

  return data as T;
}

export const api = {
  session: async () => {
    const res = await request<{ authenticated: boolean; user: UserPublic | null }>('/auth/session');
    if (res.authenticated && res.user) {
      setCachedUser(res.user);
    } else {
      clearCachedSession();
    }
    return res;
  },

  me: async () => {
    const res = await request<{ user: UserPublic }>('/auth/me');
    setCachedUser(res.user);
    return res;
  },

  getPreviewStatus: () =>
    request<{
      previewSignupEnabled: boolean;
      vehicleCount: number;
      driverCount: number;
      tripCount: number;
    }>('/auth/preview-status'),

  signupAdmin: async (payload: {
    company_name: string;
    full_name: string;
    username: string;
    pin: string;
    load_demo_data?: boolean;
  }) => {
    const res = await request<{
      user: UserPublic;
      demoSeeded: { vehiclesAdded: number; driversAdded: number; tripsAdded: number } | null;
      sessionToken?: string;
    }>('/auth/signup-admin', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    clearTenantCachesAndDrafts();
    setCachedSettings(null);
    setCachedPublicBranding(null);
    if (res.sessionToken) setSessionToken(res.sessionToken);
    setCachedUser(res.user);
    return res;
  },

  seedDemoData: () =>
    request<{ ok: boolean; vehiclesAdded: number; driversAdded: number; tripsAdded: number }>(
      '/demo/seed',
      { method: 'POST' }
    ),

  login: async (username: string, pin: string, company?: string) => {
    const prev = getCachedUser();
    const res = await request<{ user: UserPublic; sessionToken?: string }>('/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        username,
        pin,
        ...(company?.trim() ? { company: company.trim() } : {}),
      }),
    });
    if (!prev || computeCacheScope(prev) !== computeCacheScope(res.user)) {
      setCachedSettings(null);
      setCachedPublicBranding(null);
    }
    if (res.sessionToken) setSessionToken(res.sessionToken);
    setCachedUser(res.user);
    return res;
  },

  logout: async () => {
    try {
      return await request<{ ok: boolean }>('/auth/logout', {
        method: 'POST',
      });
    } finally {
      clearCachedSession();
      setCachedPublicBranding(null);
    }
  },

  changePin: async (currentPin: string, newPin: string) => {
    const res = await request<{ user: UserPublic; sessionToken?: string }>('/auth/change-pin', {
      method: 'POST',
      body: JSON.stringify({ currentPin, newPin }),
    });
    if (res.sessionToken) setSessionToken(res.sessionToken);
    setCachedUser(res.user);
    return res;
  },

  getPublicBranding: async () => {
    const res = await request<PublicBranding>('/public/branding');
    setCachedPublicBranding(res);
    return res;
  },

  getSettings: async () => {
    const seqAtStart = settingsSyncSeq;
    const res = await request<{ settings: AppSettings }>('/settings');
    if (seqAtStart === settingsSyncSeq) {
      setCachedSettings(res.settings);
      writeCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral, res.settings);
    } else {
      const latest = getCachedSettings();
      if (latest) {
        return { settings: latest };
      }
    }
    return res;
  },

  updateSettings: async (settings: Partial<AppSettings>) => {
    settingsSyncSeq += 1;
    const res = await request<{ settings: AppSettings; syncedAt?: string }>('/settings', {
      method: 'PUT',
      body: JSON.stringify(settings),
    });
    settingsSyncSeq += 1;
    setCachedSettings(res.settings);
    writeCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral, res.settings);
    return res;
  },

  listUsers: (params: { q?: string; page?: number; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ items: UserPublic[]; total: number; page: number; limit: number }>(
      `/users?${qs.toString()}`
    );
  },

  createUser: (payload: {
    username: string;
    full_name: string;
    role: Role;
    pin: string;
    branch?: string | null;
    driver_id?: number | null;
  }) =>
    request<{ user: UserPublic }>('/users', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateUser: (
    id: number,
    payload: {
      full_name?: string;
      role?: Role;
      branch?: string | null;
      active?: boolean;
      resetPin?: string;
    }
  ) =>
    request<{ user: UserPublic }>(`/users/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteUser: (id: number) =>
    request<{ ok: boolean; deleted_id: number; username: string }>(`/users/${id}`, {
      method: 'DELETE',
    }),

  listAuditLog: (
    params: { q?: string; action?: string; entity?: string; page?: number; limit?: number } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.action) qs.set('action', params.action);
    if (params.entity) qs.set('entity', params.entity);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ items: AuditLogEntry[]; total: number; page: number; limit: number }>(
      `/audit-log?${qs.toString()}`
    );
  },

  verifyAuditChain: () =>
    request<{ result: AuditVerifyResult }>('/audit-log/verify', {
      method: 'POST',
    }),

  listVehicles: (
    params: {
      q?: string;
      status?: string;
      condition?: string;
      vehicle_class?: string;
      vehicle_type?: string;
      branch?: string;
      ownership_type?: VehicleOwnershipType | '';
      defleeted?: '0' | '1' | '';
      includeInactive?: boolean;
      page?: number;
      limit?: number;
    } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.status) qs.set('status', params.status);
    if (params.condition) qs.set('condition', params.condition);
    if (params.vehicle_class) qs.set('vehicle_class', params.vehicle_class);
    if (params.vehicle_type) qs.set('vehicle_type', params.vehicle_type);
    if (params.branch) qs.set('branch', params.branch);
    if (params.ownership_type) qs.set('ownership_type', params.ownership_type);
    if (params.defleeted) qs.set('defleeted', params.defleeted);
    if (params.includeInactive) qs.set('includeInactive', '1');
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ items: Vehicle[]; total: number; page: number; limit: number }>(
      `/vehicles?${qs.toString()}`
    );
  },

  listVehicleBranches: () => request<{ branches: string[] }>('/vehicles/branches'),

  getVehicleStats: (branch?: string) => {
    const qs = new URLSearchParams();
    if (branch) qs.set('branch', branch);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<VehicleDirectoryStatsResponse>(`/vehicles/stats${suffix}`);
  },

  getVehicle: (id: number) =>
    request<{
      vehicle: Vehicle;
      trips: Array<{
        id: number;
        trip_type: 'HIRE' | 'ERRAND';
        status: 'OPEN' | 'CLOSED';
        driver_name: string;
        client_name: string | null;
        destination: string | null;
        out_at: string | null;
        in_at: string | null;
        days_hired: number | null;
        expected_return_date: string | null;
        mileage_out: number | null;
        mileage_in: number | null;
        total_mileage: number | null;
        checklist_id?: number | null;
        checklist_status?: 'out' | 'completed' | null;
      }>;
      conditionHistory: AuditLogEntry[];
      checklists?: Array<{
        id: number;
        trip_id?: number | null;
        status: 'out' | 'completed';
        hirer_type: 'renter' | 'owner';
        hirer_name: string;
        hire_date: string;
        return_date: string | null;
        mileage_out: number;
        mileage_in: number | null;
        fuel_out: FuelLevel | null;
        fuel_in: FuelLevel | null;
        created_at: string;
      }>;
    }>(`/vehicles/${id}`),

  createVehicle: async (payload: {
    reg_number: string;
    vehicle_type: string;
    make_model: string;
    colour?: string | null;
    fuel_type?: VehicleFuelType;
    branch?: string | null;
    ownership_type?: VehicleOwnershipType;
    defleeted?: boolean;
    condition: VehicleCondition;
    last_known_mileage: number;
    next_service_due_km?: number | null;
  }) => {
    const res = await request<{ vehicle: Vehicle }>('/vehicles', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  updateVehicle: async (
    id: number,
    payload: {
      reg_number?: string;
      vehicle_type?: string;
      make_model?: string;
      colour?: string | null;
      fuel_type?: VehicleFuelType;
      branch?: string | null;
      ownership_type?: VehicleOwnershipType;
      defleeted?: boolean;
      condition?: VehicleCondition;
      last_known_mileage?: number;
      next_service_due_km?: number | null;
      active?: boolean;
    }
  ) => {
    const res = await request<{ vehicle: Vehicle }>(`/vehicles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  deleteVehicle: async (id: number) => {
    const res = await request<{ ok: boolean; deleted_id: number; reg_number: string }>(
      `/vehicles/${id}`,
      {
        method: 'DELETE',
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  listDrivers: (
    params: {
      q?: string;
      status?: string;
      expiring?: boolean;
      includeInactive?: boolean;
      page?: number;
      limit?: number;
    } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.status) qs.set('status', params.status);
    if (params.expiring) qs.set('expiring', '1');
    if (params.includeInactive) qs.set('includeInactive', '1');
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{
      items: Driver[];
      total: number;
      expiringCount: number;
      missingDocsCount?: number;
      page: number;
      limit: number;
    }>(`/drivers?${qs.toString()}`);
  },

  getDriver: (id: number) =>
    request<{
      driver: Driver;
      trips: Array<{
        id: number;
        trip_type: 'HIRE' | 'ERRAND';
        status: 'OPEN' | 'CLOSED';
        reg_number: string;
        make_model: string;
        client_name: string | null;
        destination: string | null;
        out_at: string | null;
        in_at: string | null;
        days_hired: number | null;
        expected_return_date: string | null;
        total_mileage: number | null;
        checklist_id?: number | null;
        checklist_status?: 'out' | 'completed' | null;
      }>;
    }>(`/drivers/${id}`),

  getDriverCredentials: (id: number) =>
    request<{ credentials: DriverTempCredentials }>(`/drivers/${id}/credentials`),

  createDriver: (payload: {
    full_name: string;
    licence_number: string;
    licence_code?: string | null;
    phone?: string;
    address?: string;
    licence_expiry?: string | null;
    licence_document?: string | null;
    ddc_number?: string | null;
    ddc_document?: string | null;
    retest_cert_number?: string | null;
    retest_document?: string | null;
    medical_cert_number?: string | null;
    medical_document?: string | null;
  }) =>
    request<{ driver: Driver }>('/drivers', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateDriver: (
    id: number,
    payload: {
      full_name?: string;
      licence_number?: string | null;
      licence_code?: string | null;
      phone?: string;
      address?: string;
      licence_expiry?: string | null;
      licence_document?: string | null;
      ddc_number?: string | null;
      ddc_document?: string | null;
      retest_cert_number?: string | null;
      retest_document?: string | null;
      medical_cert_number?: string | null;
      medical_document?: string | null;
      active?: boolean;
    }
  ) =>
    request<{ driver: Driver }>(`/drivers/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteDriver: (id: number) =>
    request<{ ok: boolean; deleted_id: number; full_name: string }>(`/drivers/${id}`, {
      method: 'DELETE',
    }),

  listTrips: (
    params: {
      status?: 'OPEN' | 'CLOSED' | '';
      trip_type?: TripType | '';
      vehicle_id?: number;
      driver_id?: number;
      flagged?: boolean;
      from?: string;
      to?: string;
      q?: string;
      page?: number;
      limit?: number;
    } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.trip_type) qs.set('trip_type', params.trip_type);
    if (params.vehicle_id) qs.set('vehicle_id', String(params.vehicle_id));
    if (params.driver_id) qs.set('driver_id', String(params.driver_id));
    if (params.flagged) qs.set('flagged', '1');
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    if (params.q) qs.set('q', params.q);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    return request<{ items: TripSummary[]; total: number; page: number; limit: number }>(
      `/trips?${qs.toString()}`
    );
  },

  getTrip: (id: number) => request<TripDetail>(`/trips/${id}`),

  createTripOut: async (payload: CreateTripOutPayload) => {
    const res = await request<{ trip: TripSummary; flags: TripSummary['flags'] }>('/trips/out', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    return res;
  },

  createTripIn: async (
    tripId: number,
    payload: {
      mileage_in: number;
      fuel_in: FuelLevel;
      closing_checklist_by: string;
      notes?: string;
      dashboard_photo_in?: string | null;
      device_time?: string;
    }
  ) => {
    const res = await request<{ trip: TripSummary; flags: TripSummary['flags'] }>(`/trips/${tripId}/in`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  createTripCorrection: (
    tripId: number,
    payload: {
      target_table: 'trips' | 'trip_out' | 'trip_in';
      field_changes: Record<string, unknown>;
      reason: string;
    }
  ) =>
    request<{ correction: TripCorrection }>(`/trips/${tripId}/corrections`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  getDashboard: (params: { from?: string; to?: string } = {}) => {
    const qs = new URLSearchParams();
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<DashboardData>(`/dashboard${suffix}`);
  },

  getUnreadNotificationsCount: () =>
    request<{
      unreadCount: number;
      highUnreadCount: number;
      latestUnread?: NotificationRecord[];
    }>('/notifications/unread-count'),

  listNotifications: (
    params: { unreadOnly?: boolean; priority?: 'HIGH' | 'NORMAL' | ''; page?: number; limit?: number } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.unreadOnly) qs.set('unreadOnly', '1');
    if (params.priority) qs.set('priority', params.priority);
    if (params.page) qs.set('page', String(params.page));
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{
      items: NotificationRecord[];
      total: number;
      unreadCount: number;
      page: number;
      limit: number;
    }>(`/notifications${suffix}`);
  },

  markNotificationRead: (id: number) =>
    request<{ notification: NotificationRecord }>(`/notifications/${id}/read`, {
      method: 'POST',
    }),

  markAllNotificationsRead: () =>
    request<{ ok: boolean; updated: number }>('/notifications/read-all', {
      method: 'POST',
    }),

  checkOverdueHires: () =>
    request<{ checked: number; newlyNotified: number }>('/notifications/check-overdue', {
      method: 'POST',
    }),

  listNotificationRecipients: () =>
    request<{
      items: NotificationRecipient[];
      managers: Array<{ id: number; username: string; full_name: string; role: Role }>;
      emailConfigured: boolean;
    }>('/notification-recipients'),

  upsertNotificationRecipient: (payload: {
    user_id: number;
    channel: NotificationChannel;
    destination: string;
    active?: boolean;
  }) =>
    request<{ recipient: NotificationRecipient }>('/notification-recipients', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateNotificationRecipient: (id: number, payload: { destination?: string; active?: boolean }) =>
    request<{ recipient: NotificationRecipient }>(`/notification-recipients/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteNotificationRecipient: (id: number) =>
    request<{ ok: boolean }>(`/notification-recipients/${id}`, {
      method: 'DELETE',
    }),

  getReportPreview: (params: { type: ReportType; from?: string; to?: string }) => {
    const qs = new URLSearchParams();
    qs.set('type', params.type);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    return request<ReportPreviewData>(`/reports/preview?${qs.toString()}`);
  },

  getReportExportUrl: (params: {
    type: ReportType;
    format: ExportFormat;
    from?: string;
    to?: string;
  }) => {
    const qs = new URLSearchParams();
    qs.set('type', params.type);
    qs.set('format', params.format);
    if (params.from) qs.set('from', params.from);
    if (params.to) qs.set('to', params.to);
    return `/api/reports/export?${qs.toString()}`;
  },

  getFleetMaintenanceOverview: (vehicleId?: number) => {
    const suffix = vehicleId ? `?vehicle_id=${vehicleId}` : '';
    return request<FleetMaintenanceOverview>(`/fleet-maintenance/overview${suffix}`);
  },

  createMaintenanceLog: async (payload: {
    vehicle_id: number;
    record_type: MaintenanceRecordType;
    service_date: string;
    odometer_km: number;
    summary: string;
    details?: string;
    workshop_name?: string;
    cost?: number | null;
    next_service_due_km?: number | null;
  }) => {
    const res = await request<{ log: VehicleMaintenanceLog }>('/fleet-maintenance/logs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  updateVehicleNextService: async (vehicleId: number, next_service_due_km: number | null) => {
    const res = await request<{ vehicle: Vehicle; serviceDue: VehicleServiceDueSummary }>(
      `/fleet-maintenance/next-service/${vehicleId}`,
      {
        method: 'PATCH',
        body: JSON.stringify({ next_service_due_km }),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  listExternalGarages: (activeOnly = false) =>
    request<{ items: ExternalGarage[] }>(
      `/fleet-maintenance/garages${activeOnly ? '?activeOnly=1' : ''}`
    ),

  createExternalGarage: async (payload: {
    name: string;
    address?: string;
    contact_number?: string;
    contact_person?: string;
    location?: string;
    specialty?: string;
    notes?: string;
  }) => {
    const res = await request<{ garage: ExternalGarage }>('/fleet-maintenance/garages', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  updateExternalGarage: async (
    id: number,
    payload: {
      name?: string;
      address?: string;
      contact_number?: string;
      contact_person?: string;
      location?: string;
      specialty?: string;
      notes?: string;
      active?: boolean;
    }
  ) => {
    const res = await request<{ garage: ExternalGarage }>(`/fleet-maintenance/garages/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  createGarageVisit: async (payload: {
    vehicle_id: number;
    garage_id?: number | null;
    new_garage?: {
      name: string;
      address?: string;
      contact_number?: string;
      contact_person?: string;
      location?: string;
      specialty?: string;
      notes?: string;
    };
    visit_date: string;
    workshop_name?: string;
    reason: string;
    odometer_km: number;
    estimated_cost?: number | null;
    notes?: string;
  }) => {
    const res = await request<{ visit: GarageVisit; createdGarage?: ExternalGarage }>(
      '/fleet-maintenance/garage-visits',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  decideGarageVisit: async (
    id: number,
    payload: { decision: 'APPROVED' | 'REJECTED'; approval_notes?: string }
  ) => {
    const res = await request<{ visit: GarageVisit }>(
      `/fleet-maintenance/garage-visits/${id}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  updateGarageVisitStatus: async (
    id: number,
    payload: { visit_status: GarageVisitStatus; actual_cost?: number | null; notes?: string }
  ) => {
    const res = await request<{ visit: GarageVisit }>(
      `/fleet-maintenance/garage-visits/${id}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  createPartsRequest: async (payload: {
    request_date: string;
    vehicle_id?: number;
    new_vehicle?: {
      reg_number: string;
      vehicle_type: string;
      make_model: string;
      condition?: VehicleCondition;
      last_known_mileage: number;
    };
    parts_required: string;
    is_full_service_kit: boolean;
    date_required: string;
    estimated_amount: number;
    quotation_file?: string | null;
    quotation_filename?: string | null;
  }) => {
    const res = await request<{ request: PartsPurchaseRequest; createdVehicle?: Vehicle }>(
      '/fleet-maintenance/parts-requests',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  getPartsRequestQuotation: (id: number) =>
    request<{ quotation_file: string; quotation_filename: string }>(
      `/fleet-maintenance/parts-requests/${id}/quotation`
    ),

  decidePartsRequest: async (
    id: number,
    payload: { decision: 'APPROVED' | 'REJECTED' | 'PURCHASED'; admin_notes?: string }
  ) => {
    const res = await request<{ request: PartsPurchaseRequest }>(
      `/fleet-maintenance/parts-requests/${id}/decision`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  markPartsRequestPurchased: async (id: number) => {
    const res = await request<{ request: PartsPurchaseRequest }>(
      `/fleet-maintenance/parts-requests/${id}/status`,
      {
        method: 'PATCH',
        body: JSON.stringify({ status: 'PURCHASED' }),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  listPartsInventory: () =>
    request<{ items: PartsInventoryItem[] }>('/fleet-maintenance/parts-inventory'),

  createPartsInventoryItem: async (payload: {
    part_name: string;
    part_number?: string;
    category: PartsInventoryCategory;
    vehicle_id?: number | null;
    quantity_on_hand: number;
    unit?: string;
    unit_cost?: number | null;
    supplier?: string;
    source_request_id?: number | null;
    notes?: string;
  }) => {
    const res = await request<{ item: PartsInventoryItem }>('/fleet-maintenance/parts-inventory', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    notifyMaintenanceUpdated();
    return res;
  },

  updatePartsInventoryItem: async (
    id: number,
    payload: {
      part_name?: string;
      part_number?: string;
      category?: PartsInventoryCategory;
      vehicle_id?: number | null;
      quantity_on_hand?: number;
      unit?: string;
      unit_cost?: number | null;
      supplier?: string;
      notes?: string;
    }
  ) => {
    const res = await request<{ item: PartsInventoryItem }>(
      `/fleet-maintenance/parts-inventory/${id}`,
      {
        method: 'PATCH',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  listVehiclePartsTracking: (vehicleId?: number) => {
    const suffix = vehicleId ? `?vehicle_id=${vehicleId}` : '';
    return request<{ items: VehiclePartTrackingItem[] }>(
      `/fleet-maintenance/parts-tracking${suffix}`
    );
  },

  createVehiclePartTracking: async (payload: {
    vehicle_id: number;
    part_id?: number | null;
    part_name: string;
    installed_date: string;
    installed_odometer_km: number;
    service_interval_km: number;
    notes?: string;
    deduct_stock?: boolean;
  }) => {
    const res = await request<{ tracking: VehiclePartTrackingItem }>(
      '/fleet-maintenance/parts-tracking',
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    requestNotificationsRefresh();
    return res;
  },

  markVehiclePartReplaced: async (
    id: number,
    payload: { replaced_odometer_km?: number; notes?: string } = {}
  ) => {
    const res = await request<{ tracking: VehiclePartTrackingItem }>(
      `/fleet-maintenance/parts-tracking/${id}/replace`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    notifyMaintenanceUpdated();
    return res;
  },

  // ---------------- DIGITAL VEHICLE CHECKLISTS ----------------
  listChecklistTemplates: (includeInactive = false) =>
    request<{ items: ChecklistItemTemplate[] }>(
      `/checklist-templates${includeInactive ? '?includeInactive=1' : ''}`
    ),

  createChecklistTemplate: (payload: {
    label: string;
    category?: string;
    input_type: ChecklistInputType;
    options?: string[];
    sort_order?: number;
  }) =>
    request<{ template: ChecklistItemTemplate }>('/checklist-templates', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  updateChecklistTemplate: (
    id: number,
    payload: { label?: string; active?: boolean; sort_order?: number; category?: string }
  ) =>
    request<{ template: ChecklistItemTemplate }>(`/checklist-templates/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  listChecklists: (
    params: {
      status?: 'out' | 'completed' | '';
      hirer_type?: 'renter' | 'owner' | '';
      q?: string;
      vehicle_id?: number;
      trip_id?: number;
      limit?: number;
    } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.status) qs.set('status', params.status);
    if (params.hirer_type) qs.set('hirer_type', params.hirer_type);
    if (params.q) qs.set('q', params.q);
    if (params.vehicle_id) qs.set('vehicle_id', String(params.vehicle_id));
    if (params.trip_id) qs.set('trip_id', String(params.trip_id));
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ items: ChecklistSummary[] }>(`/checklists${suffix}`);
  },

  getChecklist: (id: number) => request<{ checklist: ChecklistDetail }>(`/checklists/${id}`),

  createChecklist: async (payload: CreateChecklistPayload) => {
    const res = await request<{ checklist: ChecklistDetail }>('/checklists', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    notifyMaintenanceUpdated();
    return res;
  },

  addChecklistItem: (
    checklistId: number,
    payload: {
      custom_label: string;
      input_type: ChecklistInputType;
      options?: string[];
      value_out?: ChecklistItemValue;
      note?: string;
    }
  ) =>
    request<{ item: ChecklistItem }>(`/checklists/${checklistId}/items`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  completeChecklist: async (checklistId: number, payload: CompleteChecklistPayload) => {
    const res = await request<{ checklist: ChecklistDetail }>(`/checklists/${checklistId}/complete`, {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    notifyMaintenanceUpdated();
    return res;
  },

  amendChecklist: (
    checklistId: number,
    payload: {
      hirer_name?: string;
      representative?: string;
      cell?: string;
      colour?: string | null;
      hire_date?: string;
      days?: number | null;
      return_date?: string | null;
      notes?: string;
      reason: string;
    }
  ) =>
    request<{ checklist: ChecklistDetail }>(`/checklists/${checklistId}/amend`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  deleteChecklist: (checklistId: number) =>
    request<{ ok: boolean; id: number }>(`/checklists/${checklistId}`, {
      method: 'DELETE',
    }),

  getChecklistPdfUrl: (checklistId: number) => `/api/checklists/${checklistId}/pdf`,

  // ---------------- SUBHIRED VEHICLES ----------------
  listSubhires: (limit = 50, status?: 'ACTIVE' | 'RETURNED') => {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (status) qs.set('status', status);
    return request<{ items: SubhireReceipt[] }>(`/subhires?${qs.toString()}`);
  },

  getSubhire: (id: number) => request<{ receipt: SubhireReceipt }>(`/subhires/${id}`),

  createSubhire: async (payload: CreateSubhirePayload) => {
    const res = await request<{ receipt: SubhireReceipt; vehicle: Vehicle }>('/subhires', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    notifyMaintenanceUpdated();
    return res;
  },

  releaseSubhire: async (id: number, payload: ReleaseSubhirePayload) => {
    const res = await request<{ receipt: SubhireReceipt; vehicle: Vehicle }>(
      `/subhires/${id}/release`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    requestNotificationsRefresh();
    notifyMaintenanceUpdated();
    return res;
  },

  // ---------------- DAILY VEHICLE NIGHT LOG ----------------
  getNightLogTemplate: () =>
    request<{
      vehicles: VehicleNightLogTemplateRow[];
      serverDateHarare: string;
      serverTimestampIso: string;
      reminderStatus: NightLogReminderStatus;
    }>('/night-logs/template'),

  getNightLogReminderStatus: () =>
    request<{ reminderStatus: NightLogReminderStatus }>('/night-logs/reminder-status'),

  listNightLogs: (params: { date?: string; limit?: number } = {}) => {
    const qs = new URLSearchParams();
    if (params.date) qs.set('date', params.date);
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{
      items: VehicleNightLogRecord[];
      reminderStatus: NightLogReminderStatus;
    }>(`/night-logs${suffix}`);
  },

  createNightLog: async (payload: CreateVehicleNightLogPayload) => {
    const res = await request<{ log: VehicleNightLogRecord }>('/night-logs', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    return res;
  },

  // ---------------- OCCURRENCE BOOK (OB) ----------------
  listOccurrenceBook: (
    params: { q?: string; date?: string; status?: 'pending' | 'confirmed' | ''; shift_id?: number; limit?: number } = {}
  ) => {
    const qs = new URLSearchParams();
    if (params.q) qs.set('q', params.q);
    if (params.date) qs.set('date', params.date);
    if (params.status) qs.set('status', params.status);
    if (params.shift_id) qs.set('shift_id', String(params.shift_id));
    if (params.limit) qs.set('limit', String(params.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{ items: OccurrenceBookEntry[]; pendingCount: number }>(`/occurrence-book${suffix}`);
  },

  createOccurrenceBookEntry: (payload: CreateOccurrenceBookPayload) =>
    request<{ entry: OccurrenceBookEntry }>('/occurrence-book', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  confirmOccurrenceBookRead: (id: number) =>
    request<{ entry: OccurrenceBookEntry }>(`/occurrence-book/${id}/confirm-read`, {
      method: 'POST',
    }),

  confirmOccurrenceBookReadBatch: (entryIds?: number[]) =>
    request<OccurrenceBookBatchConfirmResult>('/occurrence-book/confirm-read-batch', {
      method: 'POST',
      body: JSON.stringify(entryIds ? { entry_ids: entryIds } : {}),
    }),

  listOccurrenceBookShifts: (status?: string) => {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    return request<{ shifts: OccurrenceBookShift[]; active_shift: OccurrenceBookShift | null }>(`/occurrence-book/shifts${qs}`);
  },

  startOccurrenceBookShift: (payload: StartShiftPayload) =>
    request<{ shift: OccurrenceBookShift }>('/occurrence-book/shifts', {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  endOccurrenceBookShift: (id: number, payload: EndShiftPayload) =>
    request<{ shift: OccurrenceBookShift }>(`/occurrence-book/shifts/${id}/end`, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    }),

  exportOccurrenceBookShift: (id: number) =>
    request<{
      company: { name: string; logo: string; address: string; contact_numbers: string };
      shift: OccurrenceBookShift;
      entries: OccurrenceBookEntry[];
      compiled_at: string;
      compiled_by: string;
    }>(`/occurrence-book/shifts/${id}/export`),


  // ---------------- ANNOUNCEMENTS & NOTICES ----------------
  listMentionableUsers: () =>
    request<{ items: MentionableUser[] }>('/announcements/mentionable-users'),

  listAnnouncements: () => request<{ items: AnnouncementItem[] }>('/announcements'),

  createAnnouncement: async (payload: CreateAnnouncementPayload) => {
    const res = await request<{ announcement: AnnouncementItem }>('/announcements', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    requestNotificationsRefresh();
    return res;
  },

  toggleAnnouncementPin: (id: number, pinned: boolean) =>
    request<{ announcement: AnnouncementItem }>(`/announcements/${id}/pin`, {
      method: 'PATCH',
      body: JSON.stringify({ pinned }),
    }),

  deleteAnnouncement: (id: number) =>
    request<{ ok: boolean }>(`/announcements/${id}`, {
      method: 'DELETE',
    }),

  replyAnnouncement: async (id: number, body: string, tagged_user_ids?: number[]) => {
    const res = await request<{ reply: AnnouncementReply }>(`/announcements/${id}/replies`, {
      method: 'POST',
      body: JSON.stringify({
        body,
        ...(tagged_user_ids && tagged_user_ids.length > 0 ? { tagged_user_ids } : {}),
      }),
    });
    requestNotificationsRefresh();
    return res;
  },

  reactAnnouncement: (id: number, reaction: AnnouncementReactionType | null) =>
    request<{
      like_count: number;
      dislike_count: number;
      my_reaction: AnnouncementReactionType | null;
    }>(`/announcements/${id}/react`, {
      method: 'POST',
      body: JSON.stringify({ reaction }),
    }),

  shareAnnouncement: (id: number) =>
    request<{ share_count: number }>(`/announcements/${id}/share`, {
      method: 'POST',
    }),
};

