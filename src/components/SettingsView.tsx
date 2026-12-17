import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  Bell,
  BellRing,
  CheckCircle2,
  Cloud,
  ImagePlus,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  Search,
  ShieldAlert,
  Trash2,
  Upload,
  UserCheck,
  UserX,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import { en } from '../i18n/en';
import { api, ApiError, getCachedSettings } from '../lib/api';
import { compressCompanyLogoDetailed } from '../lib/imageCompression';
import {
  CACHE_KEYS,
  ONLINE_RECONNECTED_EVENT,
  readCachedEntry,
  writeCachedEntry,
  type CachedRecipientsPayload,
  type CachedUsersPayload,
} from '../lib/offlineCache';
import { OFFLINE_SYNCED_EVENT, isLikelyNetworkError } from '../lib/offlineQueue';
import {
  PUSH_PREFS_EVENT,
  getNotificationPermissionState,
  getPushPreferences,
  requestBrowserNotificationPermission,
  setPushPreferences,
  testNotificationAndSound,
  unlockNotificationAudio,
  type PushPreferences,
} from '../lib/pushNotifications';
import { ChangePinView } from './ChangePinView';
import {
  DEFAULT_SETTINGS,
  ROLE_LABELS,
  ROLES,
  formatHarareTime,
  type AppSettings,
  type NotificationChannel,
  type NotificationRecipient,
  type Role,
  type UserPublic,
} from '../shared/types';

export type SettingsTab = 'general' | 'users' | 'recipients' | 'pin';

interface SettingsViewProps {
  currentUser: UserPublic;
  initialTab?: SettingsTab;
  pendingDriverLogin?: { driverId: number; fullName: string } | null;
  onConsumePendingDriverLogin?: () => void;
  onSettingsChanged?: (settings: AppSettings) => void;
  onUserUpdated: (user: UserPublic) => void;
  onBackHome?: () => void;
}

export const SettingsView: React.FC<SettingsViewProps> = ({
  currentUser,
  initialTab,
  pendingDriverLogin = null,
  onConsumePendingDriverLogin,
  onSettingsChanged,
  onUserUpdated,
  onBackHome,
}) => {
  const isAdmin = currentUser.role === 'ADMIN';
  const canManageStaff =
    currentUser.role === 'ADMIN' ||
    currentUser.role === 'SUPERVISOR' ||
    currentUser.role === 'FLEET_MANAGER';
  const pinChangeRequired = currentUser.must_change_pin;
  const canLoadAdminData = isAdmin && !pinChangeRequired;
  const canLoadStaffData = canManageStaff && !pinChangeRequired;

  const resolveDefaultTab = useCallback(
    (requested?: SettingsTab): SettingsTab => {
      if (pinChangeRequired || !canManageStaff) return 'pin';
      if (!isAdmin) {
        return requested === 'users' || requested === 'pin' ? requested : 'users';
      }
      return requested ?? 'general';
    },
    [isAdmin, canManageStaff, pinChangeRequired]
  );

  const [tab, setTab] = useState<SettingsTab>(() => resolveDefaultTab(initialTab));
  const [pinSavedSuccess, setPinSavedSuccess] = useState(false);

  // Device push & sound preferences (works offline, default ON)
  const [pushPrefs, setPushPrefsState] = useState<PushPreferences>(() => getPushPreferences());
  const [notifPerm, setNotifPerm] = useState<NotificationPermission | 'unsupported'>(() =>
    getNotificationPermissionState()
  );
  const [testingPush, setTestingPush] = useState(false);
  const [pushTestNotice, setPushTestNotice] = useState<string | null>(null);

  // Settings state (cache-first synchronous hydration)
  const [settings, setSettings] = useState<AppSettings>(
    () =>
      readCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral)?.data ??
      getCachedSettings() ??
      DEFAULT_SETTINGS
  );
  const [loadingSettings, setLoadingSettings] = useState(
    () =>
      !(
        readCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral)?.data ?? getCachedSettings()
      )
  );
  const [savingSettings, setSavingSettings] = useState(false);
  const [logoProcessing, setLogoProcessing] = useState(false);
  const [logoDragging, setLogoDragging] = useState(false);
  const [logoSyncState, setLogoSyncState] = useState<
    'idle' | 'processing' | 'syncing' | 'synced' | 'pending' | 'error'
  >(() => {
    const initial =
      readCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral)?.data ?? getCachedSettings();
    return initial?.company_logo ? 'synced' : 'idle';
  });
  const [pendingLogoSync, setPendingLogoSync] = useState<string | null>(null);
  const [logoMeta, setLogoMeta] = useState<{
    width?: number;
    height?: number;
    approximateBytes: number;
    mimeType: string;
  } | null>(null);
  const lastSyncedLogoRef = useRef<string>(
    (readCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral)?.data ?? getCachedSettings())
      ?.company_logo ?? ''
  );
  const onSettingsChangedRef = useRef(onSettingsChanged);
  onSettingsChangedRef.current = onSettingsChanged;
  const logoUploadSeqRef = useRef(0);
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [settingsErr, setSettingsErr] = useState<string | null>(null);

  // Users state (cache-first synchronous hydration)
  const [users, setUsers] = useState<UserPublic[]>(
    () => readCachedEntry<CachedUsersPayload>(CACHE_KEYS.staffUsers)?.data.items ?? []
  );
  const [userQuery, setUserQuery] = useState('');
  const [loadingUsers, setLoadingUsers] = useState(
    () => !readCachedEntry<CachedUsersPayload>(CACHE_KEYS.staffUsers)
  );
  const [usersErr, setUsersErr] = useState<string | null>(null);
  const [usersMsg, setUsersMsg] = useState<string | null>(null);

  // Notification recipients state (cache-first synchronous hydration)
  const [recipients, setRecipients] = useState<NotificationRecipient[]>(
    () =>
      readCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients)?.data.items ?? []
  );
  const [managers, setManagers] = useState<
    Array<{ id: number; username: string; full_name: string; role: Role }>
  >(
    () =>
      readCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients)?.data.managers ??
      []
  );
  const [emailConfigured, setEmailConfigured] = useState<boolean>(
    () =>
      readCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients)?.data
        .emailConfigured ?? false
  );
  const [loadingRecipients, setLoadingRecipients] = useState(false);
  const [recipientsErr, setRecipientsErr] = useState<string | null>(null);
  const [recipientsMsg, setRecipientsMsg] = useState<string | null>(null);
  const [recUserId, setRecUserId] = useState<number>(
    () =>
      readCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients)?.data.managers[0]
        ?.id ?? 0
  );
  const [recChannel, setRecChannel] = useState<NotificationChannel>('EMAIL');
  const [recDestination, setRecDestination] = useState('');
  const [savingRecipient, setSavingRecipient] = useState(false);

  // Create user modal
  const [showCreateUser, setShowCreateUser] = useState(false);
  const [newUsername, setNewUsername] = useState('');
  const [newFullName, setNewFullName] = useState('');
  const [newRole, setNewRole] = useState<Role>('DRIVER');
  const [newBranch, setNewBranch] = useState('');
  const [newPin, setNewPin] = useState('');
  const [newDriverId, setNewDriverId] = useState<number | null>(null);
  const [creatingUser, setCreatingUser] = useState(false);

  // Edit user modal
  const [editingUser, setEditingUser] = useState<UserPublic | null>(null);
  const [editFullName, setEditFullName] = useState('');
  const [editRole, setEditRole] = useState<Role>('DRIVER');
  const [editBranch, setEditBranch] = useState('');
  const [editActive, setEditActive] = useState(true);
  const [editResetPin, setEditResetPin] = useState('');
  const [savingUser, setSavingUser] = useState(false);
  const [knownBranches, setKnownBranches] = useState<string[]>([]);

  // Delete user confirmation modal
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<UserPublic | null>(null);
  const [deletingUser, setDeletingUser] = useState(false);

  useEffect(() => {
    setTab(resolveDefaultTab(initialTab));
  }, [initialTab, resolveDefaultTab]);

  useEffect(() => {
    if (!pendingDriverLogin || !canManageStaff || pinChangeRequired) return;
    setTab('users');
    setNewFullName(pendingDriverLogin.fullName);
    setNewRole('DRIVER');
    setNewDriverId(pendingDriverLogin.driverId);
    setNewUsername('');
    setNewPin('');
    setUsersErr(null);
    setUsersMsg(null);
    setShowCreateUser(true);
    onConsumePendingDriverLogin?.();
  }, [pendingDriverLogin, canManageStaff, pinChangeRequired, onConsumePendingDriverLogin]);

  useEffect(() => {
    const syncPrefs = () => {
      setPushPrefsState(getPushPreferences());
      setNotifPerm(getNotificationPermissionState());
    };
    window.addEventListener(PUSH_PREFS_EVENT, syncPrefs);
    return () => window.removeEventListener(PUSH_PREFS_EVENT, syncPrefs);
  }, []);

  const loadGeneralSettings = useCallback(async () => {
    if (!canLoadAdminData) {
      setLoadingSettings(false);
      return;
    }
    const seqAtStart = logoUploadSeqRef.current;
    const cachedEntry = readCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral);
    const cachedFallback = cachedEntry?.data ?? getCachedSettings();
    if (cachedFallback && logoUploadSeqRef.current === seqAtStart) {
      setSettings(cachedFallback);
      lastSyncedLogoRef.current = cachedFallback.company_logo || '';
      setLogoSyncState(cachedFallback.company_logo ? 'synced' : 'idle');
      setLoadingSettings(false);
    } else if (!cachedFallback) {
      setLoadingSettings(true);
    }
    setSettingsErr(null);
    try {
      const res = await api.getSettings();
      if (logoUploadSeqRef.current !== seqAtStart) {
        return;
      }
      setSettings(res.settings);
      lastSyncedLogoRef.current = res.settings.company_logo || '';
      setLogoSyncState(res.settings.company_logo ? 'synced' : 'idle');
      writeCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral, res.settings);
      onSettingsChangedRef.current?.(res.settings);
    } catch (err) {
      if (logoUploadSeqRef.current !== seqAtStart) {
        return;
      }
      const offline =
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        isLikelyNetworkError(err);
      if (offline && cachedFallback) {
        setSettings(cachedFallback);
        setSettingsErr(null);
        return;
      }
      if (!cachedFallback) {
        setSettingsErr(err instanceof ApiError ? err.message : 'Failed to load settings.');
      }
    } finally {
      setLoadingSettings(false);
    }
  }, [canLoadAdminData]);

  useEffect(() => {
    void loadGeneralSettings();
  }, [loadGeneralSettings]);

  const loadUsers = useCallback(async () => {
    if (!canLoadStaffData) return;
    const trimmedQuery = userQuery.trim();
    const cached = readCachedEntry<CachedUsersPayload>(CACHE_KEYS.staffUsers);
    if (cached) {
      const needle = trimmedQuery.toLowerCase();
      const filtered = needle
        ? cached.data.items.filter(
            (u) =>
              u.full_name.toLowerCase().includes(needle) ||
              u.username.toLowerCase().includes(needle) ||
              ROLE_LABELS[u.role].toLowerCase().includes(needle)
          )
        : cached.data.items;
      setUsers(filtered);
      setLoadingUsers(false);
    } else {
      setLoadingUsers(true);
    }
    setUsersErr(null);
    try {
      const res = await api.listUsers({ q: trimmedQuery, limit: 50 });
      setUsers(res.items);
      if (!trimmedQuery) {
        writeCachedEntry<CachedUsersPayload>(CACHE_KEYS.staffUsers, {
          items: res.items,
          total: res.total,
        });
      }
    } catch (err) {
      const offline =
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        isLikelyNetworkError(err);
      if (offline && cached) {
        setUsersErr(null);
        return;
      }
      if (!cached) {
        setUsersErr(err instanceof ApiError ? err.message : 'Failed to load staff accounts.');
      }
    } finally {
      setLoadingUsers(false);
    }
  }, [canLoadStaffData, userQuery]);

  useEffect(() => {
    if (tab === 'users' && canLoadStaffData) {
      void loadUsers();
      void api
        .listVehicleBranches()
        .then((r) => setKnownBranches(r.branches))
        .catch(() => undefined);
    }
  }, [tab, canLoadStaffData, loadUsers]);

  const loadRecipients = useCallback(async () => {
    if (!canLoadAdminData) return;
    const cached = readCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients);
    if (cached) {
      setRecipients(cached.data.items);
      setManagers(cached.data.managers);
      setEmailConfigured(cached.data.emailConfigured);
      setRecUserId((prev) => prev || cached.data.managers[0]?.id || 0);
      setLoadingRecipients(false);
    } else {
      setLoadingRecipients(true);
    }
    setRecipientsErr(null);
    try {
      const res = await api.listNotificationRecipients();
      setRecipients(res.items);
      setManagers(res.managers);
      setEmailConfigured(res.emailConfigured);
      setRecUserId((prev) => prev || res.managers[0]?.id || 0);
      writeCachedEntry<CachedRecipientsPayload>(CACHE_KEYS.notificationRecipients, res);
    } catch (err) {
      const offline =
        (typeof navigator !== 'undefined' && navigator.onLine === false) ||
        isLikelyNetworkError(err);
      if (offline && cached) {
        setRecipientsErr(null);
        return;
      }
      if (!cached) {
        setRecipientsErr(err instanceof ApiError ? err.message : 'Failed to load recipients.');
      }
    } finally {
      setLoadingRecipients(false);
    }
  }, [canLoadAdminData]);

  useEffect(() => {
    if (tab === 'recipients' && canLoadAdminData) {
      void loadRecipients();
    }
  }, [tab, canLoadAdminData, loadRecipients]);

  const syncLogoToCloud = useCallback(
    async (
      logoDataUrl: string,
      meta?: {
        width?: number;
        height?: number;
        approximateBytes: number;
        mimeType: string;
      }
    ) => {
      const mySeq = ++logoUploadSeqRef.current;

      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        setPendingLogoSync(logoDataUrl);
        setLogoSyncState('pending');
        setSettingsErr(
          'Offline right now — logo preview is ready and will sync automatically once your connection returns.'
        );
        return;
      }

      setLogoSyncState('syncing');
      setSettingsErr(null);
      try {
        const res = await api.updateSettings({ company_logo: logoDataUrl });
        if (logoUploadSeqRef.current !== mySeq) return;
        const confirmedLogo = res.settings.company_logo || '';
        if (logoDataUrl && !confirmedLogo) {
          throw new Error('Server did not return the saved company logo.');
        }
        lastSyncedLogoRef.current = confirmedLogo;
        setPendingLogoSync(null);
        setSettings((prev) => ({ ...prev, company_logo: confirmedLogo }));
        if (meta && confirmedLogo) {
          setLogoMeta(meta);
        } else if (!confirmedLogo) {
          setLogoMeta(null);
        }
        setLogoSyncState(confirmedLogo ? 'synced' : 'idle');
        setSettingsMsg(
          confirmedLogo
            ? 'Company logo uploaded and synced to the cloud database.'
            : 'Company logo removed from the cloud database.'
        );
        onSettingsChangedRef.current?.(res.settings);
      } catch (err) {
        if (logoUploadSeqRef.current !== mySeq) return;
        setPendingLogoSync(logoDataUrl);
        if (isLikelyNetworkError(err)) {
          setLogoSyncState('pending');
          setSettingsErr(
            'Could not reach the cloud database to save the logo. Click Retry Cloud Sync once connected.'
          );
        } else {
          setLogoSyncState('error');
          setSettingsErr(
            err instanceof ApiError
              ? err.message
              : err instanceof Error
                ? err.message
                : 'Could not save company logo to the cloud database.'
          );
        }
      }
    },
    []
  );

  useEffect(() => {
    if (!canLoadStaffData) return;
    const handleReconnect = () => {
      if (canLoadAdminData) {
        if (pendingLogoSync !== null) {
          void syncLogoToCloud(pendingLogoSync, logoMeta ?? undefined);
        } else {
          void loadGeneralSettings();
        }
      }
      if (tab === 'users') void loadUsers();
      if (tab === 'recipients' && canLoadAdminData) void loadRecipients();
    };
    window.addEventListener(ONLINE_RECONNECTED_EVENT, handleReconnect);
    window.addEventListener(OFFLINE_SYNCED_EVENT, handleReconnect);
    return () => {
      window.removeEventListener(ONLINE_RECONNECTED_EVENT, handleReconnect);
      window.removeEventListener(OFFLINE_SYNCED_EVENT, handleReconnect);
    };
  }, [
    canLoadStaffData,
    canLoadAdminData,
    tab,
    pendingLogoSync,
    logoMeta,
    syncLogoToCloud,
    loadGeneralSettings,
    loadUsers,
    loadRecipients,
  ]);

  const handleAddRecipient = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingRecipient(true);
    setRecipientsErr(null);
    setRecipientsMsg(null);
    try {
      await api.upsertNotificationRecipient({
        user_id: recUserId,
        channel: recChannel,
        destination: recDestination.trim(),
        active: true,
      });
      setRecDestination('');
      setRecipientsMsg('Notification recipient saved and logged to the audit trail.');
      await loadRecipients();
    } catch (err) {
      setRecipientsErr(err instanceof ApiError ? err.message : 'Could not save recipient.');
    } finally {
      setSavingRecipient(false);
    }
  };

  const handleToggleRecipient = async (r: NotificationRecipient) => {
    setRecipientsErr(null);
    try {
      await api.updateNotificationRecipient(r.id, { active: !r.active });
      await loadRecipients();
    } catch (err) {
      setRecipientsErr(err instanceof ApiError ? err.message : 'Could not update recipient.');
    }
  };

  const handleDeleteRecipient = async (r: NotificationRecipient) => {
    setRecipientsErr(null);
    try {
      await api.deleteNotificationRecipient(r.id);
      setRecipientsMsg(`Removed ${r.channel} alert channel for ${r.full_name}.`);
      await loadRecipients();
    } catch (err) {
      setRecipientsErr(err instanceof ApiError ? err.message : 'Could not remove recipient.');
    }
  };

  const handleTogglePushEnabled = async (enabled: boolean) => {
    unlockNotificationAudio();
    const updated = setPushPreferences({ pushEnabled: enabled });
    setPushPrefsState(updated);
    setPushTestNotice(null);
    if (enabled && notifPerm === 'default') {
      const perm = await requestBrowserNotificationPermission();
      setNotifPerm(perm);
    }
  };

  const handleToggleSoundEnabled = (enabled: boolean) => {
    unlockNotificationAudio();
    const updated = setPushPreferences({ soundEnabled: enabled });
    setPushPrefsState(updated);
    setPushTestNotice(null);
  };

  const handleAllowDeviceNotifications = async () => {
    unlockNotificationAudio();
    const perm = await requestBrowserNotificationPermission();
    setNotifPerm(perm);
    if (perm === 'granted') {
      setPushTestNotice('Device notifications allowed — alerts will appear in your notification area.');
    } else if (perm === 'denied') {
      setPushTestNotice('Device notifications are blocked in browser settings. Sound chime remains active while open.');
    }
  };

  const handleTestPushAndSound = async () => {
    setTestingPush(true);
    setPushTestNotice(null);
    try {
      unlockNotificationAudio();
      const result = await testNotificationAndSound();
      setNotifPerm(result.permission);
      if (result.notificationShown) {
        setPushTestNotice('Test chime played and notification sent to your device notification area.');
      } else if (result.permission === 'denied') {
        setPushTestNotice('Test chime played. Enable notifications in browser site settings to show tray alerts.');
      } else {
        setPushTestNotice('Test sound chime played.');
      }
    } finally {
      setTestingPush(false);
    }
  };

  const renderDevicePushCard = () => (
    <div className="rounded-2xl border border-blue-200/80 bg-white p-5 space-y-4 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-3">
          <img
            src="/pwa-192x192.png"
            alt="Fleet Secure notification icon"
            className="h-11 w-11 rounded-xl border border-blue-200 bg-blue-50 object-cover shrink-0"
          />
          <div>
            <h2 className="text-base font-semibold text-blue-950">
              Device Push &amp; Sound Notifications
            </h2>
            <p className="mt-0.5 text-sm text-blue-900/75">
              Plays a sound chime and places an alert with the Fleet Secure icon in your device notification area for due/overdue hires and flagged alerts.
            </p>
          </div>
        </div>

        <span
          className={`self-start sm:self-center rounded-lg px-2.5 py-1 text-xs font-semibold whitespace-nowrap ${
            notifPerm === 'granted'
              ? 'bg-emerald-50 text-emerald-800 border border-emerald-200'
              : notifPerm === 'denied'
                ? 'bg-red-50 text-red-800 border border-red-200'
                : 'bg-amber-50 text-amber-900 border border-amber-200'
          }`}
        >
          {notifPerm === 'granted'
            ? 'Device Alerts: Allowed'
            : notifPerm === 'denied'
              ? 'Device Alerts: Blocked'
              : notifPerm === 'default'
                ? 'Device Alerts: Needs Permission'
                : 'Device Alerts: Browser Only'}
        </span>
      </div>

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-blue-200/80 bg-blue-50/40 p-3.5">
          <div className="flex items-start gap-2.5">
            <BellRing className="h-4 w-4 text-cyan-600 mt-0.5 shrink-0" aria-hidden="true" />
            <div>
              <div className="text-sm font-semibold text-blue-950">Push Notifications (Default ON)</div>
              <div className="text-xs text-blue-800/75">
                Show system notifications with the Fleet Secure tray icon
              </div>
            </div>
          </div>
          <input
            type="checkbox"
            checked={pushPrefs.pushEnabled}
            onChange={(e) => void handleTogglePushEnabled(e.target.checked)}
            aria-label="Enable push notifications"
            className="h-5 w-5 rounded border-blue-300 text-cyan-600 accent-cyan-600 focus:ring-cyan-500 shrink-0"
          />
        </label>

        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-blue-200/80 bg-blue-50/40 p-3.5">
          <div className="flex items-start gap-2.5">
            {pushPrefs.soundEnabled ? (
              <Volume2 className="h-4 w-4 text-cyan-600 mt-0.5 shrink-0" aria-hidden="true" />
            ) : (
              <VolumeX className="h-4 w-4 text-slate-500 mt-0.5 shrink-0" aria-hidden="true" />
            )}
            <div>
              <div className="text-sm font-semibold text-blue-950">Sound Alert Chime (Default ON)</div>
              <div className="text-xs text-blue-800/75">
                Draw attention with an audio chime when new alerts arrive
              </div>
            </div>
          </div>
          <input
            type="checkbox"
            checked={pushPrefs.soundEnabled}
            onChange={(e) => handleToggleSoundEnabled(e.target.checked)}
            aria-label="Enable sound alert chime"
            className="h-5 w-5 rounded border-blue-300 text-cyan-600 accent-cyan-600 focus:ring-cyan-500 shrink-0"
          />
        </label>
      </div>

      {pushTestNotice && (
        <div
          role="status"
          className="rounded-xl border border-cyan-200 bg-cyan-50 px-3.5 py-2.5 text-xs font-medium text-cyan-950"
        >
          {pushTestNotice}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2.5">
        {notifPerm === 'default' && (
          <button
            type="button"
            onClick={() => void handleAllowDeviceNotifications()}
            className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 text-sm font-semibold"
          >
            <BellRing className="h-4 w-4" aria-hidden="true" />
            <span>Allow Device Notifications</span>
          </button>
        )}

        <button
          type="button"
          onClick={() => void handleTestPushAndSound()}
          disabled={testingPush}
          className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 disabled:opacity-60"
        >
          <Volume2 className="h-4 w-4 text-cyan-600" aria-hidden="true" />
          <span>{testingPush ? 'Testing...' : 'Test Sound & Push Alert'}</span>
        </button>
      </div>
    </div>
  );

  const processAndSyncLogoFile = async (file: File) => {
    if (file.type && !file.type.startsWith('image/')) {
      setSettingsErr('Please choose an image file (PNG, JPG, WEBP, GIF, or SVG).');
      setLogoSyncState('error');
      return;
    }
    logoUploadSeqRef.current += 1;
    setLogoProcessing(true);
    setLogoSyncState('processing');
    setSettingsErr(null);
    setSettingsMsg(null);
    try {
      const compressed = await compressCompanyLogoDetailed(file);
      const nextMeta = {
        width: compressed.width,
        height: compressed.height,
        approximateBytes: compressed.approximateBytes,
        mimeType: compressed.mimeType,
      };
      setLogoMeta(nextMeta);
      setSettings((prev) => ({ ...prev, company_logo: compressed.dataUrl }));
      setLogoProcessing(false);
      await syncLogoToCloud(compressed.dataUrl, nextMeta);
    } catch (err) {
      setLogoProcessing(false);
      setLogoSyncState('error');
      setSettingsErr(err instanceof Error ? err.message : 'Could not process logo image.');
    }
  };

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await processAndSyncLogoFile(file);
  };

  const handleLogoDrop = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.stopPropagation();
    setLogoDragging(false);
    if (logoProcessing || logoSyncState === 'syncing') return;
    const file = e.dataTransfer.files?.[0];
    if (!file) return;
    await processAndSyncLogoFile(file);
  };

  const handleRemoveLogo = async () => {
    if (logoProcessing || logoSyncState === 'syncing') return;
    setSettingsMsg(null);
    setSettings((prev) => ({ ...prev, company_logo: '' }));
    await syncLogoToCloud('');
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    setSettingsErr(null);
    setSettingsMsg(null);
    const saveSeq = ++logoUploadSeqRef.current;
    try {
      const res = await api.updateSettings(settings);
      if (logoUploadSeqRef.current === saveSeq) {
        setSettings(res.settings);
        lastSyncedLogoRef.current = res.settings.company_logo || '';
        setPendingLogoSync(null);
        setLogoSyncState(res.settings.company_logo ? 'synced' : 'idle');
      }
      writeCachedEntry<AppSettings>(CACHE_KEYS.settingsGeneral, res.settings);
      setSettingsMsg('System settings saved and synced to the cloud database.');
      onSettingsChangedRef.current?.(res.settings);
    } catch (err) {
      setSettingsErr(err instanceof ApiError ? err.message : 'Could not save settings.');
    } finally {
      setSavingSettings(false);
    }
  };

  const handleCreateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreatingUser(true);
    setUsersErr(null);
    setUsersMsg(null);
    try {
      const res = await api.createUser({
        username: newUsername.trim(),
        full_name: newFullName.trim(),
        role: newRole,
        branch: newBranch.trim() || null,
        pin: newPin.trim(),
        ...(newDriverId && newRole === 'DRIVER' ? { driver_id: newDriverId } : {}),
      });
      setShowCreateUser(false);
      setNewUsername('');
      setNewFullName('');
      setNewRole('DRIVER');
      setNewBranch('');
      setNewPin('');
      setNewDriverId(null);
      setUsersMsg(
        res.user.driver_id
          ? `Created login credentials for driver ${res.user.full_name} (${res.user.username}). You can view and hand over their temporary credentials from the Drivers Directory until they change their PIN.`
          : `Created account for ${res.user.full_name} (${res.user.username}). They will be asked to change their PIN on first sign-in.`
      );
      await loadUsers();
    } catch (err) {
      setUsersErr(err instanceof ApiError ? err.message : 'Could not create staff account.');
    } finally {
      setCreatingUser(false);
    }
  };

  const openEditUser = (u: UserPublic) => {
    setEditingUser(u);
    setEditFullName(u.full_name);
    setEditRole(u.role);
    setEditBranch(u.branch ?? '');
    setEditActive(u.active);
    setEditResetPin('');
    setUsersErr(null);
  };

  const handleUpdateUser = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingUser) return;
    setSavingUser(true);
    setUsersErr(null);
    setUsersMsg(null);
    try {
      const payload: {
        full_name?: string;
        role?: Role;
        branch?: string | null;
        active?: boolean;
        resetPin?: string;
      } = {
        full_name: editFullName.trim(),
        role: editRole,
        branch: editBranch.trim() || null,
        active: editActive,
      };
      if (editResetPin.trim()) {
        payload.resetPin = editResetPin.trim();
      }
      const res = await api.updateUser(editingUser.id, payload);
      setEditingUser(null);
      if (res.user.id === currentUser.id) {
        onUserUpdated(res.user);
      }
      setUsersMsg(`Updated ${res.user.full_name} (${res.user.username}).`);
      await loadUsers();
    } catch (err) {
      setUsersErr(err instanceof ApiError ? err.message : 'Could not update staff account.');
    } finally {
      setSavingUser(false);
    }
  };

  const handleDeleteUser = async () => {
    if (!confirmDeleteUser) return;
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setUsersErr('Connect to the internet before deleting a staff account.');
      setConfirmDeleteUser(null);
      return;
    }
    setDeletingUser(true);
    setUsersErr(null);
    setUsersMsg(null);
    try {
      const target = confirmDeleteUser;
      await api.deleteUser(target.id);
      setConfirmDeleteUser(null);
      setUsersMsg(`Deleted staff account ${target.full_name} (${target.username}).`);
      await loadUsers();
    } catch (err) {
      setUsersErr(err instanceof ApiError ? err.message : 'Could not delete staff account.');
      setConfirmDeleteUser(null);
    } finally {
      setDeletingUser(false);
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="page-heading-fluid font-bold text-blue-950">
            {isAdmin
              ? en.settings.title
              : canManageStaff
                ? 'Staff Accounts & Personal PIN'
                : 'Account Settings & PIN'}
          </h1>
          <p className="mt-1 text-base text-blue-900/75">
            {isAdmin
              ? en.settings.subtitle
              : canManageStaff
                ? 'Manage staff accounts and roles, or update your personal sign-in PIN.'
                : 'Review your account details and update your personal sign-in PIN.'}
          </p>
        </div>
        {onBackHome && (
          <button
            type="button"
            onClick={onBackHome}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 self-start sm:self-auto rounded-xl border border-blue-200 bg-white px-4 py-2 text-sm font-semibold text-blue-900 whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Back to Home</span>
          </button>
        )}
      </div>

      {canManageStaff && pinChangeRequired && (
        <div
          role="status"
          className="rounded-2xl border border-amber-300 bg-amber-50 p-4 flex items-start gap-3 text-sm text-amber-950"
        >
          <ShieldAlert className="h-5 w-5 text-amber-700 shrink-0 mt-0.5" aria-hidden="true" />
          <div>
            <p className="font-semibold">Set your personal PIN to unlock management settings</p>
            <p className="mt-0.5 text-amber-900/85">
              Staff Accounts{isAdmin ? ', Company Rules, and Notification Recipients' : ' & Roles'} will unlock automatically as soon as you save your new personal PIN below.
            </p>
          </div>
        </div>
      )}

      {/* Segmented tabs (Admin sees all 4 tabs; Supervisor/Fleet Manager see Staff Accounts & Change PIN; Drivers see Change PIN) */}
      {canManageStaff && (
        <div className="inline-flex flex-wrap gap-1 rounded-xl border border-blue-200/80 bg-blue-50/70 p-1">
          {isAdmin && (
            <button
              type="button"
              disabled={pinChangeRequired}
              onClick={() => setTab('general')}
              className={`min-h-[44px] rounded-lg px-4 text-sm font-semibold transition-all whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${
                tab === 'general'
                  ? 'cyan-glow-active'
                  : 'text-blue-900/75 hover:bg-white/70 hover:text-blue-950'
              }`}
            >
              Company & Fuel Rules
            </button>
          )}
          <button
            type="button"
            disabled={pinChangeRequired}
            onClick={() => setTab('users')}
            className={`min-h-[44px] rounded-lg px-4 text-sm font-semibold transition-all whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${
              tab === 'users'
                ? 'cyan-glow-active'
                : 'text-blue-900/75 hover:bg-white/70 hover:text-blue-950'
            }`}
          >
            Staff Accounts & Roles
          </button>
          {isAdmin && (
            <button
              type="button"
              disabled={pinChangeRequired}
              onClick={() => setTab('recipients')}
              className={`min-h-[44px] rounded-lg px-4 text-sm font-semibold transition-all whitespace-nowrap disabled:opacity-50 disabled:cursor-not-allowed ${
                tab === 'recipients'
                  ? 'cyan-glow-active'
                  : 'text-blue-900/75 hover:bg-white/70 hover:text-blue-950'
              }`}
            >
              Notification Recipients
            </button>
          )}
          <button
            type="button"
            onClick={() => setTab('pin')}
            className={`inline-flex items-center gap-1.5 min-h-[44px] rounded-lg px-4 text-sm font-semibold transition-all whitespace-nowrap ${
              tab === 'pin'
                ? 'cyan-glow-active'
                : 'text-blue-900/75 hover:bg-white/70 hover:text-blue-950'
            }`}
          >
            <KeyRound className="h-4 w-4" aria-hidden="true" />
            <span>Change PIN</span>
          </button>
        </div>
      )}

      {tab === 'pin' && (
        <div className="space-y-6">
          {!isAdmin && (
            <div className="rounded-2xl border border-blue-200/80 bg-white p-5 shadow-xs">
              <h2 className="text-base font-semibold text-blue-950">Your Account</h2>
              <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-4 text-sm">
                <div>
                  <div className="text-xs font-medium text-slate-500">Full Name</div>
                  <div className="mt-0.5 font-semibold text-blue-950">{currentUser.full_name}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500">Username</div>
                  <div className="mt-0.5 font-mono text-blue-900">{currentUser.username}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500">Role</div>
                  <div className="mt-0.5 font-semibold text-cyan-700">{ROLE_LABELS[currentUser.role]}</div>
                </div>
                <div>
                  <div className="text-xs font-medium text-slate-500">Assigned Branch</div>
                  <div className="mt-0.5 font-semibold text-blue-950">
                    {currentUser.branch || 'All Branches'}
                  </div>
                </div>
              </div>
            </div>
          )}

          {pinSavedSuccess && (
            <div
              role="status"
              className="mx-auto max-w-md rounded-2xl border border-cyan-300 bg-cyan-50 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
            >
              <span className="text-sm font-semibold text-blue-950">
                Your new PIN is active!
              </span>
              {onBackHome && (
                <button
                  type="button"
                  onClick={onBackHome}
                  className="cyan-glow-btn min-h-[40px] rounded-xl px-4 text-sm font-semibold whitespace-nowrap"
                >
                  Go to Home &amp; Dashboard
                </button>
              )}
            </div>
          )}

          {renderDevicePushCard()}

          <ChangePinView
            user={currentUser}
            forced={false}
            onUpdated={(updatedUser) => {
              setPinSavedSuccess(true);
              onUserUpdated(updatedUser);
            }}
          />
        </div>
      )}

      {tab === 'general' && canLoadAdminData && (
        <form onSubmit={handleSaveSettings} className="space-y-6">
          {settingsErr && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800"
            >
              {settingsErr}
            </div>
          )}
          {settingsMsg && (
            <div
              role="status"
              className="rounded-xl border border-cyan-300 bg-cyan-50 p-4 text-sm font-medium text-cyan-900"
            >
              {settingsMsg}
            </div>
          )}

          <div className="rounded-2xl border border-blue-200/80 bg-white p-6 space-y-5 shadow-xs">
            <h2 className="text-lg font-semibold text-blue-950">{en.settings.companySection}</h2>

            {loadingSettings ? (
              <div className="space-y-3 animate-pulse">
                <div className="h-11 rounded-xl bg-blue-100/70" />
                <div className="h-11 rounded-xl bg-blue-100/70" />
              </div>
            ) : (
              <div className="space-y-5">
                {/* Company Logo Upload & Immediate Cloud Sync */}
                <div
                  onDragOver={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    if (!logoDragging) setLogoDragging(true);
                  }}
                  onDragLeave={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    setLogoDragging(false);
                  }}
                  onDrop={(e) => void handleLogoDrop(e)}
                  className={`rounded-xl border transition-colors p-4 flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between ${
                    logoDragging
                      ? 'border-cyan-500 bg-cyan-50/70'
                      : 'border-blue-200/80 bg-blue-50/35'
                  }`}
                >
                  <div className="flex items-start sm:items-center gap-4 min-w-0">
                    <div
                      className="h-20 w-20 rounded-xl border border-blue-200 bg-white flex items-center justify-center overflow-hidden shrink-0 shadow-xs"
                      style={{
                        backgroundImage:
                          'linear-gradient(45deg, #f8fafc 25%, transparent 25%), linear-gradient(-45deg, #f8fafc 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #f8fafc 75%), linear-gradient(-45deg, transparent 75%, #f8fafc 75%)',
                        backgroundSize: '12px 12px',
                        backgroundPosition: '0 0, 0 6px, 6px -6px, -6px 0',
                      }}
                    >
                      {settings.company_logo ? (
                        <img
                          src={settings.company_logo}
                          alt={`${settings.company_name || 'Company'} logo preview`}
                          referrerPolicy="no-referrer"
                          className="h-full w-full object-contain p-1.5"
                        />
                      ) : (
                        <ImagePlus className="h-8 w-8 text-blue-400" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 space-y-1">
                      <div className="text-sm font-semibold text-blue-950">Company Brand Logo</div>
                      <p className="text-xs text-slate-600 leading-relaxed">
                        Drag &amp; drop an image here or browse from your device. Automatically optimized &amp; synced to the cloud database for the app header, checklists, and exported reports.
                      </p>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs pt-0.5">
                        {logoSyncState === 'processing' && (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-blue-800">
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-600" aria-hidden="true" />
                            Optimizing logo image...
                          </span>
                        )}
                        {logoSyncState === 'syncing' && (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-blue-800">
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-600" aria-hidden="true" />
                            Syncing logo to cloud database...
                          </span>
                        )}
                        {logoSyncState === 'synced' && settings.company_logo && (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-700">
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            Synced to cloud database
                          </span>
                        )}
                        {logoSyncState === 'pending' && (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-amber-800">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            Pending cloud sync
                          </span>
                        )}
                        {logoSyncState === 'error' && (
                          <span className="inline-flex items-center gap-1.5 font-semibold text-red-700">
                            <AlertTriangle className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            Cloud sync failed
                          </span>
                        )}
                        {logoSyncState === 'idle' && !settings.company_logo && (
                          <span className="inline-flex items-center gap-1.5 text-slate-500">
                            <Cloud className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                            PNG, JPG, WEBP, GIF, or SVG (auto-optimized up to 300px)
                          </span>
                        )}
                        {settings.company_logo && (
                          <>
                            <span aria-hidden="true" className="text-slate-300">·</span>
                            <span className="font-mono tabular-nums text-slate-600">
                              {logoMeta?.width && logoMeta?.height
                                ? `${logoMeta.width}×${logoMeta.height}px · `
                                : ''}
                              {Math.max(
                                1,
                                Math.round(
                                  (logoMeta?.approximateBytes ??
                                    Math.round(((settings.company_logo.split(',')[1]?.length ?? 0) * 3) / 4)) /
                                    1024
                                )
                              )}{' '}
                              KB
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2 shrink-0">
                    <label
                      className={`cyan-glow-outline inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-xs font-semibold text-blue-900 whitespace-nowrap ${
                        logoProcessing || logoSyncState === 'syncing' ? 'opacity-60 pointer-events-none' : ''
                      }`}
                    >
                      <Upload className="h-4 w-4 text-cyan-600 shrink-0" aria-hidden="true" />
                      <span>
                        {logoProcessing
                          ? 'Optimizing...'
                          : logoSyncState === 'syncing'
                            ? 'Syncing...'
                            : settings.company_logo
                              ? 'Change Logo'
                              : 'Upload Logo'}
                      </span>
                      <input
                        type="file"
                        accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml,image/*"
                        onChange={handleLogoFileChange}
                        disabled={logoProcessing || logoSyncState === 'syncing'}
                        className="sr-only"
                      />
                    </label>
                    {pendingLogoSync !== null && (logoSyncState === 'pending' || logoSyncState === 'error') && (
                      <button
                        type="button"
                        onClick={() => void syncLogoToCloud(pendingLogoSync, logoMeta ?? undefined)}
                        className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-3.5 text-xs font-semibold whitespace-nowrap"
                      >
                        <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Retry Cloud Sync</span>
                      </button>
                    )}
                    {settings.company_logo && (
                      <button
                        type="button"
                        disabled={logoProcessing || logoSyncState === 'syncing'}
                        onClick={() => void handleRemoveLogo()}
                        className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3 text-xs font-semibold text-red-700 hover:bg-red-100 disabled:opacity-60 whitespace-nowrap"
                      >
                        <Trash2 className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                        <span>Remove</span>
                      </button>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div>
                    <label htmlFor="s-company-name" className="block text-sm font-semibold text-blue-950">
                      Company or Yard Name
                    </label>
                    <input
                      id="s-company-name"
                      type="text"
                      value={settings.company_name}
                      onChange={(e) => setSettings({ ...settings, company_name: e.target.value })}
                      className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                    />
                  </div>

                  <div>
                    <label htmlFor="s-contact" className="block text-sm font-semibold text-blue-950">
                      Contact Phone Numbers
                    </label>
                    <input
                      id="s-contact"
                      type="text"
                      value={settings.contact_numbers}
                      onChange={(e) => setSettings({ ...settings, contact_numbers: e.target.value })}
                      className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label htmlFor="s-address" className="block text-sm font-semibold text-blue-950">
                      Yard / Office Address
                    </label>
                    <input
                      id="s-address"
                      type="text"
                      value={settings.company_address}
                      onChange={(e) => setSettings({ ...settings, company_address: e.target.value })}
                      className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                    />
                  </div>
                </div>
                <p className="text-xs text-slate-500">
                  Data retention rule: compressed dashboard odometer &amp; fuel evidence photos are kept for 90 days (3 months) and automatically purged from the database afterward to preserve storage.
                </p>
              </div>
            )}
          </div>

          <div className="rounded-2xl border border-blue-200/80 bg-white p-6 space-y-5 shadow-xs">
            <h2 className="text-lg font-semibold text-blue-950">{en.settings.fuelSection}</h2>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              <div>
                <label htmlFor="s-eco-tank" className="block text-sm font-semibold text-blue-950">
                  Economy Tank Size (Litres)
                </label>
                <input
                  id="s-eco-tank"
                  type="number"
                  min={1}
                  step="1"
                  value={settings.economy_tank_litres}
                  onChange={(e) => setSettings({ ...settings, economy_tank_litres: e.target.value })}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="s-eco-kml" className="block text-sm font-semibold text-blue-950">
                  Economy Rate (km per Litre)
                </label>
                <input
                  id="s-eco-kml"
                  type="number"
                  min={1}
                  step="0.5"
                  value={settings.economy_km_per_litre}
                  onChange={(e) => setSettings({ ...settings, economy_km_per_litre: e.target.value })}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="s-heavy-tank" className="block text-sm font-semibold text-blue-950">
                  Heavy Tank Size (Litres)
                </label>
                <input
                  id="s-heavy-tank"
                  type="number"
                  min={1}
                  step="1"
                  value={settings.heavy_tank_litres}
                  onChange={(e) => setSettings({ ...settings, heavy_tank_litres: e.target.value })}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="s-heavy-kml" className="block text-sm font-semibold text-blue-950">
                  Heavy Rate (km per Litre)
                </label>
                <input
                  id="s-heavy-kml"
                  type="number"
                  min={1}
                  step="0.5"
                  value={settings.heavy_km_per_litre}
                  onChange={(e) => setSettings({ ...settings, heavy_km_per_litre: e.target.value })}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="s-fuel-pct" className="block text-sm font-semibold text-blue-950">
                  Fuel Mismatch Flag (% of tank)
                </label>
                <input
                  id="s-fuel-pct"
                  type="number"
                  min={1}
                  max={100}
                  step="1"
                  value={settings.fuel_mismatch_threshold_pct}
                  onChange={(e) =>
                    setSettings({ ...settings, fuel_mismatch_threshold_pct: e.target.value })
                  }
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="s-overdue" className="block text-sm font-semibold text-blue-950">
                  Overdue Hire Limit (Hours)
                </label>
                <input
                  id="s-overdue"
                  type="number"
                  min={1}
                  step="1"
                  value={settings.overdue_hire_hours}
                  onChange={(e) => setSettings({ ...settings, overdue_hire_hours: e.target.value })}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 font-mono tabular-nums text-base text-blue-950"
                />
              </div>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={savingSettings || loadingSettings}
              className="cyan-glow-btn min-h-[48px] rounded-xl px-6 py-3 text-base font-semibold disabled:opacity-60"
            >
              {savingSettings ? 'Saving...' : en.settings.saveSettings}
            </button>
          </div>
        </form>
      )}

      {tab === 'users' && canLoadStaffData && (
        <div className="space-y-4">
          {usersErr && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800"
            >
              {usersErr}
            </div>
          )}
          {usersMsg && (
            <div
              role="status"
              className="rounded-xl border border-cyan-300 bg-cyan-50 p-4 text-sm font-medium text-cyan-900"
            >
              {usersMsg}
            </div>
          )}

          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="relative flex-1 max-w-md">
              <Search
                className="pointer-events-none absolute left-3.5 top-1/2 h-5 w-5 -translate-y-1/2 text-cyan-600"
                aria-hidden="true"
              />
              <input
                type="search"
                value={userQuery}
                onChange={(e) => setUserQuery(e.target.value)}
                placeholder="Filter staff by name or username..."
                className="cyan-glow-input block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white pl-11 pr-4 text-base text-blue-950 placeholder:text-blue-400"
              />
            </div>

            <button
              type="button"
              onClick={() => {
                setUsersErr(null);
                setShowCreateUser(true);
              }}
              className="cyan-glow-btn inline-flex min-h-[48px] items-center justify-center gap-2 rounded-xl px-5 py-2.5 text-sm font-semibold whitespace-nowrap shrink-0"
            >
              <Plus className="h-5 w-5" aria-hidden="true" />
              <span>{en.settings.addUser}</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
            {loadingUsers ? (
              <div className="p-6 text-base text-blue-900/70">Loading staff accounts...</div>
            ) : users.length === 0 ? (
              <div className="p-8 text-center text-base text-blue-900/70">
                No staff accounts match your search.
              </div>
            ) : (
              <div className="divide-y divide-blue-100">
                {users.map((u) => (
                  <div
                    key={u.id}
                    className="flex flex-col gap-3 p-4 transition-colors hover:bg-cyan-50/40 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-base font-semibold text-blue-950">{u.full_name}</span>
                        <span aria-hidden="true" className="text-blue-300">·</span>
                        <span className="font-mono text-sm text-blue-800/80">{u.username}</span>
                        {u.id === currentUser.id && (
                          <>
                            <span aria-hidden="true" className="text-blue-300">·</span>
                            <span className="text-xs font-semibold text-cyan-700">You</span>
                          </>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-blue-800/70">
                        <span className="font-medium text-blue-900">{ROLE_LABELS[u.role]}</span>
                        {u.branch && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-semibold text-blue-800">{u.branch}</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        {u.active ? (
                          <span className="inline-flex items-center gap-1 font-medium text-cyan-700">
                            <UserCheck className="h-3.5 w-3.5" aria-hidden="true" />
                            Active
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 font-medium text-red-700">
                            <UserX className="h-3.5 w-3.5" aria-hidden="true" />
                            Disabled
                          </span>
                        )}
                        {u.must_change_pin && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-medium text-amber-700">Must change PIN</span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="font-mono tabular-nums">
                          Added {formatHarareTime(u.created_at)}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 self-start sm:self-center shrink-0">
                      <button
                        type="button"
                        onClick={() => openEditUser(u)}
                        className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 py-2 text-sm font-semibold text-blue-900 whitespace-nowrap"
                      >
                        Manage
                      </button>
                      {u.id !== currentUser.id && (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteUser(u)}
                          aria-label={`Delete staff account ${u.full_name}`}
                          className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-sm font-semibold text-red-700 hover:bg-red-100 whitespace-nowrap"
                        >
                          <Trash2 className="h-4 w-4" aria-hidden="true" />
                          <span>Delete</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === 'recipients' && canLoadAdminData && (
        <div className="space-y-5">
          {recipientsErr && (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800"
            >
              {recipientsErr}
            </div>
          )}
          {recipientsMsg && (
            <div
              role="status"
              className="rounded-xl border border-cyan-300 bg-cyan-50 p-4 text-sm font-medium text-cyan-900"
            >
              {recipientsMsg}
            </div>
          )}

          {renderDevicePushCard()}

          <div className="rounded-2xl border border-blue-200/80 bg-white p-5 space-y-4 shadow-xs">
            <div className="flex items-start gap-3">
              <Bell className="h-5 w-5 text-cyan-600 mt-0.5 shrink-0" aria-hidden="true" />
              <div className="text-sm text-blue-900/80">
                <p className="font-semibold text-blue-950">Alert Delivery Channels</p>
                <p className="mt-1">
                  All active Supervisors and Admins receive in-app inbox alerts automatically.
                  Add Email addresses below to send instant copies when{' '}
                  <code className="font-mono text-xs bg-blue-50 text-blue-900 px-1.5 py-0.5 rounded">RESEND_API_KEY</code>{' '}
                  and{' '}
                  <code className="font-mono text-xs bg-blue-50 text-blue-900 px-1.5 py-0.5 rounded">EMAIL_FROM</code>{' '}
                  are set ({emailConfigured ? 'Email active' : 'Email secret not configured yet'}).
                  WhatsApp numbers can also be pre-registered here for future gateway integration.
                </p>
              </div>
            </div>

            <form
              onSubmit={handleAddRecipient}
              className="grid grid-cols-1 gap-3 border-t border-blue-100 pt-4 sm:grid-cols-4 sm:items-end"
            >
              <div>
                <label htmlFor="rec-user" className="block text-sm font-semibold text-blue-950">
                  Manager
                </label>
                <select
                  id="rec-user"
                  value={recUserId}
                  onChange={(e) => setRecUserId(Number(e.target.value))}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white px-3 text-base text-blue-950"
                >
                  {managers.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.full_name} ({m.role})
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="rec-channel" className="block text-sm font-semibold text-blue-950">
                  Channel
                </label>
                <select
                  id="rec-channel"
                  value={recChannel}
                  onChange={(e) => setRecChannel(e.target.value as NotificationChannel)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white px-3 text-base text-blue-950"
                >
                  <option value="EMAIL">Email</option>
                  <option value="IN_APP">In-App Inbox</option>
                  <option value="WHATSAPP">WhatsApp (Future Stub)</option>
                  <option value="PUSH">Push (Optional)</option>
                </select>
              </div>

              <div>
                <label htmlFor="rec-dest" className="block text-sm font-semibold text-blue-950">
                  {recChannel === 'EMAIL'
                    ? 'Email Address'
                    : recChannel === 'WHATSAPP'
                      ? 'Phone (+263...)'
                      : 'Destination (Optional)'}
                </label>
                <input
                  id="rec-dest"
                  type="text"
                  value={recDestination}
                  onChange={(e) => setRecDestination(e.target.value)}
                  required={recChannel === 'EMAIL' || recChannel === 'WHATSAPP'}
                  placeholder={
                    recChannel === 'EMAIL'
                      ? 'supervisor@company.co.zw'
                      : recChannel === 'WHATSAPP'
                        ? '+263771234567'
                        : 'Browser / App'
                  }
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <button
                type="submit"
                disabled={savingRecipient || managers.length === 0}
                className="cyan-glow-btn min-h-[48px] rounded-xl px-5 text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
              >
                {savingRecipient ? 'Saving...' : 'Save Recipient'}
              </button>
            </form>
          </div>

          <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
            {loadingRecipients ? (
              <div className="p-6 text-base text-blue-900/70">Loading notification recipients...</div>
            ) : recipients.length === 0 ? (
              <div className="p-8 text-center text-base text-blue-900/70">
                No notification channels configured yet.
              </div>
            ) : (
              <div className="divide-y divide-blue-100">
                {recipients.map((r) => (
                  <div
                    key={r.id}
                    className="flex flex-col gap-3 p-4 transition-colors hover:bg-cyan-50/40 sm:flex-row sm:items-center sm:justify-between sm:px-5"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="text-base font-semibold text-blue-950">{r.full_name}</span>
                        <span aria-hidden="true" className="text-blue-300">·</span>
                        <span className="font-mono text-xs font-semibold text-blue-900">{r.channel}</span>
                        <span aria-hidden="true" className="text-blue-300">·</span>
                        <span className={`text-xs font-semibold ${r.active ? 'text-cyan-700' : 'text-red-700'}`}>
                          {r.active ? 'Enabled' : 'Paused'}
                        </span>
                      </div>
                      <div className="text-sm text-blue-900/75 font-mono">
                        {r.destination || 'In-app inbox (automatic for this account)'}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleToggleRecipient(r)}
                        className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap"
                      >
                        {r.active ? 'Pause' : 'Enable'}
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDeleteRecipient(r)}
                        aria-label={`Remove ${r.channel} recipient for ${r.full_name}`}
                        className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-red-200 bg-red-50 text-red-700 hover:bg-red-100"
                      >
                        <Trash2 className="h-4 w-4" aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Create Staff Account Modal */}
      {showCreateUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <h2 className="font-display text-xl font-bold text-blue-950">Add Staff Account</h2>
              <button
                type="button"
                onClick={() => {
                  setShowCreateUser(false);
                  setNewDriverId(null);
                }}
                aria-label="Close"
                className="cyan-glow-outline flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-transparent text-blue-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {newDriverId && (
              <div className="mt-3 rounded-xl border border-cyan-300 bg-cyan-50 p-3 text-xs font-medium text-cyan-950">
                Creating linked Driver login for <span className="font-bold">{newFullName}</span>. Enter a username and temporary PIN/password, then save.
              </div>
            )}

            <form onSubmit={handleCreateUser} className="mt-4 space-y-4">
              <div>
                <label htmlFor="cu-name" className="block text-sm font-semibold text-blue-950">
                  Full Name
                </label>
                <input
                  id="cu-name"
                  type="text"
                  required
                  value={newFullName}
                  onChange={(e) => setNewFullName(e.target.value)}
                  placeholder="e.g. Tendai Moyo"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="cu-username" className="block text-sm font-semibold text-blue-950">
                  Username
                </label>
                <input
                  id="cu-username"
                  type="text"
                  required
                  autoCapitalize="none"
                  value={newUsername}
                  onChange={(e) => setNewUsername(e.target.value)}
                  placeholder="e.g. tendai.moyo"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="cu-role" className="block text-sm font-semibold text-blue-950">
                  Role
                </label>
                <select
                  id="cu-role"
                  value={newRole}
                  onChange={(e) => setNewRole(e.target.value as Role)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white px-3.5 text-base text-blue-950"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="cu-branch" className="block text-sm font-semibold text-blue-950">
                  Assigned Branch / Location (optional)
                </label>
                <input
                  id="cu-branch"
                  type="text"
                  list="staff-branch-suggestions"
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                  placeholder="e.g. Harare Branch, Mutare Branch"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="cu-pin" className="block text-sm font-semibold text-blue-950">
                  Temporary PIN or Password
                </label>
                <input
                  id="cu-pin"
                  type="text"
                  required
                  value={newPin}
                  onChange={(e) => setNewPin(e.target.value)}
                  placeholder="Minimum 4 characters"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
                <p className="mt-1 text-xs text-blue-800/70">
                  The staff member will be forced to change this PIN on first sign-in.
                </p>
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={creatingUser}
                  className="cyan-glow-btn flex-1 min-h-[48px] rounded-xl px-4 text-base font-semibold disabled:opacity-60"
                >
                  {creatingUser ? 'Creating...' : 'Create Account'}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setShowCreateUser(false);
                    setNewDriverId(null);
                  }}
                  className="cyan-glow-outline min-h-[48px] rounded-xl border border-blue-200 px-4 text-base font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Edit Staff Account Modal */}
      {editingUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-blue-200 bg-white p-6 shadow-xl">
            <div className="flex items-center justify-between gap-4">
              <div>
                <h2 className="font-display text-xl font-bold text-blue-950">Manage Staff Account</h2>
                <p className="text-sm font-mono text-blue-800/70">{editingUser.username}</p>
              </div>
              <button
                type="button"
                onClick={() => setEditingUser(null)}
                aria-label="Close"
                className="cyan-glow-outline flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg border border-transparent text-blue-700"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            <form onSubmit={handleUpdateUser} className="mt-4 space-y-4">
              <div>
                <label htmlFor="eu-name" className="block text-sm font-semibold text-blue-950">
                  Full Name
                </label>
                <input
                  id="eu-name"
                  type="text"
                  required
                  value={editFullName}
                  onChange={(e) => setEditFullName(e.target.value)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div>
                <label htmlFor="eu-role" className="block text-sm font-semibold text-blue-950">
                  Role
                </label>
                <select
                  id="eu-role"
                  value={editRole}
                  onChange={(e) => setEditRole(e.target.value as Role)}
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white px-3.5 text-base text-blue-950"
                >
                  {ROLES.map((r) => (
                    <option key={r} value={r}>
                      {ROLE_LABELS[r]}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label htmlFor="eu-branch" className="block text-sm font-semibold text-blue-950">
                  Assigned Branch / Location (optional)
                </label>
                <input
                  id="eu-branch"
                  type="text"
                  list="staff-branch-suggestions"
                  value={editBranch}
                  onChange={(e) => setEditBranch(e.target.value)}
                  placeholder="e.g. Harare Branch, Mutare Branch (leave blank for All)"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div className="flex items-center justify-between rounded-xl border border-blue-200/80 bg-blue-50/40 p-3.5">
                <div>
                  <div className="text-sm font-semibold text-blue-950">Account Active</div>
                  <div className="text-xs text-blue-800/70">Disabled users cannot sign in</div>
                </div>
                <input
                  type="checkbox"
                  checked={editActive}
                  onChange={(e) => setEditActive(e.target.checked)}
                  aria-label="Account active"
                  className="h-6 w-6 rounded border-blue-300 text-cyan-600 accent-cyan-600 focus:ring-cyan-500"
                />
              </div>

              <div>
                <label htmlFor="eu-pin" className="block text-sm font-semibold text-blue-950">
                  Reset PIN (optional)
                </label>
                <input
                  id="eu-pin"
                  type="text"
                  value={editResetPin}
                  onChange={(e) => setEditResetPin(e.target.value)}
                  placeholder="Leave blank to keep current PIN"
                  className="cyan-glow-input mt-1.5 block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                />
              </div>

              <div className="flex gap-3 pt-2">
                <button
                  type="submit"
                  disabled={savingUser}
                  className="cyan-glow-btn flex-1 min-h-[48px] rounded-xl px-4 text-base font-semibold disabled:opacity-60"
                >
                  {savingUser ? 'Saving...' : 'Save Changes'}
                </button>
                <button
                  type="button"
                  onClick={() => setEditingUser(null)}
                  className="cyan-glow-outline min-h-[48px] rounded-xl border border-blue-200 px-4 text-base font-medium text-blue-900"
                >
                  Cancel
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {confirmDeleteUser && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/50 backdrop-blur-xs p-4">
          <div className="w-full max-w-md rounded-2xl border border-red-200 bg-white p-6 shadow-xl space-y-4">
            <div className="flex items-start gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-red-100 text-red-700">
                <Trash2 className="h-5 w-5" aria-hidden="true" />
              </div>
              <div>
                <h2 className="font-display text-lg font-bold text-blue-950">
                  Delete Staff Account {confirmDeleteUser.full_name}?
                </h2>
                <p className="mt-1 text-sm text-slate-600">
                  This permanently removes <strong className="font-mono">{confirmDeleteUser.username}</strong> ({ROLE_LABELS[confirmDeleteUser.role]}). Accounts with recorded trips or checklists cannot be deleted — disable them instead.
                </p>
              </div>
            </div>
            <div className="flex gap-3 pt-1">
              <button
                type="button"
                disabled={deletingUser}
                onClick={() => void handleDeleteUser()}
                className="flex-1 min-h-[44px] rounded-xl bg-red-600 px-4 text-sm font-semibold text-white hover:bg-red-700 disabled:opacity-60"
              >
                {deletingUser ? 'Deleting...' : 'Yes, Delete Account'}
              </button>
              <button
                type="button"
                disabled={deletingUser}
                onClick={() => setConfirmDeleteUser(null)}
                className="cyan-glow-outline min-h-[44px] rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}
      <datalist id="staff-branch-suggestions">
        {Array.from(
          new Set([
            ...knownBranches,
            ...users.map((u) => u.branch).filter((b): b is string => Boolean(b)),
          ])
        ).map((b) => (
          <option key={b} value={b} />
        ))}
      </datalist>
    </div>
  );
};
