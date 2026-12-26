import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Calendar,
  CheckCheck,
  CheckCircle2,
  Clock,
  Download,
  FileText,
  LogOut,
  PlayCircle,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
  X,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import {
  formatHarareTime,
  type OccurrenceBookEntry,
  type OccurrenceBookShift,
  type UserPublic,
} from '../shared/types';
import { CompanyLetterhead } from './CompanyLetterhead';

interface OccurrenceBookViewProps {
  currentUser: UserPublic;
  companyName: string;
  companyLogo?: string;
  companyAddress?: string;
  companyContact?: string;
}

export const OccurrenceBookView: React.FC<OccurrenceBookViewProps> = ({
  currentUser,
  companyName,
  companyLogo,
  companyAddress,
  companyContact,
}) => {
  const [items, setItems] = useState<OccurrenceBookEntry[]>([]);
  const [shifts, setShifts] = useState<OccurrenceBookShift[]>([]);
  const [activeShift, setActiveShift] = useState<OccurrenceBookShift | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [reportText, setReportText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'confirmed'>('all');
  const [selectedShiftFilterId, setSelectedShiftFilterId] = useState<number | null>(null);

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [batchConfirming, setBatchConfirming] = useState(false);

  // Shift modals state
  const [showStartModal, setShowStartModal] = useState(false);
  const [shiftTypeInput, setShiftTypeInput] = useState<'DAY' | 'NIGHT'>('DAY');
  const [shiftSignatureInput, setShiftSignatureInput] = useState('');
  const [startingShift, setStartingShift] = useState(false);

  const [showEndModal, setShowEndModal] = useState(false);
  const [endingShiftTarget, setEndingShiftTarget] = useState<OccurrenceBookShift | null>(null);
  const [closingNotesInput, setClosingNotesInput] = useState('');
  const [endSignatureInput, setEndSignatureInput] = useState('');
  const [endingShift, setEndingShift] = useState(false);

  // Export report modal/view state
  const [exportingShiftData, setExportingShiftData] = useState<{
    company: { name: string; logo: string; address: string; contact_numbers: string };
    shift: OccurrenceBookShift;
    entries: OccurrenceBookEntry[];
    compiled_at: string;
    compiled_by: string;
  } | null>(null);
  const [exportingId, setExportingId] = useState<number | null>(null);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isAdmin = currentUser.role === 'ADMIN';

  const nextEntryNumber = useMemo(() => {
    const maxNum = items.reduce((max, item) => Math.max(max, item.entry_number), 0);
    return maxNum + 1;
  }, [items]);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [obRes, shiftsRes] = await Promise.all([
        api.listOccurrenceBook({
          q: searchQuery.trim() || undefined,
          date: dateFilter || undefined,
          status: statusFilter === 'all' ? '' : statusFilter,
          shift_id: selectedShiftFilterId || undefined,
          limit: 100,
        }),
        api.listOccurrenceBookShifts(),
      ]);

      setItems(obRes.items);
      setPendingCount(obRes.pendingCount);
      setShifts(shiftsRes.shifts);
      setActiveShift(shiftsRes.active_shift);

      setSelectedIds((prev) =>
        prev.filter((id) => obRes.items.some((it) => it.id === id && !it.read_confirmed))
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load Occurrence Book data.');
    } finally {
      setLoading(false);
    }
  }, [searchQuery, dateFilter, statusFilter, selectedShiftFilterId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const pendingInView = useMemo(
    () => items.filter((it) => !it.read_confirmed),
    [items]
  );

  const allPendingSelected =
    pendingInView.length > 0 && pendingInView.every((it) => selectedIds.includes(it.id));

  const toggleSelectEntry = (id: number) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const toggleSelectAllPending = () => {
    if (allPendingSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(pendingInView.map((it) => it.id));
    }
  };

  const handleStartShift = async (e: React.FormEvent) => {
    e.preventDefault();
    const sig = shiftSignatureInput.trim();
    if (!sig) {
      setError('Please provide your officer signature to start the shift.');
      return;
    }

    setStartingShift(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.startOccurrenceBookShift({
        shift_type: shiftTypeInput,
        signature: sig,
      });
      setActiveShift(res.shift);
      setShowStartModal(false);
      setShiftSignatureInput('');
      setNotice(`Started ${res.shift.shift_type} Shift (${formatHarareTime(res.shift.start_at)}) successfully.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not start shift.');
    } finally {
      setStartingShift(false);
    }
  };

  const handleEndShift = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!endingShiftTarget) return;
    const sig = endSignatureInput.trim();
    if (!sig) {
      setError('Officer signature is required to end and sign off a shift.');
      return;
    }

    setEndingShift(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.endOccurrenceBookShift(endingShiftTarget.id, {
        closing_notes: closingNotesInput.trim(),
        signature: sig,
      });
      if (activeShift?.id === endingShiftTarget.id) {
        setActiveShift(null);
      }
      setShowEndModal(false);
      setEndingShiftTarget(null);
      setClosingNotesInput('');
      setEndSignatureInput('');
      setNotice(`Shift #${res.shift.id} successfully ended and compiled.`);
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not end shift.');
    } finally {
      setEndingShift(false);
    }
  };

  const handleExportShift = async (shiftId: number) => {
    setExportingId(shiftId);
    setError(null);
    try {
      const res = await api.exportOccurrenceBookShift(shiftId);
      setExportingShiftData(res);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not compile shift report for export.');
    } finally {
      setExportingId(null);
    }
  };

  const handleSubmitEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = reportText.trim();
    if (cleaned.length < 3) {
      setError('Please write an occurrence report before submitting.');
      return;
    }

    setSubmitting(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createOccurrenceBookEntry({
        report_text: cleaned,
        shift_id: activeShift?.id ?? undefined,
      });
      setReportText('');
      setNotice(
        `OB Entry #${res.entry.entry_number} recorded at ${formatHarareTime(res.entry.occurred_at)} (${res.entry.reported_by_name}).`
      );
      await loadData();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not record Occurrence Book entry.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmRead = async (entry: OccurrenceBookEntry) => {
    if (!isAdmin || entry.read_confirmed) return;
    setConfirmingId(entry.id);
    setError(null);
    setNotice(null);
    try {
      const res = await api.confirmOccurrenceBookRead(entry.id);
      setItems((prev) => prev.map((it) => (it.id === entry.id ? res.entry : it)));
      setSelectedIds((prev) => prev.filter((id) => id !== entry.id));
      setPendingCount((prev) => Math.max(0, prev - 1));
      setNotice(
        `OB Entry #${res.entry.entry_number} marked as Read and checked by ${res.entry.read_confirmed_by_name}.`
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not confirm Occurrence Book entry.');
    } finally {
      setConfirmingId(null);
    }
  };

  const handleBatchConfirm = async (mode: 'selected' | 'all') => {
    if (!isAdmin) return;
    if (mode === 'selected' && selectedIds.length === 0) return;
    if (mode === 'all' && pendingCount === 0) return;

    setBatchConfirming(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.confirmOccurrenceBookReadBatch(
        mode === 'selected' ? selectedIds : undefined
      );
      setSelectedIds([]);
      setNotice(
        res.updatedCount > 0
          ? `Marked ${res.updatedCount} Occurrence Book ${res.updatedCount === 1 ? 'entry' : 'entries'} as Read and checked by ${currentUser.full_name}.`
          : 'All selected entries were already confirmed.'
      );
      await loadData();
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : 'Could not batch-confirm Occurrence Book entries.'
      );
    } finally {
      setBatchConfirming(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between print:hidden">
        <div>
          <h1 className="page-heading-fluid font-bold text-blue-950 flex items-center gap-2.5">
            <BookOpen className="h-6 w-6 text-cyan-600 shrink-0" aria-hidden="true" />
            <span>Occurrence Book (OB) &amp; Shifts</span>
          </h1>
          <p className="mt-1 text-sm sm:text-base text-slate-600">
            Shift management, officer digital signatures, sequential incident logs, and Administrator read sign-off.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {!activeShift ? (
            <button
              type="button"
              onClick={() => {
                setShiftTypeInput('DAY');
                setShowStartModal(true);
              }}
              className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-2 rounded-xl px-4 text-sm font-semibold text-white whitespace-nowrap"
            >
              <PlayCircle className="h-4 w-4" aria-hidden="true" />
              <span>Start New Shift</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => {
                setEndingShiftTarget(activeShift);
                setShowEndModal(true);
              }}
              className="inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 text-sm font-semibold text-red-700 hover:bg-red-100 whitespace-nowrap"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              <span>End Active Shift</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => void loadData()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Active Shift Banner */}
      <section aria-labelledby="active-shift-heading" className="rounded-2xl border border-blue-200/90 bg-gradient-to-r from-blue-900 to-blue-950 p-5 text-white shadow-md print:hidden">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-cyan-500/20 px-3 py-1 text-xs font-bold text-cyan-300 border border-cyan-400/30">
                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                {activeShift ? `${activeShift.shift_type} SHIFT ACTIVE` : 'NO SHIFT ACTIVE'}
              </span>
              {activeShift && (
                <span className="text-xs text-blue-200 font-mono">
                  Started: {formatHarareTime(activeShift.start_at)}
                </span>
              )}
            </div>
            <h2 id="active-shift-heading" className="text-lg font-bold">
              {activeShift ? `${activeShift.shift_type} Shift Handover Ledger` : 'Start a shift to begin recording structured security logs'}
            </h2>
            <p className="text-xs text-blue-200">
              {activeShift
                ? `Officer on Duty: ${activeShift.officer_name} · All new entries are automatically attached to this shift.`
                : 'Security supervisors and authorized personnel must start a Day Shift (06:00–18:00) or Night Shift (18:00–06:00) with their digital signature.'}
            </p>
          </div>

          {activeShift && (
            <div className="flex items-center gap-3 shrink-0">
              <button
                type="button"
                onClick={() => void handleExportShift(activeShift.id)}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-cyan-600 px-4 text-xs font-semibold text-white hover:bg-cyan-500 whitespace-nowrap"
              >
                <Download className="h-4 w-4" aria-hidden="true" />
                <span>Export Active Shift PDF/Text</span>
              </button>
            </div>
          )}
        </div>
      </section>

      {notice && (
        <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4 text-sm font-medium text-emerald-800 print:hidden">
          {notice}
        </div>
      )}

      {error && (
        <div className="rounded-2xl border border-red-200 bg-red-50 p-4 text-sm font-medium text-red-800 print:hidden">
          {error}
        </div>
      )}

      {/* New OB Entry Form */}
      {activeShift ? (
        <section aria-labelledby="log-occurrence-heading" className="rounded-2xl border border-blue-200/80 bg-white p-6 shadow-xs print:hidden">
          <h2 id="log-occurrence-heading" className="text-base font-bold text-blue-950 flex items-center gap-2 mb-4">
            <Send className="h-5 w-5 text-cyan-600" aria-hidden="true" />
            <span>Record New Occurrence Book Entry (Next Entry #{nextEntryNumber})</span>
          </h2>

          <form onSubmit={handleSubmitEntry} className="space-y-4">
            <div>
              <label htmlFor="report_text" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                Occurrence Report / Incident Detail *
              </label>
              <textarea
                id="report_text"
                rows={4}
                value={reportText}
                onChange={(e) => setReportText(e.target.value)}
                placeholder="Record all shift handover events, gate movements, security incidents, damaged property, keys/vehicle handovers, or unusual occurrences in detail..."
                required
                className="w-full rounded-xl border border-blue-200 p-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
              />
              <p className="mt-1 text-xs text-slate-500">
                Author detected automatically as <strong className="text-blue-900">{currentUser.full_name}</strong> ({currentUser.role}). Entry carries atomic sequential numbering and server timestamps.
              </p>
            </div>

            <div className="flex justify-end">
              <button
                type="submit"
                disabled={submitting}
                className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-2 rounded-xl px-6 text-sm font-semibold disabled:opacity-50"
              >
                <Send className="h-4 w-4" aria-hidden="true" />
                <span>{submitting ? 'Recording Entry...' : `Submit OB Entry #${nextEntryNumber}`}</span>
              </button>
            </div>
          </form>
        </section>
      ) : (
        <div className="rounded-2xl border border-amber-200 bg-amber-50/50 p-6 text-center text-sm text-amber-900 print:hidden">
          <p className="font-semibold">Shift Not Started</p>
          <p className="mt-1 text-xs text-amber-800">
            Please start an active Day or Night shift above before submitting new Occurrence Book entries.
          </p>
        </div>
      )}

      {/* Filters & Search */}
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between print:hidden">
        <div className="flex flex-wrap items-center gap-3">
          <div className="relative flex-1 sm:w-72">
            <Search className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search by entry #, report text, writer..."
              className="w-full rounded-xl border border-blue-200 bg-white py-2.5 pl-10 pr-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
            />
          </div>

          <div className="relative">
            <Calendar className="absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" aria-hidden="true" />
            <input
              type="date"
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value)}
              aria-label="Filter by date"
              className="rounded-xl border border-blue-200 bg-white py-2.5 pl-10 pr-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
            />
          </div>

          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as any)}
            aria-label="Filter by status"
            className="rounded-xl border border-blue-200 bg-white py-2.5 px-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
          >
            <option value="all">All Review Statuses</option>
            <option value="pending">Pending Review ({pendingCount})</option>
            <option value="confirmed">Read &amp; Checked</option>
          </select>

          <select
            value={selectedShiftFilterId ?? ''}
            onChange={(e) => setSelectedShiftFilterId(e.target.value ? Number(e.target.value) : null)}
            aria-label="Filter by shift"
            className="rounded-xl border border-blue-200 bg-white py-2.5 px-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
          >
            <option value="">All Shifts History</option>
            {shifts.map((s) => (
              <option key={s.id} value={s.id}>
                Shift #{s.id} ({s.shift_type} · {s.officer_name} · {s.status})
              </option>
            ))}
          </select>
        </div>

        {isAdmin && pendingCount > 0 && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={toggleSelectAllPending}
              className="cyan-glow-outline inline-flex min-h-[40px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900 whitespace-nowrap"
            >
              <span>{allPendingSelected ? 'Deselect All Pending' : 'Select All Pending'}</span>
            </button>

            <button
              type="button"
              onClick={() => void handleBatchConfirm('selected')}
              disabled={batchConfirming || selectedIds.length === 0}
              className="cyan-glow-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-4 text-xs font-semibold disabled:opacity-50 whitespace-nowrap"
            >
              <CheckCheck className="h-4 w-4" aria-hidden="true" />
              <span>
                {batchConfirming
                  ? 'Confirming...'
                  : `Mark Selected Read & Checked (${selectedIds.length})`}
              </span>
            </button>

            <button
              type="button"
              onClick={() => void handleBatchConfirm('all')}
              disabled={batchConfirming || pendingCount === 0}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-emerald-600 px-4 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap"
            >
              <CheckCheck className="h-4 w-4" aria-hidden="true" />
              <span>Mark All Read &amp; Checked ({pendingCount})</span>
            </button>
          </div>
        )}
      </div>

      {/* Past Shifts Summary Section */}
      <section className="rounded-2xl border border-blue-200/80 bg-white p-5 shadow-xs print:hidden">
        <h3 className="text-sm font-bold text-blue-950 mb-3 flex items-center gap-2">
          <Calendar className="h-4 w-4 text-cyan-600" aria-hidden="true" />
          <span>Shift History &amp; Compiled Reports</span>
        </h3>
        {shifts.length === 0 ? (
          <p className="text-xs text-slate-500">No previous shifts recorded yet.</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
            {shifts.map((s) => (
              <div key={s.id} className="rounded-xl border border-blue-100 bg-slate-50/60 p-3.5 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-blue-950">Shift #{s.id} ({s.shift_type})</span>
                  <span className={`px-2 py-0.5 rounded-full font-semibold ${s.status === 'ACTIVE' ? 'bg-emerald-100 text-emerald-800' : 'bg-slate-200 text-slate-700'}`}>
                    {s.status}
                  </span>
                </div>
                <div className="text-xs text-slate-600 space-y-0.5">
                  <p>Officer: <strong className="text-slate-900">{s.officer_name}</strong></p>
                  <p className="font-mono tabular-nums">Start: {formatHarareTime(s.start_at)}</p>
                  {s.closed_at && <p className="font-mono tabular-nums">Ended: {formatHarareTime(s.closed_at)}</p>}
                  <p>Entries logged: <strong className="text-blue-900">{s.entries_count ?? 0}</strong></p>
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => void handleExportShift(s.id)}
                    disabled={exportingId === s.id}
                    className="cyan-glow-outline inline-flex min-h-[32px] items-center gap-1 rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-900"
                  >
                    <FileText className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                    <span>{exportingId === s.id ? 'Compiling...' : 'Export Shift Report'}</span>
                  </button>
                  {s.status === 'ACTIVE' && isAdmin && (
                    <button
                      type="button"
                      onClick={() => {
                        setEndingShiftTarget(s);
                        setShowEndModal(true);
                      }}
                      className="inline-flex min-h-[32px] items-center gap-1 rounded-lg bg-red-50 px-3 text-xs font-semibold text-red-700 hover:bg-red-100"
                    >
                      End Shift
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      {/* OB Entries Ledger */}
      {loading && items.length === 0 ? (
        <div className="rounded-2xl border border-blue-200/80 bg-white p-8 text-center text-sm text-slate-500">
          Loading Occurrence Book entries...
        </div>
      ) : items.length === 0 ? (
        <div className="rounded-2xl border border-blue-200/80 bg-white p-10 text-center">
          <BookOpen className="mx-auto h-10 w-10 text-cyan-500" aria-hidden="true" />
          <h2 className="mt-3 text-lg font-semibold text-blue-950">No Occurrence Book entries found</h2>
          <p className="mt-1 text-sm text-slate-600">
            Use the form above to log your first numbered occurrence entry.
          </p>
        </div>
      ) : (
        <div className="space-y-3">
          {items.map((entry) => {
            const isSelected = selectedIds.includes(entry.id);
            return (
              <article
                key={entry.id}
                className={`rounded-2xl border p-5 shadow-xs space-y-3 ${
                  entry.read_confirmed
                    ? 'border-blue-200/80 bg-white'
                    : isSelected
                      ? 'border-cyan-500 bg-cyan-50/30'
                      : 'border-amber-300 bg-amber-50/25'
                }`}
              >
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between border-b border-blue-100 pb-2.5">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                    {!entry.read_confirmed && isAdmin && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleSelectEntry(entry.id)}
                        aria-label={`Select OB Entry #${entry.entry_number} for batch check`}
                        className="h-4 w-4 rounded border-blue-300 accent-cyan-600 print:hidden"
                      />
                    )}
                    <span className="font-mono text-sm font-bold text-blue-950 tabular-nums">
                      OB Entry #{entry.entry_number}
                    </span>
                    {entry.shift_id && (
                      <span className="rounded bg-blue-100 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-800">
                        Shift #{entry.shift_id}
                      </span>
                    )}
                    <span className="text-slate-400">·</span>
                    <span className="font-mono tabular-nums text-slate-600">
                      {formatHarareTime(entry.occurred_at)}
                    </span>
                    <span className="text-slate-400">·</span>
                    <span className="font-medium text-blue-900">
                      Entry written by <strong>{entry.reported_by_name}</strong>
                    </span>
                  </div>

                  <div className="text-xs font-semibold shrink-0">
                    {entry.read_confirmed ? (
                      <span className="inline-flex items-center gap-1.5 text-emerald-700">
                        <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                        <span>Read &amp; Checked</span>
                      </span>
                    ) : (
                      <span className="text-amber-800">Pending Admin Review</span>
                    )}
                  </div>
                </div>

                <div className="text-sm text-slate-800 whitespace-pre-wrap leading-relaxed">
                  {entry.report_text}
                </div>

                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between pt-2 border-t border-slate-100 text-xs">
                  {entry.read_confirmed ? (
                    <div className="inline-flex items-center gap-1.5 font-medium text-emerald-800">
                      <ShieldCheck className="h-4 w-4 text-emerald-600 shrink-0" aria-hidden="true" />
                      <span>
                        Read and checked by <strong>{entry.read_confirmed_by_name}</strong>
                        {entry.read_confirmed_at && (
                          <>
                            {' '}·{' '}
                            <span className="font-mono tabular-nums">
                              {formatHarareTime(entry.read_confirmed_at)}
                            </span>
                          </>
                        )}
                      </span>
                    </div>
                  ) : (
                    <div className="text-slate-500">
                      Awaiting assigned Administrator confirmation.
                    </div>
                  )}

                  {!entry.read_confirmed && isAdmin && (
                    <button
                      type="button"
                      onClick={() => void handleConfirmRead(entry)}
                      disabled={confirmingId === entry.id}
                      className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-4 text-xs font-semibold disabled:opacity-60 whitespace-nowrap print:hidden"
                    >
                      <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                      <span>
                        {confirmingId === entry.id
                          ? 'Confirming...'
                          : 'Mark Read & Checked'}
                      </span>
                    </button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}

      {/* Start Shift Modal */}
      {showStartModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-base font-bold text-blue-950 flex items-center gap-2">
                <PlayCircle className="h-5 w-5 text-cyan-600" aria-hidden="true" />
                <span>Start Security Shift Handover</span>
              </h2>
              <button
                type="button"
                onClick={() => setShowStartModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleStartShift} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                  Shift Type *
                </label>
                <div className="grid grid-cols-2 gap-3">
                  <button
                    type="button"
                    onClick={() => setShiftTypeInput('DAY')}
                    className={`rounded-xl border p-3 text-left font-semibold text-xs transition-colors ${
                      shiftTypeInput === 'DAY'
                        ? 'border-cyan-600 bg-cyan-50/50 text-blue-950 ring-2 ring-cyan-500/20'
                        : 'border-slate-200 bg-white text-slate-700'
                    }`}
                  >
                    <p className="text-sm font-bold text-blue-950">Day Shift</p>
                    <p className="text-slate-500 text-[11px] mt-0.5">06:00 hrs – 18:00 hrs</p>
                  </button>

                  <button
                    type="button"
                    onClick={() => setShiftTypeInput('NIGHT')}
                    className={`rounded-xl border p-3 text-left font-semibold text-xs transition-colors ${
                      shiftTypeInput === 'NIGHT'
                        ? 'border-cyan-600 bg-cyan-50/50 text-blue-950 ring-2 ring-cyan-500/20'
                        : 'border-slate-200 bg-white text-slate-700'
                    }`}
                  >
                    <p className="text-sm font-bold text-blue-950">Night Shift</p>
                    <p className="text-slate-500 text-[11px] mt-0.5">18:00 hrs – 06:00 hrs (Next day)</p>
                  </button>
                </div>
              </div>

              <div>
                <label htmlFor="officer_sig" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                  Officer on Duty Digital Signature *
                </label>
                <input
                  id="officer_sig"
                  type="text"
                  value={shiftSignatureInput}
                  onChange={(e) => setShiftSignatureInput(e.target.value)}
                  placeholder="Type full name & rank as digital signature (e.g. Insp. J. Moyo #4021)"
                  required
                  className="w-full rounded-xl border border-blue-200 p-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowStartModal(false)}
                  className="rounded-xl border border-slate-200 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={startingShift}
                  className="cyan-glow-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-xl px-5 text-xs font-semibold disabled:opacity-50"
                >
                  <span>{startingShift ? 'Starting Shift...' : 'Confirm & Start Shift'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* End Shift Modal */}
      {showEndModal && endingShiftTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 p-4 backdrop-blur-xs">
          <div className="w-full max-w-lg rounded-2xl bg-white p-6 shadow-2xl space-y-5">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <h2 className="text-base font-bold text-blue-950 flex items-center gap-2">
                <LogOut className="h-5 w-5 text-red-600" aria-hidden="true" />
                <span>End Shift #{endingShiftTarget.id} ({endingShiftTarget.shift_type})</span>
              </h2>
              <button
                type="button"
                onClick={() => setShowEndModal(false)}
                className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
              >
                <X className="h-5 w-5" aria-hidden="true" />
              </button>
            </div>

            <form onSubmit={handleEndShift} className="space-y-4">
              <div>
                <label htmlFor="closing_notes" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                  Shift Handover / Closing Notes &amp; Comments
                </label>
                <textarea
                  id="closing_notes"
                  rows={3}
                  value={closingNotesInput}
                  onChange={(e) => setClosingNotesInput(e.target.value)}
                  placeholder="Summarize shift handover status, keys check, fleet yard count, or security handover notes..."
                  className="w-full rounded-xl border border-blue-200 p-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
                />
              </div>

              <div>
                <label htmlFor="end_sig" className="block text-xs font-semibold text-slate-700 uppercase tracking-wider mb-1.5">
                  Officer Sign-Off Signature *
                </label>
                <input
                  id="end_sig"
                  type="text"
                  value={endSignatureInput}
                  onChange={(e) => setEndSignatureInput(e.target.value)}
                  placeholder="Type signature to verify shift close (e.g. Insp. J. Moyo #4021)"
                  required
                  className="w-full rounded-xl border border-blue-200 p-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
                />
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setShowEndModal(false)}
                  className="rounded-xl border border-slate-200 px-4 py-2.5 text-xs font-semibold text-slate-700 hover:bg-slate-100"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={endingShift}
                  className="inline-flex min-h-[40px] items-center gap-1.5 rounded-xl bg-red-600 px-5 text-xs font-semibold text-white hover:bg-red-500 disabled:opacity-50"
                >
                  <span>{endingShift ? 'Ending Shift...' : 'Sign-Off & End Shift'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Export / Printable Shift Report Modal */}
      {exportingShiftData && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/70 p-4 overflow-y-auto backdrop-blur-xs">
          <div className="w-full max-w-4xl rounded-2xl bg-white p-8 shadow-2xl space-y-6 my-8 print:m-0 print:p-0 print:shadow-none">
            <div className="flex items-center justify-between border-b border-slate-200 pb-4 print:hidden">
              <h2 className="text-lg font-bold text-blue-950 flex items-center gap-2">
                <Printer className="h-5 w-5 text-cyan-600" aria-hidden="true" />
                <span>Shift Report Compilation &amp; Offline Storage</span>
              </h2>
              <div className="flex items-center gap-3">
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="cyan-glow-btn inline-flex min-h-[38px] items-center gap-1.5 rounded-xl px-4 text-xs font-semibold"
                >
                  <Printer className="h-4 w-4" aria-hidden="true" />
                  <span>Print / Save as PDF</span>
                </button>
                <button
                  type="button"
                  onClick={() => setExportingShiftData(null)}
                  className="rounded-lg p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </button>
              </div>
            </div>

            {/* Printable Letterhead Document */}
            <div className="space-y-6 text-slate-900 print:text-black">
              <CompanyLetterhead
                companyName={exportingShiftData.company.name}
                companyLogo={exportingShiftData.company.logo}
                companyAddress={exportingShiftData.company.address}
                companyContact={exportingShiftData.company.contact_numbers}
                documentTitle={`OCCURRENCE BOOK & SHIFT HANDOVER REPORT #${exportingShiftData.shift.id}`}
                documentCategory="Security Operations & Handover"
              />

              <div className="grid grid-cols-2 gap-4 rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs">
                <div>
                  <p><span className="text-slate-500">Shift Type:</span> <strong className="text-blue-950">{exportingShiftData.shift.shift_type} Shift</strong></p>
                  <p><span className="text-slate-500">Officer on Duty:</span> <strong className="text-blue-950">{exportingShiftData.shift.officer_name}</strong></p>
                  <p><span className="text-slate-500">Shift Status:</span> <strong className="text-blue-950">{exportingShiftData.shift.status}</strong></p>
                </div>
                <div>
                  <p><span className="text-slate-500">Start Time:</span> <span className="font-mono">{formatHarareTime(exportingShiftData.shift.start_at)}</span></p>
                  <p><span className="text-slate-500">End / Closed Time:</span> <span className="font-mono">{exportingShiftData.shift.closed_at ? formatHarareTime(exportingShiftData.shift.closed_at) : 'Active'}</span></p>
                  <p><span className="text-slate-500">Total Incidents Logged:</span> <strong className="text-blue-950">{exportingShiftData.entries.length}</strong></p>
                </div>
              </div>

              {exportingShiftData.shift.closing_notes && (
                <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-4 text-xs">
                  <p className="font-bold text-blue-950 mb-1">Shift Handover Closing Notes:</p>
                  <p className="text-slate-800">{exportingShiftData.shift.closing_notes}</p>
                </div>
              )}

              {/* Entries Table / List */}
              <div className="space-y-3">
                <h3 className="text-sm font-bold text-blue-950 border-b border-slate-200 pb-2">
                  Detailed Incidents &amp; Occurrences Log
                </h3>

                {exportingShiftData.entries.length === 0 ? (
                  <p className="text-xs text-slate-500 italic">No occurrence entries recorded during this shift.</p>
                ) : (
                  <div className="space-y-3">
                    {exportingShiftData.entries.map((ent) => (
                      <div key={ent.id} className="rounded-xl border border-slate-200 p-4 text-xs space-y-1.5 bg-white">
                        <div className="flex items-center justify-between font-mono text-slate-500 border-b border-slate-100 pb-1">
                          <span className="font-bold text-blue-950">OB Entry #{ent.entry_number}</span>
                          <span>{formatHarareTime(ent.occurred_at)} · Written by: {ent.reported_by_name}</span>
                        </div>
                        <p className="text-slate-800 text-sm whitespace-pre-wrap">{ent.report_text}</p>
                        {ent.read_confirmed && (
                          <p className="text-emerald-700 font-semibold text-[11px] pt-1">
                            ✓ Read &amp; Checked by {ent.read_confirmed_by_name} ({formatHarareTime(ent.read_confirmed_at!)})
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Signature Block */}
              <div className="pt-8 grid grid-cols-2 gap-8 text-xs border-t border-slate-200">
                <div className="space-y-2">
                  <p className="text-slate-500 font-medium">Officer on Duty Signature:</p>
                  <div className="h-12 border-b border-slate-400 flex items-end pb-1 font-serif italic text-base text-blue-950">
                    {exportingShiftData.shift.signature || exportingShiftData.shift.officer_name}
                  </div>
                  <p className="text-slate-600">Name: {exportingShiftData.shift.officer_name}</p>
                </div>

                <div className="space-y-2">
                  <p className="text-slate-500 font-medium">Compiled &amp; Authorized By:</p>
                  <div className="h-12 border-b border-slate-400 flex items-end pb-1 font-serif italic text-base text-blue-950">
                    {exportingShiftData.compiled_by}
                  </div>
                  <p className="text-slate-600">Date: {formatHarareTime(exportingShiftData.compiled_at)}</p>
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
