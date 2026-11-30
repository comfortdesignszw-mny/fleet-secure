import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  FilePlus2,
  HelpCircle,
  Link2,
  Lock,
  Search,
  Unlink,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { CACHE_KEYS, ONLINE_RECONNECTED_EVENT, readCachedEntry, writeCachedEntry } from '../lib/offlineCache';
import { OFFLINE_SYNCED_EVENT, enqueueOfflineEntry, isLikelyNetworkError } from '../lib/offlineQueue';
import {
  evaluateChecklistVehicleMatch,
  formatHarareTime,
  toHarareYmd,
  type ChecklistSummary,
  type FuelLevel,
  type PlateScanResult,
  type ReleaseSubhirePayload,
  type SubhireReceipt,
  type UserPublic,
  type Vehicle,
} from '../shared/types';
import type { ChecklistPrefill } from './ChecklistsView';
import { DashboardPhotoCapture } from './DashboardPhotoCapture';
import { FuelGaugePicker } from './FuelGaugePicker';
import { LinkChecklistModal } from './LinkChecklistModal';
import { PlateScannerCard } from './PlateScannerCard';

export interface SubhireReleaseChecklistTarget {
  mode: 'return_existing' | 'create_new';
  checklistId?: number;
  mileageIn: number;
  fuelIn: FuelLevel;
  checklistBy: string;
}

interface SubhireReleaseFormProps {
  user: UserPublic;
  initialReceiptId?: number | null;
  externalLinkedChecklist?: ChecklistSummary | null;
  onConsumeExternalLinkedChecklist?: () => void;
  onStartCreateChecklist?: (prefill: ChecklistPrefill) => void;
  onCancel: () => void;
  onSaved: (receipt: SubhireReceipt, vehicle: Vehicle) => void;
  onSavedAndOpenChecklist?: (
    receipt: SubhireReceipt,
    vehicle: Vehicle,
    target: SubhireReleaseChecklistTarget
  ) => void;
  onQueued?: (summaryLabel: string) => void;
}

interface LinkedChecklistBadge {
  id: number;
  hirer_type?: 'renter' | 'owner';
  reg_number: string;
  vehicle_type?: string;
  hirer_name: string;
  hire_date: string;
  created_at?: string;
  status: 'out' | 'completed';
  vehicle_id: number;
}

interface ReleaseDraft {
  receiptId: string;
  mileageOut: string;
  fuelOut: FuelLevel | '';
  checklistBy: string;
  notes: string;
  linkedChecklist: LinkedChecklistBadge | null;
}

const DRAFT_KEY = 'fleet_secure_draft_subhire_release';

export const SubhireReleaseForm: React.FC<SubhireReleaseFormProps> = ({
  user,
  initialReceiptId = null,
  externalLinkedChecklist = null,
  onConsumeExternalLinkedChecklist,
  onStartCreateChecklist,
  onCancel,
  onSaved,
  onSavedAndOpenChecklist,
  onQueued,
}) => {
  const [initialSubhireCache] = useState(() =>
    readCachedEntry<SubhireReceipt[]>(CACHE_KEYS.subhiresActive)
  );
  const [initialChecklistCache] = useState(() =>
    readCachedEntry<ChecklistSummary[]>(CACHE_KEYS.checklistsAll)
  );

  const [activeReceipts, setActiveReceipts] = useState<SubhireReceipt[]>(() =>
    initialSubhireCache ? initialSubhireCache.data.filter((r) => r.status === 'ACTIVE') : []
  );
  const [loading, setLoading] = useState(() => !initialSubhireCache);
  const [showGuide, setShowGuide] = useState(false);
  const [search, setSearch] = useState('');

  const [selectedReceiptId, setSelectedReceiptId] = useState(
    initialReceiptId ? String(initialReceiptId) : ''
  );
  const [mileageOut, setMileageOut] = useState('');
  const [fuelOut, setFuelOut] = useState<FuelLevel | ''>('');
  const [checklistBy, setChecklistBy] = useState(user.full_name);
  const [notes, setNotes] = useState('');
  const [dashboardPhotoOut, setDashboardPhotoOut] = useState<string | null>(null);

  const [openOwnerChecklists, setOpenOwnerChecklists] = useState<ChecklistSummary[]>(() =>
    initialChecklistCache
      ? initialChecklistCache.data.filter((c) => c.status === 'out' && c.hirer_type === 'owner')
      : []
  );
  const [linkedChecklist, setLinkedChecklist] = useState<LinkedChecklistBadge | null>(null);
  const [showLinkModal, setShowLinkModal] = useState(false);

  const [confirming, setConfirming] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submittingWithChecklist, setSubmittingWithChecklist] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Restore local draft on mount
  useEffect(() => {
    try {
      const raw = localStorage.getItem(DRAFT_KEY);
      if (raw) {
        const d = JSON.parse(raw) as Partial<ReleaseDraft>;
        if (!initialReceiptId && d.receiptId) setSelectedReceiptId(d.receiptId);
        if (d.mileageOut !== undefined) setMileageOut(d.mileageOut);
        if (d.fuelOut !== undefined) setFuelOut(d.fuelOut);
        if (d.checklistBy !== undefined) setChecklistBy(d.checklistBy);
        if (d.notes !== undefined) setNotes(d.notes);
        if (d.linkedChecklist !== undefined) setLinkedChecklist(d.linkedChecklist);
      }
    } catch {
      // Ignore draft parse error
    }
  }, [initialReceiptId]);

  useEffect(() => {
    if (initialReceiptId) {
      setSelectedReceiptId(String(initialReceiptId));
    }
  }, [initialReceiptId]);

  // Consume newly created Owner's checklist when returning from ChecklistsView
  useEffect(() => {
    if (!externalLinkedChecklist || externalLinkedChecklist.hirer_type !== 'owner') return;
    setLinkedChecklist({
      id: externalLinkedChecklist.id,
      hirer_type: externalLinkedChecklist.hirer_type,
      reg_number: externalLinkedChecklist.reg_number,
      vehicle_type: externalLinkedChecklist.vehicle_type,
      hirer_name: externalLinkedChecklist.hirer_name,
      hire_date: externalLinkedChecklist.hire_date,
      created_at: externalLinkedChecklist.created_at,
      status: externalLinkedChecklist.status,
      vehicle_id: externalLinkedChecklist.vehicle_id,
    });
    if (externalLinkedChecklist.created_by_name && !checklistBy.trim()) {
      setChecklistBy(externalLinkedChecklist.created_by_name);
    }
    onConsumeExternalLinkedChecklist?.();
  }, [externalLinkedChecklist, checklistBy, onConsumeExternalLinkedChecklist]);

  // Persist draft
  useEffect(() => {
    const draft: ReleaseDraft = {
      receiptId: selectedReceiptId,
      mileageOut,
      fuelOut,
      checklistBy,
      notes,
      linkedChecklist,
    };
    try {
      localStorage.setItem(DRAFT_KEY, JSON.stringify(draft));
    } catch {
      // Ignore storage errors
    }
  }, [selectedReceiptId, mileageOut, fuelOut, checklistBy, notes, linkedChecklist]);

  useEffect(() => {
    let active = true;
    const load = (showSpinner: boolean) => {
      if (showSpinner) setLoading(true);
      Promise.all([
        api.listSubhires(100, 'ACTIVE'),
        api.listChecklists({ status: 'out', hirer_type: 'owner', limit: 100 }).catch(() => ({
          items: [] as ChecklistSummary[],
          total: 0,
        })),
      ])
        .then(([sRes, cRes]) => {
          if (!active) return;
          setActiveReceipts(sRes.items);
          setOpenOwnerChecklists(cRes.items);
          writeCachedEntry<SubhireReceipt[]>(CACHE_KEYS.subhiresActive, sRes.items);
          if (!selectedReceiptId && sRes.items.length === 1) {
            const only = sRes.items[0];
            setSelectedReceiptId(String(only.id));
          }
        })
        .catch((err) => {
          if (!active) return;
          const cachedSub = readCachedEntry<SubhireReceipt[]>(CACHE_KEYS.subhiresActive);
          const cachedChk = readCachedEntry<ChecklistSummary[]>(CACHE_KEYS.checklistsAll);
          if (cachedSub) {
            setActiveReceipts(cachedSub.data.filter((r) => r.status === 'ACTIVE'));
          } else {
            setError(
              err instanceof ApiError ? err.message : 'Could not load active subhired vehicles.'
            );
          }
          if (cachedChk) {
            setOpenOwnerChecklists(
              cachedChk.data.filter((c) => c.status === 'out' && c.hirer_type === 'owner')
            );
          }
        })
        .finally(() => {
          if (active) setLoading(false);
        });
    };

    load(!initialSubhireCache);
    const onRefresh = () => load(false);
    window.addEventListener(ONLINE_RECONNECTED_EVENT, onRefresh);
    window.addEventListener(OFFLINE_SYNCED_EVENT, onRefresh);
    return () => {
      active = false;
      window.removeEventListener(ONLINE_RECONNECTED_EVENT, onRefresh);
      window.removeEventListener(OFFLINE_SYNCED_EVENT, onRefresh);
    };
  }, [selectedReceiptId, initialSubhireCache]);

  const filteredReceipts = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return activeReceipts;
    return activeReceipts.filter((r) =>
      `${r.id} ${r.reg_number} ${r.make_model} ${r.vehicle_type} ${r.subhirer_name} ${r.representative}`
        .toLowerCase()
        .includes(q)
    );
  }, [activeReceipts, search]);

  const selectedReceipt = useMemo(
    () => activeReceipts.find((r) => String(r.id) === selectedReceiptId) ?? null,
    [activeReceipts, selectedReceiptId]
  );

  // Auto-populate suggested odometer/fuel and matching Owner checklist when a receipt is chosen
  const handleSelectReceipt = (nextId: string) => {
    setSelectedReceiptId(nextId);
    setError(null);
    const rec = activeReceipts.find((r) => String(r.id) === nextId);
    if (!rec) return;

    const baselineOdo = Math.max(
      rec.received_mileage,
      rec.vehicle_current_mileage ?? rec.received_mileage
    );
    setMileageOut(String(baselineOdo));
    if (!fuelOut && (rec.vehicle_current_fuel || rec.fuel_level)) {
      setFuelOut(rec.vehicle_current_fuel || rec.fuel_level);
    }

    if (rec.checklist_id) {
      const openMatch = openOwnerChecklists.find((c) => c.id === rec.checklist_id);
      if (openMatch) {
        setLinkedChecklist({
          id: openMatch.id,
          hirer_type: openMatch.hirer_type,
          reg_number: openMatch.reg_number,
          vehicle_type: openMatch.vehicle_type,
          hirer_name: openMatch.hirer_name,
          hire_date: openMatch.hire_date,
          created_at: openMatch.created_at,
          status: openMatch.status,
          vehicle_id: openMatch.vehicle_id,
        });
      } else {
        setLinkedChecklist({
          id: rec.checklist_id,
          hirer_type: rec.checklist_hirer_type ?? 'owner',
          reg_number: rec.reg_number,
          vehicle_type: rec.vehicle_type,
          hirer_name: rec.checklist_hirer_name ?? rec.subhirer_name,
          hire_date: toHarareYmd(rec.received_at),
          status: rec.checklist_status ?? 'out',
          vehicle_id: rec.vehicle_id,
        });
      }
    } else {
      const recDateYmd = toHarareYmd(rec.received_at);
      const matched = openOwnerChecklists.find(
        (c) =>
          evaluateChecklistVehicleMatch(c, {
            expectedHirerType: 'owner',
            partyName: rec.subhirer_name,
            regNumber: rec.reg_number,
            vehicleType: rec.vehicle_type,
            logDateYmd: recDateYmd,
          }).matched
      );
      setLinkedChecklist(
        matched
          ? {
              id: matched.id,
              hirer_type: matched.hirer_type,
              reg_number: matched.reg_number,
              vehicle_type: matched.vehicle_type,
              hirer_name: matched.hirer_name,
              hire_date: matched.hire_date,
              created_at: matched.created_at,
              status: matched.status,
              vehicle_id: matched.vehicle_id,
            }
          : null
      );
    }
  };

  // Also ensure auto-selected initial receipt populates linkedChecklist & mileageOut cleanly once loaded
  useEffect(() => {
    if (!selectedReceipt) return;
    if (mileageOut === '') {
      const baseline = Math.max(
        selectedReceipt.received_mileage,
        selectedReceipt.vehicle_current_mileage ?? selectedReceipt.received_mileage
      );
      setMileageOut(String(baseline));
    }
    if (!linkedChecklist && selectedReceipt.checklist_id) {
      const found = openOwnerChecklists.find((c) => c.id === selectedReceipt.checklist_id);
      setLinkedChecklist(
        found
          ? {
              id: found.id,
              hirer_type: found.hirer_type,
              reg_number: found.reg_number,
              vehicle_type: found.vehicle_type,
              hirer_name: found.hirer_name,
              hire_date: found.hire_date,
              created_at: found.created_at,
              status: found.status,
              vehicle_id: found.vehicle_id,
            }
          : {
              id: selectedReceipt.checklist_id,
              hirer_type: selectedReceipt.checklist_hirer_type ?? 'owner',
              reg_number: selectedReceipt.reg_number,
              vehicle_type: selectedReceipt.vehicle_type,
              hirer_name: selectedReceipt.checklist_hirer_name ?? selectedReceipt.subhirer_name,
              hire_date: toHarareYmd(selectedReceipt.received_at),
              status: selectedReceipt.checklist_status ?? 'out',
              vehicle_id: selectedReceipt.vehicle_id,
            }
      );
    } else if (!linkedChecklist && openOwnerChecklists.length > 0) {
      const recDateYmd = toHarareYmd(selectedReceipt.received_at);
      const autoFound = openOwnerChecklists.find(
        (c) =>
          evaluateChecklistVehicleMatch(c, {
            expectedHirerType: 'owner',
            partyName: selectedReceipt.subhirer_name,
            regNumber: selectedReceipt.reg_number,
            vehicleType: selectedReceipt.vehicle_type,
            logDateYmd: recDateYmd,
          }).matched
      );
      if (autoFound) {
        setLinkedChecklist({
          id: autoFound.id,
          hirer_type: autoFound.hirer_type,
          reg_number: autoFound.reg_number,
          vehicle_type: autoFound.vehicle_type,
          hirer_name: autoFound.hirer_name,
          hire_date: autoFound.hire_date,
          created_at: autoFound.created_at,
          status: autoFound.status,
          vehicle_id: autoFound.vehicle_id,
        });
      }
    }
  }, [selectedReceipt, openOwnerChecklists, mileageOut, linkedChecklist]);

  const distanceCovered = useMemo(() => {
    if (!selectedReceipt || mileageOut === '') return null;
    const m = Number(mileageOut);
    if (!Number.isInteger(m) || m < selectedReceipt.received_mileage) return null;
    return m - selectedReceipt.received_mileage;
  }, [selectedReceipt, mileageOut]);

  const validateReleaseInputs = (): boolean => {
    setError(null);
    if (!selectedReceipt) {
      setError('Select an active subhired vehicle to release back to its owner.');
      return false;
    }
    if (selectedReceipt.open_trip_id) {
      setError(
        `This vehicle is still out on Trip #${selectedReceipt.open_trip_id}. Record the trip return first before releasing it back to ${selectedReceipt.subhirer_name}.`
      );
      return false;
    }
    const mOut = Number(mileageOut);
    if (mileageOut === '' || !Number.isInteger(mOut) || mOut < 0) {
      setError('Enter the Mileage Out when releasing as a whole number.');
      return false;
    }
    if (mOut < selectedReceipt.received_mileage) {
      setError(
        `Mileage Out (${mOut.toLocaleString()} km) cannot be less than Mileage In when received (${selectedReceipt.received_mileage.toLocaleString()} km).`
      );
      return false;
    }
    if (!fuelOut) {
      setError('Tap the Fuel Out gauge level when releasing the vehicle to the owner.');
      return false;
    }
    if (!checklistBy.trim()) {
      setError('Enter who completed the closing release checklist.');
      return false;
    }
    return true;
  };

  const validateAndConfirm = (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateReleaseInputs()) return;
    setConfirming(true);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const openOwnerChecklistCreation = () => {
    if (!selectedReceipt || !onStartCreateChecklist) return;
    onStartCreateChecklist({
      subhire_id: selectedReceipt.id,
      vehicle_id: selectedReceipt.vehicle_id,
      vehicle_reg: selectedReceipt.reg_number,
      vehicle_make_model: selectedReceipt.make_model,
      vehicle_type: selectedReceipt.vehicle_type,
      hirer_type: 'owner',
      hirer_name: selectedReceipt.subhirer_name,
      representative: selectedReceipt.representative,
      cell: selectedReceipt.phone,
      hire_date: toHarareYmd(selectedReceipt.received_at),
      mileage_out: selectedReceipt.received_mileage,
      fuel_out: selectedReceipt.fuel_level,
      returnTarget: { kind: 'SUBHIRE_RELEASE', receiptId: selectedReceipt.id },
    });
  };

  const executeReleaseSave = async (openChecklistAfter: boolean) => {
    if (!validateReleaseInputs() || !selectedReceipt || !fuelOut) return;

    if (openChecklistAfter) {
      setSubmittingWithChecklist(true);
    } else {
      setSubmitting(true);
    }
    setError(null);

    const deviceTime = new Date().toISOString();
    const payload: ReleaseSubhirePayload = {
      release_mileage: Number(mileageOut),
      fuel_out: fuelOut,
      closing_checklist_by: checklistBy.trim(),
      checklist_id: linkedChecklist ? linkedChecklist.id : null,
      notes: notes.trim(),
      dashboard_photo_out: dashboardPhotoOut,
      device_time: deviceTime,
    };
    const summaryLabel = `Release Subhired · ${selectedReceipt.reg_number} → ${selectedReceipt.subhirer_name}`;

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      enqueueOfflineEntry({
        kind: 'SUBHIRE_RELEASE',
        summaryLabel,
        createdAtDevice: deviceTime,
        payload: { receipt_id: selectedReceipt.id, payload },
      });
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // Ignore
      }
      setSubmitting(false);
      setSubmittingWithChecklist(false);
      onQueued?.(summaryLabel);
      return;
    }

    try {
      const res = await api.releaseSubhire(selectedReceipt.id, payload);
      try {
        localStorage.removeItem(DRAFT_KEY);
      } catch {
        // Ignore
      }

      if (openChecklistAfter && onSavedAndOpenChecklist) {
        const targetChecklistId = linkedChecklist?.id ?? res.receipt.checklist_id ?? null;
        if (targetChecklistId) {
          onSavedAndOpenChecklist(res.receipt, res.vehicle, {
            mode: 'return_existing',
            checklistId: targetChecklistId,
            mileageIn: Number(mileageOut),
            fuelIn: fuelOut,
            checklistBy: checklistBy.trim(),
          });
        } else {
          onSavedAndOpenChecklist(res.receipt, res.vehicle, {
            mode: 'create_new',
            mileageIn: Number(mileageOut),
            fuelIn: fuelOut,
            checklistBy: checklistBy.trim(),
          });
        }
        return;
      }

      onSaved(res.receipt, res.vehicle);
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        enqueueOfflineEntry({
          kind: 'SUBHIRE_RELEASE',
          summaryLabel,
          createdAtDevice: deviceTime,
          payload: { receipt_id: selectedReceipt.id, payload },
        });
        try {
          localStorage.removeItem(DRAFT_KEY);
        } catch {
          // Ignore
        }
        onQueued?.(summaryLabel);
      } else {
        setConfirming(false);
        setError(err instanceof ApiError ? err.message : 'Could not save subhire release.');
      }
    } finally {
      setSubmitting(false);
      setSubmittingWithChecklist(false);
    }
  };

  if (confirming && selectedReceipt && fuelOut) {
    const hasOpenOwnerChecklist = linkedChecklist && linkedChecklist.status === 'out';
    const hasCompletedOwnerChecklist = linkedChecklist && linkedChecklist.status === 'completed';

    return (
      <div className="mx-auto max-w-2xl space-y-6">
        <div className="cyan-glow-card rounded-2xl border border-blue-200/80 bg-white p-6 space-y-5">
          <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-900">
            <Lock className="mt-0.5 h-5 w-5 shrink-0 text-amber-700" aria-hidden="true" />
            <div>
              <div className="font-semibold">Confirm Subhire Release to Owner</div>
              <div className="mt-0.5">
                This completes subhire receipt #{selectedReceipt.id}, logs Mileage Out and Fuel Out, and closes the subhired fleet assignment for{' '}
                <span className="font-mono font-semibold">{selectedReceipt.reg_number}</span>.
              </div>
            </div>
          </div>

          <h1 className="font-display text-2xl font-bold text-blue-950">
            Confirm Release Subhirer Vehicle to Owner
          </h1>

          <dl className="divide-y divide-blue-100 text-base">
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Subhirer / Owner</dt>
              <dd className="font-semibold text-blue-950 text-right">
                {selectedReceipt.subhirer_name}
                {selectedReceipt.representative ? ` · Rep: ${selectedReceipt.representative}` : ''}
              </dd>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Vehicle</dt>
              <dd className="font-semibold text-blue-950 text-right">
                <span className="font-mono">{selectedReceipt.reg_number}</span> · {selectedReceipt.make_model} ({selectedReceipt.vehicle_type})
              </dd>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Received Date &amp; Time</dt>
              <dd className="font-mono text-sm text-slate-800 text-right">
                {formatHarareTime(selectedReceipt.received_at)}
              </dd>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Mileage In → Mileage Out</dt>
              <dd className="font-mono tabular-nums font-bold text-blue-950 text-right">
                {selectedReceipt.received_mileage.toLocaleString()} → {Number(mileageOut).toLocaleString()} km
                {distanceCovered !== null && (
                  <span className="ml-2 text-xs font-semibold text-cyan-700">
                    (+{distanceCovered.toLocaleString()} km)
                  </span>
                )}
              </dd>
            </div>
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Fuel In → Fuel Out</dt>
              <dd className="font-mono font-bold text-cyan-700 text-right">
                {selectedReceipt.fuel_level} → {fuelOut}
              </dd>
            </div>
            {dashboardPhotoOut && (
              <div className="py-3 flex items-center justify-between gap-4">
                <dt className="text-slate-500">Release dashboard photo</dt>
                <dd className="flex items-center gap-2">
                  <img
                    src={dashboardPhotoOut}
                    alt="Release dashboard evidence"
                    className="h-12 w-16 rounded-lg border border-blue-200 object-cover"
                  />
                  <span className="text-xs font-medium text-emerald-700">Attached</span>
                </dd>
              </div>
            )}
            <div className="py-3 flex justify-between gap-4">
              <dt className="text-slate-500">Closing Checklist Done By</dt>
              <dd className="font-semibold text-blue-950 text-right">{checklistBy.trim()}</dd>
            </div>
            {notes.trim() && (
              <div className="py-3 flex justify-between gap-4">
                <dt className="text-slate-500">Release Notes</dt>
                <dd className="text-slate-800 text-right">{notes.trim()}</dd>
              </div>
            )}
          </dl>

          {/* Relevant Owner's Checklist Prompt */}
          <div
            className={`rounded-xl border p-4 space-y-2.5 text-sm ${
              hasOpenOwnerChecklist
                ? 'border-cyan-300 bg-cyan-50/70 text-blue-950'
                : hasCompletedOwnerChecklist
                  ? 'border-emerald-200 bg-emerald-50/70 text-emerald-950'
                  : 'border-amber-300 bg-amber-50/80 text-amber-950'
            }`}
          >
            <div className="flex items-start gap-2.5">
              <ClipboardCheck className="mt-0.5 h-5 w-5 shrink-0 text-cyan-700" aria-hidden="true" />
              <div className="space-y-1">
                <div className="font-bold">
                  {hasOpenOwnerChecklist
                    ? `Owner's Checklist #${linkedChecklist.id} Ready to Complete & Close`
                    : hasCompletedOwnerChecklist
                      ? `Owner's Checklist #${linkedChecklist.id} Already Completed`
                      : "Owner's Checklist Prompt"}
                </div>
                <p className="text-xs leading-relaxed">
                  {hasOpenOwnerChecklist
                    ? `Confirm & save this release, then complete the Stage 2 release inspection & Owner signatures on Checklist #${linkedChecklist.id}.`
                    : hasCompletedOwnerChecklist
                      ? `Linked Owner's Checklist #${linkedChecklist.id} is already signed and closed. You can review or print it after saving.`
                      : `No Owner's Checklist is linked to this subhire yet. You can save the release and complete a new Owner's Checklist right away, or link an existing one now.`}
                </p>
              </div>
            </div>

            {!hasCompletedOwnerChecklist && (
              <div className="flex flex-wrap gap-2 pl-7">
                <button
                  type="button"
                  onClick={() => setShowLinkModal(true)}
                  className="inline-flex min-h-[38px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 hover:bg-blue-50"
                >
                  <Link2 className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                  <span>{linkedChecklist ? "Change Linked Owner's Checklist" : "Link Owner's Checklist"}</span>
                </button>
              </div>
            )}
          </div>

          <div className="flex flex-col gap-3 pt-2">
            {onSavedAndOpenChecklist && !hasCompletedOwnerChecklist && (
              <button
                type="button"
                disabled={submitting || submittingWithChecklist}
                onClick={() => void executeReleaseSave(true)}
                className="cyan-glow-btn min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl px-5 text-base font-semibold disabled:opacity-60"
              >
                <ClipboardCheck className="h-5 w-5" aria-hidden="true" />
                <span>
                  {submittingWithChecklist
                    ? 'Saving Release...'
                    : hasOpenOwnerChecklist
                      ? `Confirm, Save Release & Complete Checklist #${linkedChecklist.id}`
                      : "Confirm, Save Release & Create Owner's Checklist"}
                </span>
              </button>
            )}
            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="button"
                disabled={submitting || submittingWithChecklist}
                onClick={() => void executeReleaseSave(false)}
                className={`${
                  onSavedAndOpenChecklist && !hasCompletedOwnerChecklist
                    ? 'cyan-glow-outline border border-blue-200 bg-white text-blue-950'
                    : 'cyan-glow-btn'
                } flex-1 min-h-[50px] inline-flex items-center justify-center gap-2 rounded-xl px-5 text-sm sm:text-base font-semibold disabled:opacity-60`}
              >
                <CheckCircle2 className="h-5 w-5" aria-hidden="true" />
                <span>
                  {submitting ? 'Saving Release...' : 'Confirm & Save Release Only'}
                </span>
              </button>
              <button
                type="button"
                disabled={submitting || submittingWithChecklist}
                onClick={() => setConfirming(false)}
                className="cyan-glow-outline min-h-[50px] rounded-xl border border-blue-200 bg-white px-5 text-sm sm:text-base font-medium text-blue-900"
              >
                Go Back &amp; Edit
              </button>
            </div>
          </div>
        </div>

        {showLinkModal && (
          <LinkChecklistModal
            hirerType="owner"
            vehicleId={selectedReceipt.vehicle_id}
            regNumber={selectedReceipt.reg_number}
            vehicleType={selectedReceipt.vehicle_type}
            partyName={selectedReceipt.subhirer_name}
            logDateYmd={toHarareYmd(selectedReceipt.received_at)}
            selectedChecklistId={linkedChecklist?.id ?? null}
            onSelect={(chk) => {
              setLinkedChecklist({
                id: chk.id,
                hirer_type: chk.hirer_type,
                reg_number: chk.reg_number,
                vehicle_type: chk.vehicle_type,
                hirer_name: chk.hirer_name,
                hire_date: chk.hire_date,
                created_at: chk.created_at,
                status: chk.status,
                vehicle_id: chk.vehicle_id,
              });
              setShowLinkModal(false);
            }}
            onCreateNew={() => {
              setShowLinkModal(false);
              openOwnerChecklistCreation();
            }}
            onClose={() => setShowLinkModal(false)}
          />
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div className="flex items-center justify-between gap-3">
        <button
          type="button"
          onClick={onCancel}
          className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900"
        >
          <ArrowLeft className="h-4 w-4 text-cyan-600" aria-hidden="true" />
          <span>Back</span>
        </button>
      </div>

      {/* Collapsible How to fill this in */}
      <div className="cyan-glow-card rounded-2xl border border-blue-200/80 bg-white">
        <button
          type="button"
          onClick={() => setShowGuide((v) => !v)}
          className="flex w-full min-h-[52px] items-center justify-between gap-3 px-5 py-3 text-left"
        >
          <span className="inline-flex items-center gap-2 text-sm font-semibold text-blue-950">
            <HelpCircle className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>How to release a subhirer vehicle</span>
          </span>
          {showGuide ? (
            <ChevronUp className="h-5 w-5 text-cyan-600" aria-hidden="true" />
          ) : (
            <ChevronDown className="h-5 w-5 text-cyan-600" aria-hidden="true" />
          )}
        </button>
        {showGuide && (
          <ol className="border-t border-blue-100 px-5 py-4 text-sm text-slate-700 space-y-1.5 list-decimal pl-9">
            <li>Pick the open received subhirer vehicle below to load its intake date, owner, vehicle type, reg number, Mileage In, and Fuel In.</li>
            <li>Enter the dashboard odometer reading as <strong>Mileage Out</strong> when handing the vehicle back to its owner.</li>
            <li>Tap the matching level on the <strong>Fuel Out</strong> gauge.</li>
            <li>Link or complete the matching <strong>Owner&apos;s Checklist</strong> so both signatures and A4 release records stay complete.</li>
          </ol>
        )}
      </div>

      <form
        onSubmit={validateAndConfirm}
        className="rounded-2xl border border-blue-200/80 bg-white p-6 space-y-6 shadow-xs"
      >
        <div>
          <h1 className="font-display text-2xl font-bold text-blue-950">
            Release Subhirer Vehicle to the Owner
          </h1>
          <div className="mt-2 inline-flex items-center gap-2 text-sm text-slate-600">
            <Clock className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Release date &amp; time: Locked and recorded automatically by server on save</span>
          </div>
        </div>

        {error && (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800"
          >
            {error}
          </div>
        )}

        {loading ? (
          <div className="py-6 text-base text-slate-500">
            Loading open received subhirer vehicles...
          </div>
        ) : activeReceipts.length === 0 ? (
          <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-6 text-center space-y-3">
            <p className="text-base text-slate-700">
              There are no active received subhirer vehicles awaiting release right now.
            </p>
            <button
              type="button"
              onClick={onCancel}
              className="cyan-glow-btn min-h-[48px] rounded-xl px-5 text-sm font-semibold"
            >
              Back to Home
            </button>
          </div>
        ) : (
          <>
            <PlateScannerCard
              mode="SUBHIRE_RELEASE"
              onMatchedVehicle={(res: PlateScanResult) => {
                const match = activeReceipts.find(
                  (r) =>
                    (res.active_subhire && r.id === res.active_subhire.id) ||
                    (res.matched_vehicle && r.vehicle_id === res.matched_vehicle.id)
                );
                if (match) {
                  handleSelectReceipt(String(match.id));
                } else if (res.matched_vehicle) {
                  setError(
                    `Scanned plate ${res.matched_vehicle.reg_number} has no active received subhire awaiting release.`
                  );
                }
              }}
            />

            {/* Open Subhire Receipt Picker */}
            <div className="space-y-2.5">
              <label htmlFor="rel-subhire" className="block text-sm font-semibold text-blue-950">
                Select Active Received Subhired Vehicle ({activeReceipts.length} open)
              </label>
              {activeReceipts.length > 3 && (
                <div className="relative">
                  <Search
                    className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-cyan-600"
                    aria-hidden="true"
                  />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Filter by reg number, subhirer / owner, or model..."
                    className="cyan-glow-input block w-full min-h-[42px] rounded-xl border border-blue-200 pl-10 pr-3 text-sm text-blue-950"
                  />
                </div>
              )}
              <select
                id="rel-subhire"
                value={selectedReceiptId}
                onChange={(e) => handleSelectReceipt(e.target.value)}
                required
                className="cyan-glow-input block w-full min-h-[48px] rounded-xl border border-blue-200 bg-white px-3.5 text-base text-blue-950"
              >
                <option value="">Choose received subhired vehicle to release...</option>
                {filteredReceipts.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.reg_number} — {r.make_model} ({r.vehicle_type}) · Owner: {r.subhirer_name}
                  </option>
                ))}
              </select>
            </div>

            {selectedReceipt && (
              <>
                {/* Pre-filled Intake Details Card */}
                <div className="rounded-xl border border-cyan-200 bg-blue-50/50 p-4 space-y-2.5 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-bold text-blue-950">
                      Received Intake Details · Receipt #{selectedReceipt.id}
                    </span>
                    <span className="rounded-md bg-cyan-100 px-2 py-0.5 text-xs font-semibold text-cyan-900">
                      ACTIVE SUBHIRE
                    </span>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-slate-700">
                    <div>
                      <span className="text-slate-500">Subhirer / Owner:</span>{' '}
                      <strong className="text-blue-950">{selectedReceipt.subhirer_name}</strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Vehicle Type &amp; Model:</span>{' '}
                      <strong className="text-blue-950">
                        {selectedReceipt.vehicle_type} · {selectedReceipt.make_model}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Registration:</span>{' '}
                      <strong className="font-mono text-blue-950">{selectedReceipt.reg_number}</strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Received Date &amp; Time:</span>{' '}
                      <strong className="font-mono text-xs text-blue-950">
                        {formatHarareTime(selectedReceipt.received_at)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Mileage In (Received):</span>{' '}
                      <strong className="font-mono tabular-nums text-cyan-800">
                        {selectedReceipt.received_mileage.toLocaleString()} km
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Fuel In (Received):</span>{' '}
                      <strong className="font-mono text-cyan-800">
                        {selectedReceipt.fuel_level}
                      </strong>
                    </div>
                    <div>
                      <span className="text-slate-500">Intake Checklist By:</span>{' '}
                      <span className="font-medium text-slate-900">
                        {selectedReceipt.opening_checklist_by}
                      </span>
                    </div>
                    {selectedReceipt.vehicle_current_mileage !== undefined && (
                      <div>
                        <span className="text-slate-500">Current Fleet Odometer:</span>{' '}
                        <span className="font-mono tabular-nums font-medium text-slate-900">
                          {selectedReceipt.vehicle_current_mileage.toLocaleString()} km
                        </span>
                      </div>
                    )}
                  </div>
                </div>

                {selectedReceipt.open_trip_id && (
                  <div
                    role="alert"
                    className="flex items-start gap-2.5 rounded-xl border border-red-300 bg-red-50 p-4 text-sm text-red-900"
                  >
                    <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" aria-hidden="true" />
                    <div>
                      <div className="font-bold">Ongoing Trip Active (Trip #{selectedReceipt.open_trip_id})</div>
                      <p className="mt-0.5 text-xs">
                        This subhired vehicle is still dispatched on an ongoing trip. Record its trip return first before releasing it back to {selectedReceipt.subhirer_name}.
                      </p>
                    </div>
                  </div>
                )}

                {/* Mileage Out */}
                <div>
                  <label htmlFor="rel-mileage-out" className="block text-sm font-semibold text-blue-950">
                    Mileage Out (when releasing to owner, km) *
                  </label>
                  <input
                    id="rel-mileage-out"
                    type="number"
                    inputMode="numeric"
                    min={selectedReceipt.received_mileage}
                    step="1"
                    required
                    value={mileageOut}
                    onChange={(e) => setMileageOut(e.target.value)}
                    placeholder={`Must be ${selectedReceipt.received_mileage.toLocaleString()} or higher`}
                    className="cyan-glow-input mt-1.5 block w-full min-h-[52px] rounded-xl border border-blue-200 px-4 font-mono tabular-nums text-lg font-semibold text-blue-950"
                  />
                  {distanceCovered !== null && (
                    <div className="mt-1.5 text-xs font-mono text-cyan-800">
                      Distance used while in fleet: +{distanceCovered.toLocaleString()} km (In:{' '}
                      {selectedReceipt.received_mileage.toLocaleString()} km → Out:{' '}
                      {Number(mileageOut).toLocaleString()} km)
                    </div>
                  )}
                </div>

                {/* Fuel Out */}
                <FuelGaugePicker
                  label="Fuel Out (level when releasing to owner)"
                  value={fuelOut}
                  onChange={(lvl) => setFuelOut(lvl)}
                />

                {/* Release Dashboard Odometer & Fuel Photo Evidence */}
                <DashboardPhotoCapture
                  label="Release dashboard photo (mileage & fuel)"
                  value={dashboardPhotoOut}
                  onChange={setDashboardPhotoOut}
                />

                {/* Closing checklist + Owner Checklist Prompt */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label htmlFor="rel-checklist-by" className="block text-sm font-semibold text-blue-950">
                      Closing / Release checklist done by
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowLinkModal(true)}
                      className="cyan-glow-outline inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-cyan-300 bg-cyan-50/70 px-3 text-xs font-semibold text-blue-950"
                    >
                      <Link2 className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                      <span>
                        {linkedChecklist ? "Change Linked Owner's Checklist" : "Link Owner's Checklist"}
                      </span>
                    </button>
                  </div>
                  <input
                    id="rel-checklist-by"
                    type="text"
                    required
                    value={checklistBy}
                    onChange={(e) => setChecklistBy(e.target.value)}
                    placeholder="Name of person completing the release inspection"
                    className="cyan-glow-input block w-full min-h-[48px] rounded-xl border border-blue-200 px-3.5 text-base text-blue-950"
                  />

                  {linkedChecklist ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-xs text-emerald-950">
                      <span>
                        Linked Owner&apos;s Checklist{' '}
                        <strong className="font-mono">
                          #{linkedChecklist.id} · {linkedChecklist.reg_number}
                        </strong>{' '}
                        ({linkedChecklist.hirer_name} ·{' '}
                        {linkedChecklist.status === 'completed' ? 'Completed' : 'Open — Ready to Complete Release'})
                      </span>
                      <button
                        type="button"
                        onClick={() => setLinkedChecklist(null)}
                        className="inline-flex items-center gap-1 font-semibold text-red-700 hover:underline"
                      >
                        <Unlink className="h-3.5 w-3.5" aria-hidden="true" />
                        <span>Unlink</span>
                      </button>
                    </div>
                  ) : (
                    <div className="rounded-xl border border-amber-300 bg-amber-50/80 p-3.5 space-y-2 text-xs text-amber-950">
                      <div className="flex items-start gap-2">
                        <ClipboardCheck className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" aria-hidden="true" />
                        <span>
                          <strong>Owner&apos;s Checklist Prompt:</strong> Link an existing Owner&apos;s Checklist for{' '}
                          <span className="font-mono font-semibold">{selectedReceipt.reg_number}</span> or create one so intake &amp; release condition and Owner sign-offs are recorded.
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-2 pl-6">
                        <button
                          type="button"
                          onClick={() => setShowLinkModal(true)}
                          className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-amber-300 bg-white px-2.5 text-xs font-semibold text-amber-950 hover:bg-amber-100"
                        >
                          <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                          <span>Link Checklist</span>
                        </button>
                        {onStartCreateChecklist && (
                          <button
                            type="button"
                            onClick={openOwnerChecklistCreation}
                            className="inline-flex min-h-[34px] items-center gap-1 rounded-lg border border-cyan-300 bg-cyan-50 px-2.5 text-xs font-semibold text-blue-950 hover:bg-cyan-100"
                          >
                            <FilePlus2 className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                            <span>Create Owner&apos;s Checklist</span>
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Release Notes */}
                <div>
                  <label htmlFor="rel-notes" className="block text-sm font-semibold text-blue-950">
                    Release notes (optional)
                  </label>
                  <textarea
                    id="rel-notes"
                    rows={2}
                    value={notes}
                    onChange={(e) => setNotes(e.target.value)}
                    placeholder="Condition upon handover back to owner, remarks..."
                    className="cyan-glow-input mt-1.5 block w-full rounded-xl border border-blue-200 p-3.5 text-base text-blue-950"
                  />
                </div>

                <div className="flex flex-col sm:flex-row gap-3">
                  {onSavedAndOpenChecklist && (!linkedChecklist || linkedChecklist.status === 'out') && (
                    <button
                      type="button"
                      disabled={Boolean(selectedReceipt.open_trip_id) || submittingWithChecklist || submitting}
                      onClick={() => void executeReleaseSave(true)}
                      className="cyan-glow-btn flex-1 min-h-[52px] inline-flex items-center justify-center gap-2 rounded-xl px-4 text-sm sm:text-base font-semibold disabled:opacity-60"
                    >
                      <ClipboardCheck className="h-5 w-5" aria-hidden="true" />
                      <span>
                        {submittingWithChecklist
                          ? 'Saving Release...'
                          : linkedChecklist
                            ? `Save Release & Complete Checklist #${linkedChecklist.id}`
                            : "Save Release & Complete Owner's Checklist"}
                      </span>
                    </button>
                  )}
                  <button
                    type="submit"
                    disabled={Boolean(selectedReceipt.open_trip_id) || submittingWithChecklist || submitting}
                    className={`${
                      onSavedAndOpenChecklist && (!linkedChecklist || linkedChecklist.status === 'out')
                        ? 'cyan-glow-outline border border-blue-200 bg-white text-blue-950'
                        : 'cyan-glow-btn flex-1'
                    } min-h-[52px] rounded-xl px-5 text-sm sm:text-base font-semibold disabled:opacity-60`}
                  >
                    Review &amp; Save Release
                  </button>
                </div>
              </>
            )}
          </>
        )}
      </form>

      {showLinkModal && selectedReceipt && (
        <LinkChecklistModal
          hirerType="owner"
          vehicleId={selectedReceipt.vehicle_id}
          regNumber={selectedReceipt.reg_number}
          vehicleType={selectedReceipt.vehicle_type}
          partyName={selectedReceipt.subhirer_name}
          logDateYmd={toHarareYmd(selectedReceipt.received_at)}
          selectedChecklistId={linkedChecklist?.id ?? null}
          onSelect={(chk) => {
            setLinkedChecklist({
              id: chk.id,
              hirer_type: chk.hirer_type,
              reg_number: chk.reg_number,
              vehicle_type: chk.vehicle_type,
              hirer_name: chk.hirer_name,
              hire_date: chk.hire_date,
              created_at: chk.created_at,
              status: chk.status,
              vehicle_id: chk.vehicle_id,
            });
            setShowLinkModal(false);
          }}
          onCreateNew={() => {
            setShowLinkModal(false);
            openOwnerChecklistCreation();
          }}
          onClose={() => setShowLinkModal(false)}
        />
      )}
    </div>
  );
};
