import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Calendar,
  CheckCheck,
  CheckCircle2,
  Printer,
  RefreshCw,
  Search,
  Send,
  ShieldCheck,
} from 'lucide-react';
import { api, ApiError } from '../lib/api';
import {
  formatHarareTime,
  type OccurrenceBookEntry,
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
  const [pendingCount, setPendingCount] = useState(0);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [reportText, setReportText] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [dateFilter, setDateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'pending' | 'confirmed'>('all');

  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [confirmingId, setConfirmingId] = useState<number | null>(null);
  const [batchConfirming, setBatchConfirming] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const isAdmin = currentUser.role === 'ADMIN';

  const nextEntryNumber = useMemo(() => {
    const maxNum = items.reduce((max, item) => Math.max(max, item.entry_number), 0);
    return maxNum + 1;
  }, [items]);

  const loadEntries = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.listOccurrenceBook({
        q: searchQuery.trim() || undefined,
        date: dateFilter || undefined,
        status: statusFilter === 'all' ? '' : statusFilter,
        limit: 100,
      });
      setItems(res.items);
      setPendingCount(res.pendingCount);
      setSelectedIds((prev) =>
        prev.filter((id) => res.items.some((it) => it.id === id && !it.read_confirmed))
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Could not load Occurrence Book entries.');
    } finally {
      setLoading(false);
    }
  }, [searchQuery, dateFilter, statusFilter]);

  useEffect(() => {
    void loadEntries();
  }, [loadEntries]);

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
      const res = await api.createOccurrenceBookEntry({ report_text: cleaned });
      setReportText('');
      setNotice(
        `OB Entry #${res.entry.entry_number} recorded at ${formatHarareTime(res.entry.occurred_at)} (${res.entry.reported_by_name}).`
      );
      await loadEntries();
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
      await loadEntries();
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
            <span>Occurrence Book (OB)</span>
          </h1>
          <p className="mt-1 text-sm sm:text-base text-slate-600">
            Sequential incident ledger with server timestamps, authenticated author tracking, and Administrator read sign-off.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => window.print()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap"
          >
            <Printer className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Print Ledger</span>
          </button>

          <button
            type="button"
            onClick={() => void loadEntries()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-2 rounded-xl border border-blue-200 bg-white px-4 text-sm font-semibold text-blue-900 whitespace-nowrap"
          >
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {/* Printable Company Letterhead Header */}
      <div className="hidden print:block rounded-2xl border border-blue-200/80 overflow-hidden bg-white">
        <CompanyLetterhead
          companyName={companyName}
          companyLogo={companyLogo}
          companyAddress={companyAddress}
          companyContact={companyContact}
          documentCategory="Security & Operations Register"
          documentTitle="Occurrence Book (OB) Ledger"
          metadata={[
            { label: 'Total Entries', value: String(items.length) },
            { label: 'Pending Review', value: String(pendingCount) },
          ]}
        />
      </div>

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
              placeholder="Record all gate movements, shift handovers, security incidents, damaged property, keys/vehicle handovers, or unusual occurrences in detail..."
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
            onChange={(e) => setStatusFilter(e.target.value as 'all' | 'pending' | 'confirmed')}
            aria-label="Filter by status"
            className="rounded-xl border border-blue-200 bg-white py-2.5 px-3 text-sm text-slate-900 focus:border-cyan-500 focus:outline-none focus:ring-2 focus:ring-cyan-500/20"
          >
            <option value="all">All Review Statuses</option>
            <option value="pending">Pending Review ({pendingCount})</option>
            <option value="confirmed">Read &amp; Checked</option>
          </select>
        </div>

        {isAdmin && pendingCount > 0 && (
          <div className="flex flex-wrap items-center gap-2">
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
    </div>
  );
};
