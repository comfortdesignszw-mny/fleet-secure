import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  Clock,
  Moon,
  Printer,
  RefreshCw,
  Save,
  X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import {
  formatHarareTime,
  type AvailableNaChoice,
  type CreateVehicleNightLogEntryInput,
  type NightLogReminderStatus,
  type UserPublic,
  type VehicleNightLogRecord,
  type VehicleNightLogTemplateRow,
} from '../shared/types';
import { CompanyLetterhead } from './CompanyLetterhead';

interface NightLogViewProps {
  currentUser: UserPublic;
  companyName: string;
  companyLogo?: string;
  companyAddress?: string;
  companyContact?: string;
}

interface EditableNightRow {
  vehicle_id: number;
  reg_number: string;
  make_model: string;
  vehicle_type: string;
  derived_status: string;
  doors_locked: boolean;
  car_radio: AvailableNaChoice;
  spare_wheel: AvailableNaChoice;
  wheel_covers_all: boolean;
  wheel_covers_count: string;
  wheel_caps_all: boolean;
  wheel_caps_count: string;
  remarks: string;
}

export const NightLogView: React.FC<NightLogViewProps> = ({
  currentUser,
  companyName,
  companyLogo,
  companyAddress,
  companyContact,
}) => {
  const [tab, setTab] = useState<'entry' | 'history'>('entry');
  const [rows, setRows] = useState<EditableNightRow[]>([]);
  const [notes, setNotes] = useState('');
  const [serverDateHarare, setServerDateHarare] = useState('');
  const [serverTimestampIso, setServerTimestampIso] = useState('');
  const [reminderStatus, setReminderStatus] = useState<NightLogReminderStatus | null>(null);
  const [history, setHistory] = useState<VehicleNightLogRecord[]>([]);
  const [historyDateFilter, setHistoryDateFilter] = useState('');
  const [expandedLogId, setExpandedLogId] = useState<number | null>(null);

  const [loadingTemplate, setLoadingTemplate] = useState(true);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const buildRowsFromVehicles = useCallback(
    (vehicles: VehicleNightLogTemplateRow[]): EditableNightRow[] =>
      vehicles.map((v) => ({
        vehicle_id: v.vehicle_id,
        reg_number: v.reg_number,
        make_model: v.make_model,
        vehicle_type: v.vehicle_type,
        derived_status: v.derived_status,
        doors_locked: true,
        car_radio: 'Available',
        spare_wheel: 'Available',
        wheel_covers_all: true,
        wheel_covers_count: '4',
        wheel_caps_all: true,
        wheel_caps_count: '4',
        remarks: '',
      })),
    []
  );

  const loadTemplate = useCallback(async () => {
    setLoadingTemplate(true);
    try {
      const res = await api.getNightLogTemplate();
      setServerDateHarare(res.serverDateHarare);
      setServerTimestampIso(res.serverTimestampIso);
      setReminderStatus(res.reminderStatus);
      setRows((prev) => {
        if (prev.length === 0) return buildRowsFromVehicles(res.vehicles);
        const prevMap = new Map(prev.map((r) => [r.vehicle_id, r]));
        return res.vehicles.map((v) => {
          const existing = prevMap.get(v.vehicle_id);
          return existing
            ? {
                ...existing,
                reg_number: v.reg_number,
                make_model: v.make_model,
                vehicle_type: v.vehicle_type,
                derived_status: v.derived_status,
              }
            : buildRowsFromVehicles([v])[0];
        });
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load vehicle directory.');
    } finally {
      setLoadingTemplate(false);
    }
  }, [buildRowsFromVehicles]);

  const loadHistory = useCallback(async () => {
    setLoadingHistory(true);
    try {
      const res = await api.listNightLogs({ date: historyDateFilter || undefined, limit: 45 });
      setHistory(res.items);
      setReminderStatus(res.reminderStatus);
      if (res.items.length > 0) {
        setExpandedLogId((prev) => prev ?? res.items[0].id);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load night log history.');
    } finally {
      setLoadingHistory(false);
    }
  }, [historyDateFilter]);

  useEffect(() => {
    void loadTemplate();
  }, [loadTemplate]);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const updateRow = (vehicleId: number, patch: Partial<EditableNightRow>) => {
    setRows((prev) => prev.map((r) => (r.vehicle_id === vehicleId ? { ...r, ...patch } : r)));
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (rows.length === 0) {
      setError('No active vehicles found in your directory to record.');
      return;
    }

    setError(null);
    setNotice(null);

    const payloadEntries: CreateVehicleNightLogEntryInput[] = [];
    for (const row of rows) {
      const coversNum =
        row.wheel_covers_count.trim() === '' ? null : Number(row.wheel_covers_count);
      if (!row.wheel_covers_all && (coversNum === null || !Number.isInteger(coversNum) || coversNum < 0 || coversNum > 20)) {
        setError(`Enter a valid Wheel Covers number (0–20) for ${row.reg_number}.`);
        return;
      }
      if (coversNum !== null && (!Number.isInteger(coversNum) || coversNum < 0 || coversNum > 20)) {
        setError(`Wheel Covers count for ${row.reg_number} must be between 0 and 20.`);
        return;
      }

      const capsNum =
        row.wheel_caps_count.trim() === '' ? null : Number(row.wheel_caps_count);
      if (!row.wheel_caps_all && (capsNum === null || !Number.isInteger(capsNum) || capsNum < 0 || capsNum > 20)) {
        setError(`Enter a valid Wheel Caps number (0–20) for ${row.reg_number}.`);
        return;
      }
      if (capsNum !== null && (!Number.isInteger(capsNum) || capsNum < 0 || capsNum > 20)) {
        setError(`Wheel Caps count for ${row.reg_number} must be between 0 and 20.`);
        return;
      }

      payloadEntries.push({
        vehicle_id: row.vehicle_id,
        doors_locked: row.doors_locked,
        car_radio: row.car_radio,
        spare_wheel: row.spare_wheel,
        wheel_covers_all: row.wheel_covers_all,
        wheel_covers_count: coversNum,
        wheel_caps_all: row.wheel_caps_all,
        wheel_caps_count: capsNum,
        remarks: row.remarks.trim(),
      });
    }

    setSubmitting(true);
    try {
      const res = await api.createNightLog({
        notes: notes.trim(),
        entries: payloadEntries,
      });
      setNotice(
        `Daily Vehicle Night Log saved for ${res.log.log_date} (${res.log.vehicle_count} vehicles checked at ${formatHarareTime(res.log.logged_at)}).`
      );
      setNotes('');
      await Promise.all([loadTemplate(), loadHistory()]);
      setExpandedLogId(res.log.id);
      setTab('history');
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Failed to save Daily Vehicle Night Log.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & View Switcher */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between print:hidden">
        <div>
          <h1 className="font-display text-2xl font-bold text-blue-950 flex items-center gap-2.5">
            <Moon className="h-6 w-6 text-cyan-600 shrink-0" aria-hidden="true" />
            <span>Daily Vehicle Night Log</span>
          </h1>
          <p className="mt-1 text-sm sm:text-base text-slate-600">
            Evening yard security inspection across all fleet vehicles ({reminderStatus?.windowLabel || '18:00 – 20:00'} vehicle night log entries).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('entry')}
            className={`min-h-[44px] rounded-xl border px-4 text-sm font-semibold whitespace-nowrap transition-all ${
              tab === 'entry'
                ? 'cyan-glow-active'
                : 'border-blue-200 bg-white text-blue-900 cyan-glow-outline'
            }`}
          >
            New Night Log Entry
          </button>
          <button
            type="button"
            onClick={() => setTab('history')}
            className={`min-h-[44px] rounded-xl border px-4 text-sm font-semibold whitespace-nowrap transition-all ${
              tab === 'history'
                ? 'cyan-glow-active'
                : 'border-blue-200 bg-white text-blue-900 cyan-glow-outline'
            }`}
          >
            Entry History ({history.length})
          </button>
          <button
            type="button"
            onClick={() => window.print()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap"
          >
            <Printer className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Print</span>
          </button>
        </div>
      </div>

      {/* Supervisor-only 18:00-20:00 Evening Reminder */}
      {reminderStatus?.shouldRemindSupervisor && (
        <div
          role="alert"
          className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-amber-950 print:hidden"
        >
          <div className="flex items-start gap-3">
            <AlertTriangle className="h-5 w-5 text-amber-600 shrink-0 mt-0.5" aria-hidden="true" />
            <div>
              <div className="font-semibold text-sm sm:text-base">
                Security Supervisor Reminder: Evening Vehicle Night Log Window ({reminderStatus.windowLabel})
              </div>
              <p className="mt-0.5 text-sm text-amber-900">
                Today&apos;s vehicle night log entries for <span className="font-mono font-semibold">{reminderStatus.todayHarare}</span> have not been submitted yet. Please inspect and record every vehicle below.
              </p>
            </div>
          </div>
          {tab !== 'entry' && (
            <button
              type="button"
              onClick={() => setTab('entry')}
              className="min-h-[40px] rounded-xl bg-amber-700 px-4 text-sm font-semibold text-white hover:bg-amber-800 whitespace-nowrap shrink-0"
            >
              Open Night Log Sheet
            </button>
          )}
        </div>
      )}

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

      {/* ENTRY TAB */}
      {tab === 'entry' && (
        <form onSubmit={handleSubmit} className="space-y-5">
          <div className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs">
            <CompanyLetterhead
              companyName={companyName}
              companyLogo={companyLogo}
              companyAddress={companyAddress}
              companyContact={companyContact}
              documentCategory="Evening Yard Security Inspection"
              documentTitle="Daily Vehicle Night Log Sheet"
              subtitle={`Target Window: ${reminderStatus?.windowLabel || '18:00 – 20:00'} Africa/Harare`}
              metadata={[
                { label: 'Server Date', value: serverDateHarare || 'Auto' },
                { label: 'Server Time', value: serverTimestampIso ? formatHarareTime(serverTimestampIso) : 'Auto-stamped on submit' },
                { label: 'Officer', value: currentUser.full_name },
                { label: 'Fleet Count', value: String(rows.length) },
              ]}
              rightSlot={
                <button
                  type="button"
                  onClick={() => void loadTemplate()}
                  disabled={loadingTemplate}
                  className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 hover:bg-blue-50 print:hidden"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${loadingTemplate ? 'animate-spin' : ''}`} aria-hidden="true" />
                  <span>Refresh Vehicles</span>
                </button>
              }
            />

            <div className="border-b border-blue-100 bg-blue-50/40 px-4 py-2.5 text-xs text-slate-600 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-1.5 font-medium text-blue-900">
                <Clock className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                Date and time are automatically recorded by the server upon submission.
              </span>
              <span>·</span>
              <span>All active vehicles in your directory are listed below.</span>
            </div>

            {loadingTemplate && rows.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                Loading active vehicles from directory...
              </div>
            ) : rows.length === 0 ? (
              <div className="p-8 text-center text-sm text-slate-500">
                No active vehicles registered in your tenant directory yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse min-w-[1040px]">
                  <thead>
                    <tr className="border-b border-blue-100 bg-slate-50/90 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <th className="px-4 py-3">Vehicle</th>
                      <th className="px-3 py-3">Doors Locked</th>
                      <th className="px-3 py-3">Car Radio</th>
                      <th className="px-3 py-3">Spare Wheel</th>
                      <th className="px-3 py-3">Wheel Covers</th>
                      <th className="px-3 py-3">Wheel Caps</th>
                      <th className="px-4 py-3 min-w-[210px]">Remarks</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-blue-100 text-sm">
                    {rows.map((row) => (
                      <tr key={row.vehicle_id} className="align-top hover:bg-blue-50/20">
                        {/* Vehicle Identity */}
                        <td className="px-4 py-3.5">
                          <div className="font-mono font-bold text-blue-950">{row.reg_number}</div>
                          <div className="text-xs text-slate-600">{row.make_model}</div>
                          <div className="mt-0.5 text-[11px] font-medium text-slate-500">
                            {row.vehicle_type} · {row.derived_status}
                          </div>
                        </td>

                        {/* Doors Locked: Yes / No */}
                        <td className="px-3 py-3.5">
                          <div className="inline-flex rounded-lg border border-blue-200 overflow-hidden bg-white">
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { doors_locked: true })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                                row.doors_locked
                                  ? 'bg-emerald-600 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Yes</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { doors_locked: false })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold border-l border-blue-200 transition-colors ${
                                !row.doors_locked
                                  ? 'bg-red-600 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <X className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>No</span>
                            </button>
                          </div>
                        </td>

                        {/* Car Radio: Available / N/A */}
                        <td className="px-3 py-3.5">
                          <div className="inline-flex rounded-lg border border-blue-200 overflow-hidden bg-white">
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { car_radio: 'Available' })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                                row.car_radio === 'Available'
                                  ? 'bg-blue-700 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Available</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { car_radio: 'N/A' })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold border-l border-blue-200 transition-colors ${
                                row.car_radio === 'N/A'
                                  ? 'bg-amber-600 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <span>N/A</span>
                            </button>
                          </div>
                        </td>

                        {/* Spare Wheel: Available / N/A */}
                        <td className="px-3 py-3.5">
                          <div className="inline-flex rounded-lg border border-blue-200 overflow-hidden bg-white">
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { spare_wheel: 'Available' })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                                row.spare_wheel === 'Available'
                                  ? 'bg-blue-700 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <Check className="h-3.5 w-3.5" aria-hidden="true" />
                              <span>Available</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => updateRow(row.vehicle_id, { spare_wheel: 'N/A' })}
                              className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold border-l border-blue-200 transition-colors ${
                                row.spare_wheel === 'N/A'
                                  ? 'bg-amber-600 text-white'
                                  : 'bg-white text-slate-600 hover:bg-slate-50'
                              }`}
                            >
                              <span>N/A</span>
                            </button>
                          </div>
                        </td>

                        {/* Wheel Covers: All Available + Custom Number */}
                        <td className="px-3 py-3.5">
                          <div className="space-y-1.5">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-blue-950 whitespace-nowrap">
                              <input
                                type="checkbox"
                                checked={row.wheel_covers_all}
                                onChange={(e) =>
                                  updateRow(row.vehicle_id, {
                                    wheel_covers_all: e.target.checked,
                                    wheel_covers_count: e.target.checked ? '4' : row.wheel_covers_count || '0',
                                  })
                                }
                                className="h-4 w-4 rounded border-blue-300 accent-cyan-600"
                              />
                              <span>All Available</span>
                            </label>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] text-slate-500">Qty:</span>
                              <input
                                type="number"
                                min={0}
                                max={20}
                                step={1}
                                value={row.wheel_covers_count}
                                onChange={(e) =>
                                  updateRow(row.vehicle_id, {
                                    wheel_covers_count: e.target.value,
                                  })
                                }
                                aria-label={`Wheel covers count for ${row.reg_number}`}
                                className="w-16 rounded-lg border border-blue-200 bg-white px-2 py-1 font-mono text-xs tabular-nums text-blue-950 focus:border-cyan-500 focus:outline-none"
                              />
                            </div>
                          </div>
                        </td>

                        {/* Wheel Caps: All Available + Custom Number */}
                        <td className="px-3 py-3.5">
                          <div className="space-y-1.5">
                            <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs font-semibold text-blue-950 whitespace-nowrap">
                              <input
                                type="checkbox"
                                checked={row.wheel_caps_all}
                                onChange={(e) =>
                                  updateRow(row.vehicle_id, {
                                    wheel_caps_all: e.target.checked,
                                    wheel_caps_count: e.target.checked ? '4' : row.wheel_caps_count || '0',
                                  })
                                }
                                className="h-4 w-4 rounded border-blue-300 accent-cyan-600"
                              />
                              <span>All Available</span>
                            </label>
                            <div className="flex items-center gap-1.5">
                              <span className="text-[11px] text-slate-500">Qty:</span>
                              <input
                                type="number"
                                min={0}
                                max={20}
                                step={1}
                                value={row.wheel_caps_count}
                                onChange={(e) =>
                                  updateRow(row.vehicle_id, {
                                    wheel_caps_count: e.target.value,
                                  })
                                }
                                aria-label={`Wheel caps count for ${row.reg_number}`}
                                className="w-16 rounded-lg border border-blue-200 bg-white px-2 py-1 font-mono text-xs tabular-nums text-blue-950 focus:border-cyan-500 focus:outline-none"
                              />
                            </div>
                          </div>
                        </td>

                        {/* Remarks */}
                        <td className="px-4 py-3.5">
                          <textarea
                            rows={2}
                            maxLength={500}
                            value={row.remarks}
                            onChange={(e) => updateRow(row.vehicle_id, { remarks: e.target.value })}
                            placeholder="Comments or remarks..."
                            aria-label={`Remarks for ${row.reg_number}`}
                            className="w-full min-w-[180px] rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
                          />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            <div className="border-t border-blue-100 bg-slate-50/60 p-4 sm:p-5 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between print:hidden">
              <div className="flex-1 max-w-xl">
                <label
                  htmlFor="night-log-notes"
                  className="block text-xs font-semibold uppercase tracking-wide text-slate-600 mb-1.5"
                >
                  Evening Yard Summary Notes (Optional)
                </label>
                <textarea
                  id="night-log-notes"
                  rows={2}
                  maxLength={1000}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Overall evening yard security notes, gate status, or vehicles still out on hire..."
                  className="w-full rounded-xl border border-blue-200 bg-white px-3 py-2 text-sm text-slate-800 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
                />
              </div>

              <button
                type="submit"
                disabled={submitting || rows.length === 0}
                className="cyan-glow-btn inline-flex min-h-[46px] items-center justify-center gap-2 rounded-xl px-6 text-sm font-semibold disabled:opacity-60 whitespace-nowrap"
              >
                <Save className="h-4 w-4" aria-hidden="true" />
                <span>{submitting ? 'Saving Night Log...' : 'Submit Vehicle Night Log'}</span>
              </button>
            </div>
          </div>
        </form>
      )}

      {/* HISTORY TAB */}
      {tab === 'history' && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-200/80 bg-white p-4 print:hidden">
            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-sm font-semibold text-blue-950">
                <Calendar className="h-4 w-4 text-cyan-600" aria-hidden="true" />
                <span>Filter by Date:</span>
                <input
                  type="date"
                  value={historyDateFilter}
                  onChange={(e) => setHistoryDateFilter(e.target.value)}
                  className="rounded-lg border border-blue-200 bg-white px-3 py-1.5 font-mono text-sm text-blue-950"
                />
              </label>
              {historyDateFilter && (
                <button
                  type="button"
                  onClick={() => setHistoryDateFilter('')}
                  className="text-xs font-semibold text-cyan-700 hover:underline"
                >
                  Clear filter
                </button>
              )}
            </div>

            <button
              type="button"
              onClick={() => void loadHistory()}
              className="cyan-glow-outline inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3.5 text-sm font-semibold text-blue-900"
            >
              <RefreshCw className={`h-4 w-4 ${loadingHistory ? 'animate-spin' : ''}`} aria-hidden="true" />
              <span>Refresh History</span>
            </button>
          </div>

          {loadingHistory && history.length === 0 ? (
            <div className="rounded-2xl border border-blue-200/80 bg-white p-8 text-center text-sm text-slate-500">
              Loading night log history...
            </div>
          ) : history.length === 0 ? (
            <div className="rounded-2xl border border-blue-200/80 bg-white p-10 text-center">
              <Moon className="mx-auto h-10 w-10 text-cyan-500" aria-hidden="true" />
              <h2 className="mt-3 text-lg font-semibold text-blue-950">No night log entries recorded yet</h2>
              <p className="mt-1 text-sm text-slate-600">
                Submit an evening inspection from the New Night Log Entry tab to begin tracking daily logs.
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              {history.map((log) => {
                const isExpanded = expandedLogId === log.id;
                return (
                  <div
                    key={log.id}
                    className="overflow-hidden rounded-2xl border border-blue-200/80 bg-white shadow-xs"
                  >
                    {isExpanded ? (
                      <CompanyLetterhead
                        companyName={companyName}
                        companyLogo={companyLogo}
                        companyAddress={companyAddress}
                        companyContact={companyContact}
                        documentCategory="Daily Vehicle Night Log Record"
                        documentTitle={`Night Log · ${log.log_date}`}
                        subtitle={`Submitted by ${log.submitted_by_name}`}
                        metadata={[
                          { label: 'Log #', value: String(log.id) },
                          { label: 'Server Time', value: formatHarareTime(log.logged_at) },
                          { label: 'Vehicles Checked', value: String(log.vehicle_count) },
                        ]}
                        rightSlot={
                          <button
                            type="button"
                            onClick={() => setExpandedLogId(null)}
                            className="rounded-lg border border-blue-200 bg-white px-3 py-1 text-xs font-semibold text-blue-900 hover:bg-blue-50 print:hidden"
                          >
                            Collapse Rows
                          </button>
                        }
                      />
                    ) : (
                      <button
                        type="button"
                        onClick={() => setExpandedLogId(log.id)}
                        className="w-full flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between p-4 sm:p-5 text-left hover:bg-blue-50/40 transition-colors"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-600">
                            <span className="font-mono font-bold text-blue-950">#{log.id}</span>
                            <span>·</span>
                            <span className="font-mono font-semibold text-blue-900">{log.log_date}</span>
                            <span>·</span>
                            <span className="font-mono tabular-nums">{formatHarareTime(log.logged_at)}</span>
                            <span>·</span>
                            <span>Officer: <strong className="text-blue-950">{log.submitted_by_name}</strong></span>
                          </div>
                          {log.notes && (
                            <p className="text-sm text-slate-600 line-clamp-1">{log.notes}</p>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="font-mono tabular-nums text-xs font-semibold text-cyan-800">
                            {log.vehicle_count} {log.vehicle_count === 1 ? 'vehicle' : 'vehicles'}
                          </span>
                          <span className="text-xs font-semibold text-blue-700">View Details</span>
                        </div>
                      </button>
                    )}

                    {isExpanded && (
                      <div>
                        {log.notes && (
                          <div className="border-b border-blue-100 bg-blue-50/30 px-4 sm:px-5 py-2.5 text-sm text-slate-700">
                            <span className="font-semibold text-blue-950">Yard Notes:</span> {log.notes}
                          </div>
                        )}
                        <div className="overflow-x-auto">
                          <table className="w-full text-left border-collapse min-w-[820px]">
                            <thead>
                              <tr className="border-b border-blue-100 bg-slate-50 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                                <th className="px-4 py-2.5">Vehicle</th>
                                <th className="px-3 py-2.5">Doors Locked</th>
                                <th className="px-3 py-2.5">Car Radio</th>
                                <th className="px-3 py-2.5">Spare Wheel</th>
                                <th className="px-3 py-2.5">Wheel Covers</th>
                                <th className="px-3 py-2.5">Wheel Caps</th>
                                <th className="px-4 py-2.5">Remarks</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-blue-100 text-xs sm:text-sm">
                              {log.entries.map((entry) => (
                                <tr key={entry.id} className="hover:bg-slate-50/70">
                                  <td className="px-4 py-2.5">
                                    <div className="font-mono font-bold text-blue-950">{entry.reg_number}</div>
                                    <div className="text-xs text-slate-500">{entry.make_model}</div>
                                  </td>
                                  <td className="px-3 py-2.5 font-semibold">
                                    <span className={entry.doors_locked ? 'text-emerald-700' : 'text-red-700'}>
                                      {entry.doors_locked ? '✓ Yes' : '✕ No'}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2.5 font-semibold">
                                    <span className={entry.car_radio === 'Available' ? 'text-blue-800' : 'text-amber-700'}>
                                      {entry.car_radio === 'Available' ? '✓ Available' : 'N/A'}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2.5 font-semibold">
                                    <span className={entry.spare_wheel === 'Available' ? 'text-blue-800' : 'text-amber-700'}>
                                      {entry.spare_wheel === 'Available' ? '✓ Available' : 'N/A'}
                                    </span>
                                  </td>
                                  <td className="px-3 py-2.5 font-mono tabular-nums text-slate-800">
                                    {entry.wheel_covers_all
                                      ? `All Available (${entry.wheel_covers_count ?? 4})`
                                      : `${entry.wheel_covers_count ?? 0}`}
                                  </td>
                                  <td className="px-3 py-2.5 font-mono tabular-nums text-slate-800">
                                    {entry.wheel_caps_all
                                      ? `All Available (${entry.wheel_caps_count ?? 4})`
                                      : `${entry.wheel_caps_count ?? 0}`}
                                  </td>
                                  <td className="px-4 py-2.5 text-slate-700">
                                    {entry.remarks || <span className="text-slate-400">—</span>}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
