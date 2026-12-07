import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Calendar,
  Check,
  CheckSquare,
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
  type NightLogTripStatus,
  type TripType,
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
  open_trip_id: number | null;
  open_trip_type: TripType | null;
  open_trip_label: string | null;
  in_yard: boolean;
  trip_status: NightLogTripStatus;
  doors_locked: boolean | null;
  car_radio: AvailableNaChoice | null;
  spare_wheel: AvailableNaChoice | null;
  wheel_covers_all: boolean | null;
  wheel_covers_count: string;
  wheel_caps_all: boolean | null;
  wheel_caps_count: string;
  remarks: string;
}

function getTripStatusBadgeText(
  regNumber: string,
  tripStatus: NightLogTripStatus,
  fallbackLabel?: string | null
): string | null {
  if (fallbackLabel) return fallbackLabel;
  if (tripStatus === 'OUT_ON_HIRE') return `${regNumber} out on Hire`;
  if (tripStatus === 'OUT_ON_ERRAND') return `${regNumber} out on Errands`;
  if (tripStatus === 'NOT_ON_YARD') return `${regNumber} removed from yard check`;
  return null;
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

  const buildRowFromVehicle = useCallback(
    (v: VehicleNightLogTemplateRow): EditableNightRow => {
      const tripStatus: NightLogTripStatus =
        v.open_trip_type === 'HIRE'
          ? 'OUT_ON_HIRE'
          : v.open_trip_type === 'ERRAND'
            ? 'OUT_ON_ERRAND'
            : 'NOT_ON_YARD';

      // Start ALL rows unmarked (no Yes/No assumed) until explicitly marked On Yard and inspected.
      // Open-trip vehicles stay unmarked and faint with "{REG} out on Hire / Errands".
      return {
        vehicle_id: v.vehicle_id,
        reg_number: v.reg_number,
        make_model: v.make_model,
        vehicle_type: v.vehicle_type,
        derived_status: v.derived_status,
        open_trip_id: v.open_trip_id,
        open_trip_type: v.open_trip_type,
        open_trip_label: v.open_trip_label,
        in_yard: false,
        trip_status: tripStatus,
        doors_locked: null,
        car_radio: null,
        spare_wheel: null,
        wheel_covers_all: null,
        wheel_covers_count: '',
        wheel_caps_all: null,
        wheel_caps_count: '',
        remarks: '',
      };
    },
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
        if (prev.length === 0) return res.vehicles.map(buildRowFromVehicle);
        const prevMap = new Map(prev.map((r) => [r.vehicle_id, r]));
        return res.vehicles.map((v) => {
          const existing = prevMap.get(v.vehicle_id);
          if (!existing) return buildRowFromVehicle(v);

          // If vehicle is now detected out on an open trip, force it faint & unmarked
          if (v.open_trip_type === 'HIRE' || v.open_trip_type === 'ERRAND') {
            return {
              ...existing,
              reg_number: v.reg_number,
              make_model: v.make_model,
              vehicle_type: v.vehicle_type,
              derived_status: v.derived_status,
              open_trip_id: v.open_trip_id,
              open_trip_type: v.open_trip_type,
              open_trip_label: v.open_trip_label,
              in_yard: false,
              trip_status: v.open_trip_type === 'HIRE' ? 'OUT_ON_HIRE' : 'OUT_ON_ERRAND',
              doors_locked: null,
              car_radio: null,
              spare_wheel: null,
              wheel_covers_all: null,
              wheel_covers_count: '',
              wheel_caps_all: null,
              wheel_caps_count: '',
            };
          }

          return {
            ...existing,
            reg_number: v.reg_number,
            make_model: v.make_model,
            vehicle_type: v.vehicle_type,
            derived_status: v.derived_status,
            open_trip_id: null,
            open_trip_type: null,
            open_trip_label: null,
          };
        });
      });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load vehicle directory.');
    } finally {
      setLoadingTemplate(false);
    }
  }, [buildRowFromVehicle]);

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

  const markVehicleOnYard = (row: EditableNightRow) => {
    if (row.open_trip_type) return;
    updateRow(row.vehicle_id, {
      in_yard: true,
      trip_status: 'IN_YARD',
    });
  };

  const removeVehicleFromYard = (row: EditableNightRow) => {
    updateRow(row.vehicle_id, {
      in_yard: false,
      trip_status:
        row.open_trip_type === 'HIRE'
          ? 'OUT_ON_HIRE'
          : row.open_trip_type === 'ERRAND'
            ? 'OUT_ON_ERRAND'
            : 'NOT_ON_YARD',
      doors_locked: null,
      car_radio: null,
      spare_wheel: null,
      wheel_covers_all: null,
      wheel_covers_count: '',
      wheel_caps_all: null,
      wheel_caps_count: '',
    });
  };

  const handleMarkAllAvailableOnYard = () => {
    setRows((prev) =>
      prev.map((row) =>
        row.open_trip_type
          ? row
          : {
              ...row,
              in_yard: true,
              trip_status: 'IN_YARD',
            }
      )
    );
  };

  const handleClearYardSelection = () => {
    setRows((prev) =>
      prev.map((row) => ({
        ...row,
        in_yard: false,
        trip_status:
          row.open_trip_type === 'HIRE'
            ? 'OUT_ON_HIRE'
            : row.open_trip_type === 'ERRAND'
              ? 'OUT_ON_ERRAND'
              : 'NOT_ON_YARD',
        doors_locked: null,
        car_radio: null,
        spare_wheel: null,
        wheel_covers_all: null,
        wheel_covers_count: '',
        wheel_caps_all: null,
        wheel_caps_count: '',
      }))
    );
  };

  const liveStats = useMemo(() => {
    const totalFleet = rows.length;
    const inYard = rows.filter((r) => r.in_yard).length;
    const outOnTrip = rows.filter(
      (r) => !r.in_yard && (r.trip_status === 'OUT_ON_HIRE' || r.trip_status === 'OUT_ON_ERRAND')
    ).length;
    const unlocked = rows.filter((r) => r.in_yard && r.doors_locked === false).length;
    return { totalFleet, inYard, outOnTrip, unlocked };
  }, [rows]);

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
      if (!row.in_yard) {
        payloadEntries.push({
          vehicle_id: row.vehicle_id,
          in_yard: false,
          trip_status: row.trip_status,
          trip_id: row.open_trip_id,
          doors_locked: null,
          car_radio: null,
          spare_wheel: null,
          wheel_covers_all: null,
          wheel_covers_count: null,
          wheel_caps_all: null,
          wheel_caps_count: null,
          remarks: row.remarks.trim(),
        });
        continue;
      }

      if (row.doors_locked === null) {
        setError(`Select Yes or No for Doors Locked on ${row.reg_number} (or Remove from Yard).`);
        return;
      }
      if (row.car_radio !== 'Available' && row.car_radio !== 'N/A') {
        setError(`Select Available or N/A for Car Radio on ${row.reg_number} (or Remove from Yard).`);
        return;
      }
      if (row.spare_wheel !== 'Available' && row.spare_wheel !== 'N/A') {
        setError(`Select Available or N/A for Spare Wheel on ${row.reg_number} (or Remove from Yard).`);
        return;
      }

      const coversAll = row.wheel_covers_all === true;
      const coversNum =
        row.wheel_covers_count.trim() === '' ? null : Number(row.wheel_covers_count);
      if (coversNum !== null && (!Number.isInteger(coversNum) || coversNum < 0 || coversNum > 20)) {
        setError(`Wheel Covers count for ${row.reg_number} must be between 0 and 20.`);
        return;
      }
      const hasCovers = coversAll || (coversNum !== null && coversNum > 0);
      const coversProvided = coversAll || coversNum !== null;

      const capsAll = row.wheel_caps_all === true;
      const capsNum =
        row.wheel_caps_count.trim() === '' ? null : Number(row.wheel_caps_count);
      if (capsNum !== null && (!Number.isInteger(capsNum) || capsNum < 0 || capsNum > 20)) {
        setError(`Wheel Caps count for ${row.reg_number} must be between 0 and 20.`);
        return;
      }
      const hasCaps = capsAll || (capsNum !== null && capsNum > 0);
      const capsProvided = capsAll || capsNum !== null;

      if (hasCovers && hasCaps) {
        setError(`${row.reg_number} cannot have both Wheel Covers and Wheel Caps at the same time.`);
        return;
      }
      if (!coversProvided && !capsProvided) {
        setError(`Mark either Wheel Covers or Wheel Caps (or enter 0 if none) for ${row.reg_number}.`);
        return;
      }

      payloadEntries.push({
        vehicle_id: row.vehicle_id,
        in_yard: true,
        trip_status: 'IN_YARD',
        trip_id: null,
        doors_locked: row.doors_locked,
        car_radio: row.car_radio,
        spare_wheel: row.spare_wheel,
        wheel_covers_all: hasCaps ? null : coversProvided ? coversAll : null,
        wheel_covers_count: hasCaps ? null : coversProvided ? (coversNum ?? 4) : null,
        wheel_caps_all: hasCovers ? null : capsProvided ? capsAll : null,
        wheel_caps_count: hasCovers ? null : capsProvided ? (capsNum ?? 4) : null,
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
        `Daily Vehicle Night Log saved for ${res.log.log_date} (${res.log.vehicles_in_yard} in yard of ${res.log.total_fleet} total fleet; ${res.log.vehicles_unlocked} unlocked) by ${res.log.submitted_by_name}.`
      );
      setNotes('');
      setRows((prev) => prev.map((r) => buildRowFromVehicle({
        vehicle_id: r.vehicle_id,
        reg_number: r.reg_number,
        make_model: r.make_model,
        vehicle_type: r.vehicle_type,
        derived_status: r.derived_status as VehicleNightLogTemplateRow['derived_status'],
        open_trip_id: r.open_trip_id,
        open_trip_type: r.open_trip_type,
        open_trip_label: r.open_trip_label,
      })));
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
            Mark vehicles physically on the yard today, keep vehicles out on Hire/Errands or removed cars completely unmarked, and record evening inspection stats ({reminderStatus?.windowLabel || '18:00 – 20:00'}).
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
                Today&apos;s vehicle night log entries for <span className="font-mono font-semibold">{reminderStatus.todayHarare}</span> have not been submitted yet. Please mark vehicles on yard and inspect them below.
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
          {/* Live Key Stats Strip */}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-5">
            <div className="rounded-2xl border border-blue-200/80 bg-white px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Total Fleet
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-blue-950 tabular-nums">
                {liveStats.totalFleet}
              </div>
            </div>
            <div className="rounded-2xl border border-cyan-200 bg-white px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-cyan-800">
                Vehicles in Yard
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-cyan-700 tabular-nums">
                {liveStats.inYard}
              </div>
            </div>
            <div className="rounded-2xl border border-blue-200/80 bg-white px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Out on Trip
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-slate-700 tabular-nums">
                {liveStats.outOnTrip}
              </div>
            </div>
            <div className="rounded-2xl border border-red-200 bg-white px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-red-700">
                Vehicles Unlocked
              </div>
              <div className="mt-1 font-mono text-2xl font-bold text-red-700 tabular-nums">
                {liveStats.unlocked}
              </div>
            </div>
            <div className="col-span-2 lg:col-span-1 rounded-2xl border border-blue-200/80 bg-white px-4 py-3">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Recorded By
              </div>
              <div className="mt-1.5 text-sm font-bold text-blue-950 truncate">
                {currentUser.full_name}
              </div>
            </div>
          </div>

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
                { label: 'Recorded By', value: currentUser.full_name },
                { label: 'In Yard / Total', value: `${liveStats.inYard} / ${liveStats.totalFleet}` },
              ]}
              rightSlot={
                <div className="flex flex-wrap items-center gap-2 print:hidden">
                  <button
                    type="button"
                    onClick={handleMarkAllAvailableOnYard}
                    disabled={rows.length === 0}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-cyan-300 bg-cyan-50 px-3 text-xs font-semibold text-blue-950 hover:bg-cyan-100"
                  >
                    <CheckSquare className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                    <span>Mark Available On Yard</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleClearYardSelection}
                    disabled={rows.length === 0}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50"
                  >
                    <X className="h-3.5 w-3.5" aria-hidden="true" />
                    <span>Unmark All</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void loadTemplate()}
                    disabled={loadingTemplate}
                    className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 hover:bg-blue-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${loadingTemplate ? 'animate-spin' : ''}`} aria-hidden="true" />
                    <span>Refresh</span>
                  </button>
                </div>
              }
            />

            <div className="border-b border-blue-100 bg-blue-50/40 px-4 py-2.5 text-xs text-slate-600 flex flex-wrap items-center gap-x-4 gap-y-1">
              <span className="inline-flex items-center gap-1.5 font-medium text-blue-900">
                <Clock className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                Only vehicles marked On Yard require Yes/No &amp; equipment checks. Vehicles out on trips or removed remain faint and unmarked.
              </span>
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
                <table className="w-full text-left border-collapse min-w-[1140px]">
                  <thead>
                    <tr className="border-b border-blue-100 bg-slate-50/90 text-[11px] font-bold uppercase tracking-wider text-slate-600">
                      <th className="px-4 py-3">Vehicle &amp; Yard Status</th>
                      <th className="px-3 py-3">Yard Presence</th>
                      <th className="px-3 py-3">Doors Locked</th>
                      <th className="px-3 py-3">Car Radio</th>
                      <th className="px-3 py-3">Spare Wheel</th>
                      <th className="px-3 py-3">Wheel Covers</th>
                      <th className="px-3 py-3">Wheel Caps</th>
                      <th className="px-4 py-3 min-w-[200px]">Remarks</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-blue-100 text-sm">
                    {rows.map((row) => {
                      const isOutOnTrip =
                        row.open_trip_type === 'HIRE' || row.open_trip_type === 'ERRAND';
                      const tripMessage = getTripStatusBadgeText(
                        row.reg_number,
                        row.trip_status,
                        row.open_trip_label
                      );
                      const rowMuted = !row.in_yard;
                      const hasCoversMarked =
                        row.wheel_covers_all === true ||
                        (row.wheel_covers_count.trim() !== '' && Number(row.wheel_covers_count) > 0);
                      const hasCapsMarked =
                        row.wheel_caps_all === true ||
                        (row.wheel_caps_count.trim() !== '' && Number(row.wheel_caps_count) > 0);

                      return (
                        <tr
                          key={row.vehicle_id}
                          className={`align-top transition-colors ${
                            rowMuted
                              ? 'bg-slate-50/85 opacity-60'
                              : 'bg-white hover:bg-blue-50/20'
                          }`}
                        >
                          {/* Vehicle Identity & Trip Notice */}
                          <td className="px-4 py-3.5">
                            <div className="font-mono font-bold text-blue-950">
                              {row.reg_number}
                            </div>
                            <div className="text-xs text-slate-600">{row.make_model}</div>
                            {isOutOnTrip && tripMessage ? (
                              <div className="mt-1 text-xs font-semibold text-amber-800">
                                {tripMessage}
                              </div>
                            ) : !row.in_yard ? (
                              <div className="mt-1 text-xs font-medium text-slate-500">
                                Not marked on yard
                              </div>
                            ) : (
                              <div className="mt-0.5 text-[11px] font-medium text-emerald-700">
                                On yard for evening inspection
                              </div>
                            )}
                          </td>

                          {/* Yard Inclusion / Remove Toggle */}
                          <td className="px-3 py-3.5">
                            {isOutOnTrip ? (
                              <span className="inline-block text-xs font-semibold text-slate-500">
                                Locked (Out on {row.open_trip_type === 'HIRE' ? 'Hire' : 'Errands'})
                              </span>
                            ) : row.in_yard ? (
                              <button
                                type="button"
                                onClick={() => removeVehicleFromYard(row)}
                                className="inline-flex items-center gap-1 rounded-lg border border-red-200 bg-white px-2.5 py-1.5 text-xs font-semibold text-red-700 hover:bg-red-50 whitespace-nowrap"
                              >
                                <X className="h-3.5 w-3.5" aria-hidden="true" />
                                <span>Remove from Yard</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                onClick={() => markVehicleOnYard(row)}
                                className="inline-flex items-center gap-1 rounded-lg border border-cyan-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-blue-950 hover:bg-cyan-50 whitespace-nowrap"
                              >
                                <Check className="h-3.5 w-3.5 text-cyan-700" aria-hidden="true" />
                                <span>Mark On Yard</span>
                              </button>
                            )}
                          </td>

                          {!row.in_yard ? (
                            <td colSpan={5} className="px-4 py-4 text-xs font-medium text-slate-500 italic">
                              {isOutOnTrip
                                ? `${tripMessage} — no inspection marks applied (neither Yes nor No).`
                                : 'Removed from today’s yard inspection — no Yes/No or equipment checkmarks recorded.'}
                            </td>
                          ) : (
                            <>
                              {/* Doors Locked: Yes / No */}
                              <td className="px-3 py-3.5">
                                <div className="inline-flex rounded-lg border border-blue-200 overflow-hidden bg-white">
                                  <button
                                    type="button"
                                    onClick={() => updateRow(row.vehicle_id, { doors_locked: true })}
                                    className={`inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                                      row.doors_locked === true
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
                                      row.doors_locked === false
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

                              {/* Wheel Covers: All Available + Custom Number (fades out if Wheel Caps is marked) */}
                              <td className={`px-3 py-3.5 transition-opacity ${hasCapsMarked ? 'opacity-40' : ''}`}>
                                <div className="space-y-1.5">
                                  <label
                                    className={`inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap ${
                                      hasCapsMarked
                                        ? 'cursor-not-allowed text-slate-400'
                                        : 'cursor-pointer text-blue-950'
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      disabled={hasCapsMarked}
                                      checked={Boolean(row.wheel_covers_all)}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        updateRow(row.vehicle_id, {
                                          wheel_covers_all: checked ? true : null,
                                          wheel_covers_count: checked ? '4' : '',
                                          ...(checked
                                            ? { wheel_caps_all: null, wheel_caps_count: '' }
                                            : {}),
                                        });
                                      }}
                                      className="h-4 w-4 rounded border-blue-300 accent-cyan-600 disabled:cursor-not-allowed"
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
                                      disabled={hasCapsMarked}
                                      value={row.wheel_covers_count}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        const numericVal = val.trim() === '' ? null : Number(val);
                                        const activatingCovers = numericVal !== null && numericVal > 0;
                                        updateRow(row.vehicle_id, {
                                          wheel_covers_all: val.trim() === '' && !row.wheel_covers_all ? null : Boolean(row.wheel_covers_all),
                                          wheel_covers_count: val,
                                          ...(activatingCovers
                                            ? { wheel_caps_all: null, wheel_caps_count: '' }
                                            : {}),
                                        });
                                      }}
                                      aria-label={`Wheel covers count for ${row.reg_number}`}
                                      className="w-16 rounded-lg border border-blue-200 bg-white px-2 py-1 font-mono text-xs tabular-nums text-blue-950 focus:border-cyan-500 focus:outline-none disabled:bg-slate-100 disabled:cursor-not-allowed"
                                    />
                                  </div>
                                  {hasCapsMarked && (
                                    <div className="text-[10px] font-medium text-slate-500">
                                      No covers (uses wheel caps)
                                    </div>
                                  )}
                                </div>
                              </td>

                              {/* Wheel Caps: All Available + Custom Number (fades out if Wheel Covers is marked) */}
                              <td className={`px-3 py-3.5 transition-opacity ${hasCoversMarked ? 'opacity-40' : ''}`}>
                                <div className="space-y-1.5">
                                  <label
                                    className={`inline-flex items-center gap-1.5 text-xs font-semibold whitespace-nowrap ${
                                      hasCoversMarked
                                        ? 'cursor-not-allowed text-slate-400'
                                        : 'cursor-pointer text-blue-950'
                                    }`}
                                  >
                                    <input
                                      type="checkbox"
                                      disabled={hasCoversMarked}
                                      checked={Boolean(row.wheel_caps_all)}
                                      onChange={(e) => {
                                        const checked = e.target.checked;
                                        updateRow(row.vehicle_id, {
                                          wheel_caps_all: checked ? true : null,
                                          wheel_caps_count: checked ? '4' : '',
                                          ...(checked
                                            ? { wheel_covers_all: null, wheel_covers_count: '' }
                                            : {}),
                                        });
                                      }}
                                      className="h-4 w-4 rounded border-blue-300 accent-cyan-600 disabled:cursor-not-allowed"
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
                                      disabled={hasCoversMarked}
                                      value={row.wheel_caps_count}
                                      onChange={(e) => {
                                        const val = e.target.value;
                                        const numericVal = val.trim() === '' ? null : Number(val);
                                        const activatingCaps = numericVal !== null && numericVal > 0;
                                        updateRow(row.vehicle_id, {
                                          wheel_caps_all: val.trim() === '' && !row.wheel_caps_all ? null : Boolean(row.wheel_caps_all),
                                          wheel_caps_count: val,
                                          ...(activatingCaps
                                            ? { wheel_covers_all: null, wheel_covers_count: '' }
                                            : {}),
                                        });
                                      }}
                                      aria-label={`Wheel caps count for ${row.reg_number}`}
                                      className="w-16 rounded-lg border border-blue-200 bg-white px-2 py-1 font-mono text-xs tabular-nums text-blue-950 focus:border-cyan-500 focus:outline-none disabled:bg-slate-100 disabled:cursor-not-allowed"
                                    />
                                  </div>
                                  {hasCoversMarked && (
                                    <div className="text-[10px] font-medium text-slate-500">
                                      No caps (uses wheel covers)
                                    </div>
                                  )}
                                </div>
                              </td>
                            </>
                          )}

                          {/* Remarks */}
                          <td className="px-4 py-3.5">
                            <textarea
                              rows={2}
                              maxLength={500}
                              value={row.remarks}
                              onChange={(e) => updateRow(row.vehicle_id, { remarks: e.target.value })}
                              placeholder={isOutOnTrip ? 'Trip note (optional)...' : 'Comments or remarks...'}
                              aria-label={`Remarks for ${row.reg_number}`}
                              className="w-full min-w-[180px] rounded-lg border border-blue-200 bg-white px-2.5 py-1.5 text-xs text-slate-800 placeholder:text-slate-400 focus:border-cyan-500 focus:outline-none"
                            />
                          </td>
                        </tr>
                      );
                    })}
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
                        subtitle={`Inspection recorded by ${log.submitted_by_name}`}
                        metadata={[
                          { label: 'Server Time', value: formatHarareTime(log.logged_at) },
                          { label: 'In Yard / Fleet', value: `${log.vehicles_in_yard} / ${log.total_fleet}` },
                          { label: 'Out on Trip', value: String(log.vehicles_out_on_trip) },
                          { label: 'Unlocked', value: String(log.vehicles_unlocked) },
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
                            <span>Recorded by <strong className="text-blue-950">{log.submitted_by_name}</strong></span>
                          </div>
                          {log.notes && (
                            <p className="text-sm text-slate-600 line-clamp-1">{log.notes}</p>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 shrink-0 font-mono tabular-nums text-xs">
                          <span className="font-semibold text-cyan-800">
                            In Yard: {log.vehicles_in_yard}/{log.total_fleet}
                          </span>
                          <span className="text-slate-600">Out: {log.vehicles_out_on_trip}</span>
                          <span className={log.vehicles_unlocked > 0 ? 'font-bold text-red-700' : 'text-emerald-700'}>
                            Unlocked: {log.vehicles_unlocked}
                          </span>
                          <span className="font-sans font-semibold text-blue-700">View Details</span>
                        </div>
                      </button>
                    )}

                    {isExpanded && (
                      <div>
                        {/* Key Stats Summary Row */}
                        <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 border-b border-blue-100 bg-slate-50/80 px-4 sm:px-5 py-3 text-xs">
                          <div>
                            <span className="text-slate-500 block">Total Fleet</span>
                            <strong className="font-mono text-sm text-blue-950 tabular-nums">{log.total_fleet}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Vehicles in Yard</span>
                            <strong className="font-mono text-sm text-cyan-700 tabular-nums">{log.vehicles_in_yard}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Out on Trip</span>
                            <strong className="font-mono text-sm text-slate-800 tabular-nums">{log.vehicles_out_on_trip}</strong>
                          </div>
                          <div>
                            <span className="text-slate-500 block">Vehicles Unlocked</span>
                            <strong
                              className={`font-mono text-sm tabular-nums ${
                                log.vehicles_unlocked > 0 ? 'text-red-700' : 'text-emerald-700'
                              }`}
                            >
                              {log.vehicles_unlocked}
                            </strong>
                          </div>
                          <div className="col-span-2 sm:col-span-1">
                            <span className="text-slate-500 block">Recorded By</span>
                            <strong className="text-sm text-blue-950">{log.submitted_by_name}</strong>
                          </div>
                        </div>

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
                              {log.entries.map((entry) => {
                                const outText = !entry.in_yard
                                  ? getTripStatusBadgeText(entry.reg_number, entry.trip_status)
                                  : null;
                                return (
                                  <tr
                                    key={entry.id}
                                    className={
                                      !entry.in_yard
                                        ? 'bg-slate-50/85 opacity-60'
                                        : 'hover:bg-slate-50/70'
                                    }
                                  >
                                    <td className="px-4 py-2.5">
                                      <div className="font-mono font-bold text-blue-950">
                                        {entry.reg_number}
                                      </div>
                                      <div className="text-xs text-slate-500">{entry.make_model}</div>
                                      {outText && (
                                        <div className="mt-0.5 text-[11px] font-semibold text-amber-800">
                                          {outText}
                                        </div>
                                      )}
                                    </td>
                                    {!entry.in_yard ? (
                                      <td colSpan={5} className="px-3 py-2.5 text-xs italic text-slate-500">
                                        {outText ?? 'Not on yard'} — unmarked (—)
                                      </td>
                                    ) : (
                                      <>
                                        <td className="px-3 py-2.5 font-semibold">
                                          <span
                                            className={
                                              entry.doors_locked ? 'text-emerald-700' : 'text-red-700'
                                            }
                                          >
                                            {entry.doors_locked ? '✓ Yes' : '✕ No'}
                                          </span>
                                        </td>
                                        <td className="px-3 py-2.5 font-semibold">
                                          <span
                                            className={
                                              entry.car_radio === 'Available'
                                                ? 'text-blue-800'
                                                : 'text-amber-700'
                                            }
                                          >
                                            {entry.car_radio === 'Available' ? '✓ Available' : 'N/A'}
                                          </span>
                                        </td>
                                        <td className="px-3 py-2.5 font-semibold">
                                          <span
                                            className={
                                              entry.spare_wheel === 'Available'
                                                ? 'text-blue-800'
                                                : 'text-amber-700'
                                            }
                                          >
                                            {entry.spare_wheel === 'Available' ? '✓ Available' : 'N/A'}
                                          </span>
                                        </td>
                                        <td className="px-3 py-2.5 font-mono tabular-nums text-slate-800">
                                          {entry.wheel_covers_all === null && entry.wheel_covers_count === null ? (
                                            <span className="text-slate-400">—</span>
                                          ) : entry.wheel_covers_all ? (
                                            `All Available (${entry.wheel_covers_count ?? 4})`
                                          ) : (
                                            `${entry.wheel_covers_count ?? 0}`
                                          )}
                                        </td>
                                        <td className="px-3 py-2.5 font-mono tabular-nums text-slate-800">
                                          {entry.wheel_caps_all === null && entry.wheel_caps_count === null ? (
                                            <span className="text-slate-400">—</span>
                                          ) : entry.wheel_caps_all ? (
                                            `All Available (${entry.wheel_caps_count ?? 4})`
                                          ) : (
                                            `${entry.wheel_caps_count ?? 0}`
                                          )}
                                        </td>
                                      </>
                                    )}
                                    <td className="px-4 py-2.5 text-slate-700">
                                      {entry.remarks || <span className="text-slate-400">—</span>}
                                    </td>
                                  </tr>
                                );
                              })}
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
