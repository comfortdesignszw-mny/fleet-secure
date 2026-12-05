import React, { useEffect, useState } from 'react';
import { MapPin, Phone } from 'lucide-react';

export interface CompanyLetterheadProps {
  companyName: string;
  companyLogo?: string | null;
  companyAddress?: string | null;
  companyContact?: string | null;
  documentCategory: string;
  documentTitle: string;
  subtitle?: string | null;
  metadata?: Array<{ label: string; value: string }>;
  rightSlot?: React.ReactNode;
  compactPrint?: boolean;
}

function getCompanyMonogram(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Za-z0-9]/.test(w));
  if (words.length === 0) return 'FS';
  if (words.length === 1) {
    return words[0].replace(/[^A-Za-z0-9]/g, '').slice(0, 2).toUpperCase() || 'FS';
  }
  const first = words[0].replace(/[^A-Za-z0-9]/g, '')[0] ?? 'F';
  const second = words[1].replace(/[^A-Za-z0-9]/g, '')[0] ?? 'S';
  return `${first}${second}`.toUpperCase();
}

export const CompanyLetterhead: React.FC<CompanyLetterheadProps> = ({
  companyName,
  companyLogo,
  companyAddress,
  companyContact,
  documentCategory,
  documentTitle,
  subtitle,
  metadata = [],
  rightSlot,
  compactPrint = true,
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [companyLogo]);

  const cleanName = companyName?.trim() || 'Fleet Secure';
  const cleanAddress = companyAddress?.trim() || '';
  const cleanContact = companyContact?.trim() || '';
  const hasLogo = Boolean(companyLogo && companyLogo.trim().length > 0 && !imgFailed);

  return (
    <div className="border-b border-blue-200/90 bg-white">
      {/* Executive two-tone letterhead rule */}
      <div className="flex h-[3px] w-full bg-blue-900 overflow-hidden">
        <div className="h-full w-28 bg-cyan-500" />
      </div>

      <div
        className={`flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between ${
          compactPrint ? 'p-4 sm:p-5 print:p-2.5' : 'p-5 sm:p-6'
        }`}
      >
        {/* Left Zone: Tenant Logo + Full Company Identity */}
        <div className="flex items-start gap-3.5 min-w-0">
          <div
            className={`shrink-0 overflow-hidden rounded-xl border border-blue-200 bg-white flex items-center justify-center ${
              compactPrint
                ? 'h-14 w-14 sm:h-16 sm:w-16 print:h-11 print:w-11 p-1'
                : 'h-16 w-16 p-1.5'
            }`}
          >
            {hasLogo ? (
              <img
                src={companyLogo!}
                alt={`${cleanName} logo`}
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="h-full w-full object-contain"
              />
            ) : (
              <div className="flex h-full w-full items-center justify-center rounded-lg bg-blue-900 text-white font-display text-sm sm:text-base font-bold tracking-wider">
                {getCompanyMonogram(cleanName)}
              </div>
            )}
          </div>

          <div className="min-w-0 space-y-1">
            <h2
              className={`font-display font-bold tracking-tight text-blue-950 ${
                compactPrint ? 'text-lg sm:text-xl print:text-base' : 'text-xl'
              }`}
            >
              {cleanName}
            </h2>

            {(cleanAddress || cleanContact) && (
              <div
                className={`space-y-0.5 text-slate-600 ${
                  compactPrint ? 'text-xs print:text-[10px]' : 'text-xs'
                }`}
              >
                {cleanAddress && (
                  <div className="flex items-start gap-1.5">
                    <MapPin
                      className="mt-0.5 h-3.5 w-3.5 shrink-0 text-cyan-700"
                      aria-hidden="true"
                    />
                    <span className="break-words">{cleanAddress}</span>
                  </div>
                )}
                {cleanContact && (
                  <div className="flex items-center gap-1.5">
                    <Phone className="h-3.5 w-3.5 shrink-0 text-cyan-700" aria-hidden="true" />
                    <span className="font-mono tabular-nums text-slate-700">{cleanContact}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right Zone: Document Classification, Title & Structured Metadata */}
        <div className="flex flex-col sm:items-end print:items-end gap-1 text-left sm:text-right print:text-right shrink-0 sm:max-w-sm">
          <div className="text-[11px] print:text-[9px] font-bold uppercase tracking-wider text-cyan-700">
            {documentCategory}
          </div>
          <div
            className={`font-display font-bold text-blue-950 ${
              compactPrint ? 'text-base sm:text-lg print:text-sm' : 'text-lg'
            }`}
          >
            {documentTitle}
          </div>
          {subtitle && (
            <div
              className={`font-medium text-slate-700 ${
                compactPrint ? 'text-xs print:text-[10px]' : 'text-xs'
              }`}
            >
              {subtitle}
            </div>
          )}
          {metadata.length > 0 && (
            <div
              className={`mt-0.5 flex flex-wrap sm:justify-end gap-x-3 gap-y-0.5 text-slate-600 tabular-nums ${
                compactPrint ? 'text-[11px] print:text-[9.5px]' : 'text-xs'
              }`}
            >
              {metadata.map((m) => (
                <span key={m.label}>
                  <span className="text-slate-500">{m.label}:</span>{' '}
                  <span className="font-mono font-semibold text-blue-950">{m.value}</span>
                </span>
              ))}
            </div>
          )}
          {rightSlot && <div className="mt-1 flex flex-wrap sm:justify-end gap-2">{rightSlot}</div>}
        </div>
      </div>
    </div>
  );
};
