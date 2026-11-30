import React, { useEffect, useRef, useState } from 'react';
import {
  Camera,
  CheckCircle2,
  Loader2,
  Plus,
  RefreshCw,
  ScanLine,
  Search,
  Upload,
  VideoOff,
  X,
} from 'lucide-react';
import { ApiError, api } from '../lib/api';
import { compressPlatePhoto } from '../lib/imageCompression';
import { CACHE_KEYS, readCachedEntry, type CachedVehiclesPayload } from '../lib/offlineCache';
import { isLikelyNetworkError } from '../lib/offlineQueue';
import { normalizeMatchReg, type PlateScanResult } from '../shared/types';

export type PlateScannerMode =
  | 'HIRE_OUT'
  | 'ERRAND_OUT'
  | 'HIRE_IN'
  | 'ERRAND_IN'
  | 'SUBHIRE_RECEIVE'
  | 'SUBHIRE_RELEASE';

interface PlateScannerCardProps {
  mode: PlateScannerMode;
  onMatchedVehicle: (result: PlateScanResult) => void;
  onNewVehicleChoice?: (plate: string, saveToDirectory: boolean) => void;
}

export const PlateScannerCard: React.FC<PlateScannerCardProps> = ({
  mode,
  onMatchedVehicle,
  onNewVehicleChoice,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [lookingUp, setLookingUp] = useState(false);
  const [plateInput, setPlateInput] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<PlateScanResult | null>(null);
  const [previewThumb, setPreviewThumb] = useState<string | null>(null);

  const stopCamera = () => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) {
        track.stop();
      }
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    setCameraOpen(false);
  };

  useEffect(() => {
    return () => {
      stopCamera();
    };
  }, []);

  const runPlateScan = async (imageBlob: Blob) => {
    setScanning(true);
    setError(null);
    setScanResult(null);
    try {
      const compressed = await compressPlatePhoto(imageBlob);
      setPreviewThumb(compressed);
      const res = await api.scanPlate(compressed, mode);
      setScanResult(res);
      const detected = (res.normalized_plate || res.detected_plate || '').trim();
      if (detected) setPlateInput(detected);
      if (res.matched_vehicle) {
        onMatchedVehicle(res);
      }
    } catch (err) {
      if (err instanceof ApiError) {
        setError(err.message);
      } else if (err instanceof Error) {
        setError(err.message || 'Could not scan registration plate. Use Quick Plate Lookup below or select manually.');
      } else {
        setError('Could not scan registration plate. Use Quick Plate Lookup below or select manually.');
      }
    } finally {
      setScanning(false);
    }
  };

  const handleManualLookup = async () => {
    const cleaned = plateInput.trim().toUpperCase().replace(/\s+/g, ' ');
    if (normalizeMatchReg(cleaned).length < 3) {
      setError('Enter at least 3 characters from the registration plate to match against the database.');
      return;
    }
    setLookingUp(true);
    setError(null);
    setScanResult(null);
    try {
      const res = await api.lookupPlate(cleaned, mode);
      setScanResult(res);
      if (res.matched_vehicle) {
        onMatchedVehicle(res);
      }
    } catch (err) {
      if (isLikelyNetworkError(err)) {
        const cached = readCachedEntry<CachedVehiclesPayload>(CACHE_KEYS.vehiclesAll)?.data.items ?? [];
        const targetCompact = normalizeMatchReg(cleaned);
        const found = cached.find((v) => v.active && normalizeMatchReg(v.reg_number) === targetCompact) ?? null;
        const offlineRes: PlateScanResult = {
          detected_plate: cleaned,
          normalized_plate: cleaned,
          confidence: 'HIGH',
          notes: 'Matched from offline cached directory.',
          matched_vehicle: found,
          inactive_vehicle: null,
          open_trip: null,
          active_subhire: null,
        };
        setScanResult(offlineRes);
        if (found) {
          onMatchedVehicle(offlineRes);
        }
      } else if (err instanceof ApiError) {
        setError(err.message);
      } else {
        setError('Could not look up that registration plate right now.');
      }
    } finally {
      setLookingUp(false);
    }
  };

  const handleOpenLiveCamera = async () => {
    setError(null);
    if (
      typeof navigator === 'undefined' ||
      !navigator.mediaDevices ||
      !navigator.mediaDevices.getUserMedia
    ) {
      fileInputRef.current?.click();
      return;
    }
    setCameraStarting(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraOpen(true);
      requestAnimationFrame(() => {
        if (videoRef.current && streamRef.current) {
          videoRef.current.srcObject = streamRef.current;
          void videoRef.current.play().catch(() => undefined);
        }
      });
    } catch {
      fileInputRef.current?.click();
    } finally {
      setCameraStarting(false);
    }
  };

  const handleCaptureFrame = async () => {
    const video = videoRef.current;
    if (!video || !video.videoWidth || !video.videoHeight) return;
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
    stopCamera();
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', 0.88)
    );
    if (blob) {
      await runPlateScan(blob);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await runPlateScan(file);
  };

  const isReturnOrRelease =
    mode === 'HIRE_IN' || mode === 'ERRAND_IN' || mode === 'SUBHIRE_RELEASE';

  const supportsNewVehiclePrompt =
    (mode === 'HIRE_OUT' || mode === 'ERRAND_OUT' || mode === 'SUBHIRE_RECEIVE') &&
    Boolean(onNewVehicleChoice);

  const renderMatchFeedback = () => {
    if (!scanResult) return null;
    const plate = scanResult.normalized_plate || scanResult.detected_plate;

    if (!plate) {
      return (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950">
          Could not clearly read a registration plate number in that photo. Move closer or select the vehicle below.
        </div>
      );
    }

    if (scanResult.matched_vehicle) {
      const mv = scanResult.matched_vehicle;
      const openTrip = scanResult.open_trip;
      const activeSubhire = scanResult.active_subhire;

      let statusText = `Matched directory vehicle: ${mv.reg_number} — ${mv.make_model} (${mv.vehicle_type}).`;
      let tone = 'border-emerald-300 bg-emerald-50 text-emerald-950';

      if (mode === 'HIRE_IN' || mode === 'ERRAND_IN') {
        const expectedType = mode === 'HIRE_IN' ? 'HIRE' : 'ERRAND';
        if (openTrip && openTrip.trip_type === expectedType) {
          statusText = `Matched active ${expectedType === 'HIRE' ? 'Hire' : 'Errand'} #${openTrip.id} for ${mv.reg_number} (${mv.make_model}).`;
        } else if (openTrip) {
          statusText = `Plate ${mv.reg_number} matched, but its open trip is a ${openTrip.trip_type.toLowerCase()} (#${openTrip.id}).`;
          tone = 'border-amber-300 bg-amber-50 text-amber-950';
        } else {
          statusText = `Plate ${mv.reg_number} matched directory, but has no open ${expectedType.toLowerCase()} trip right now.`;
          tone = 'border-amber-300 bg-amber-50 text-amber-950';
        }
      } else if (mode === 'SUBHIRE_RELEASE') {
        if (activeSubhire) {
          statusText = `Matched active subhired vehicle ${mv.reg_number} (${activeSubhire.subhirer_name}).`;
        } else {
          statusText = `Plate ${mv.reg_number} matched directory, but has no active received subhire awaiting release.`;
          tone = 'border-amber-300 bg-amber-50 text-amber-950';
        }
      } else if (openTrip) {
        statusText = `Plate ${mv.reg_number} matched directory, but it is currently ${mv.derived_status} (Trip #${openTrip.id}).`;
        tone = 'border-amber-300 bg-amber-50 text-amber-950';
      }

      return (
        <div className={`rounded-xl border px-3.5 py-2.5 text-xs space-y-1 ${tone}`}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1.5 font-bold">
              <CheckCircle2 className="h-4 w-4 shrink-0" aria-hidden="true" />
              <span>Detected Plate: {plate}</span>
            </span>
            <span className="font-mono text-[11px] font-semibold uppercase">
              Confidence: {scanResult.confidence}
            </span>
          </div>
          <p>{statusText}</p>
        </div>
      );
    }

    if (scanResult.inactive_vehicle) {
      return (
        <div className="rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-950 space-y-1">
          <div className="font-bold">Detected Plate: {plate}</div>
          <p>
            Found {scanResult.inactive_vehicle.reg_number} ({scanResult.inactive_vehicle.make_model}) marked as inactive/single-use in records.
          </p>
          {supportsNewVehiclePrompt && onNewVehicleChoice && (
            <div className="flex flex-wrap gap-2 pt-1.5">
              <button
                type="button"
                onClick={() => onNewVehicleChoice(plate, true)}
                className="cyan-glow-btn min-h-[38px] rounded-lg px-3 text-xs font-semibold"
              >
                Add to Directory
              </button>
              <button
                type="button"
                onClick={() => onNewVehicleChoice(plate, false)}
                className="cyan-glow-outline min-h-[38px] rounded-lg border border-blue-200 bg-white px-3 text-xs font-semibold text-blue-950"
              >
                Use for Single Trip
              </button>
            </div>
          )}
        </div>
      );
    }

    // Not found in directory
    return (
      <div className="rounded-xl border border-cyan-300 bg-cyan-50/80 px-3.5 py-3 text-xs text-blue-950 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-bold">
            New vehicle detected: <span className="font-mono">{plate}</span>
          </span>
          <span className="font-mono text-[11px] font-semibold uppercase text-cyan-800">
            {scanResult.confidence}
          </span>
        </div>
        {supportsNewVehiclePrompt && onNewVehicleChoice ? (
          <>
            <p className="text-slate-800 font-medium">
              Vehicle plates not found in the database, if new, register it in the vehicle database or create this one time record
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onNewVehicleChoice(plate, true)}
                className="cyan-glow-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-3.5 text-xs font-semibold"
              >
                <Plus className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Register in Vehicle Database</span>
              </button>
              <button
                type="button"
                onClick={() => onNewVehicleChoice(plate, false)}
                className="cyan-glow-outline inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-blue-200 bg-white px-3.5 text-xs font-semibold text-blue-950"
              >
                <span>Create One-Time Record</span>
              </button>
            </div>
          </>
        ) : (
          <p className="text-slate-700">
            {isReturnOrRelease
              ? `${plate} is not matched to an open active vehicle in the directory. Select the active vehicle manually from the list below.`
              : 'Vehicle plates not found in the database, if new, register it in the vehicle database or create this one time record.'}
          </p>
        )}
      </div>
    );
  };

  return (
    <div className="rounded-2xl border border-cyan-200 bg-gradient-to-br from-cyan-50/60 via-white to-blue-50/40 p-4 space-y-3 shadow-xs">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-start gap-2.5">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-cyan-500 text-white shadow-xs">
            <ScanLine className="h-5 w-5" aria-hidden="true" />
          </div>
          <div>
            <div className="text-sm font-bold text-blue-950">
              Quick Plate Camera Match
            </div>
            <p className="text-xs text-slate-600">
              Point camera at the number plate to match a vehicle in the directory or log a new plate.
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={scanning || cameraStarting}
            onClick={() => void handleOpenLiveCamera()}
            className="cyan-glow-btn inline-flex min-h-[44px] items-center gap-1.5 rounded-xl px-4 text-xs font-semibold disabled:opacity-60"
          >
            {scanning || cameraStarting ? (
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            ) : (
              <Camera className="h-4 w-4" aria-hidden="true" />
            )}
            <span>{scanning ? 'Scanning Plate...' : 'Scan Plate Camera'}</span>
          </button>

          <button
            type="button"
            disabled={scanning}
            onClick={() => fileInputRef.current?.click()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3.5 text-xs font-semibold text-blue-900 disabled:opacity-60"
          >
            <Upload className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Upload Photo</span>
          </button>

          {(scanResult || previewThumb || error) && (
            <button
              type="button"
              onClick={() => {
                setScanResult(null);
                setPreviewThumb(null);
                setError(null);
              }}
              aria-label="Clear plate scan result"
              className="inline-flex min-h-[44px] min-w-[44px] items-center justify-center rounded-xl border border-blue-200 bg-white text-slate-500 hover:text-blue-900"
            >
              <X className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search
            className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-cyan-600"
            aria-hidden="true"
          />
          <input
            type="text"
            value={plateInput}
            onChange={(e) => setPlateInput(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                void handleManualLookup();
              }
            }}
            placeholder="Quick Plate Lookup (e.g. AFX 4821) to match database..."
            aria-label="Quick plate lookup registration number"
            className="cyan-glow-input block w-full min-h-[42px] rounded-xl border border-blue-200 bg-white pl-9 pr-3 font-mono text-xs sm:text-sm uppercase text-blue-950 placeholder:font-sans placeholder:normal-case placeholder:text-slate-400"
          />
        </div>
        <button
          type="button"
          disabled={lookingUp || scanning}
          onClick={() => void handleManualLookup()}
          className="cyan-glow-outline inline-flex min-h-[42px] items-center justify-center gap-1.5 rounded-xl border border-cyan-300 bg-white px-4 text-xs font-semibold text-blue-950 hover:bg-cyan-50 disabled:opacity-60 shrink-0"
        >
          {lookingUp ? (
            <Loader2 className="h-3.5 w-3.5 animate-spin text-cyan-600" aria-hidden="true" />
          ) : (
            <Search className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
          )}
          <span>{lookingUp ? 'Matching...' : 'Match in Database'}</span>
        </button>
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={handleFileChange}
        className="hidden"
      />

      {cameraOpen && (
        <div className="overflow-hidden rounded-xl border border-cyan-300 bg-slate-950 p-2 space-y-2">
          <div className="relative aspect-video w-full overflow-hidden rounded-lg bg-black">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
            />
            <div className="pointer-events-none absolute inset-x-8 top-1/2 -translate-y-1/2 h-16 rounded-xl border-2 border-dashed border-cyan-400/90 bg-cyan-400/10" />
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 px-1">
            <span className="text-xs text-cyan-100">
              Center the registration plate inside the dashed frame
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void handleCaptureFrame()}
                className="cyan-glow-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-4 text-xs font-semibold"
              >
                <Camera className="h-4 w-4" aria-hidden="true" />
                <span>Capture &amp; Match</span>
              </button>
              <button
                type="button"
                onClick={stopCamera}
                className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-700"
              >
                <VideoOff className="h-4 w-4" aria-hidden="true" />
                <span>Close</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs font-medium text-red-800 flex items-center justify-between gap-2">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-1 font-semibold underline shrink-0"
          >
            <RefreshCw className="h-3 w-3" aria-hidden="true" />
            Retry
          </button>
        </div>
      )}

      {(previewThumb || scanResult) && (
        <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start">
          {previewThumb && (
            <img
              src={previewThumb}
              alt="Scanned number plate"
              className="h-16 w-24 shrink-0 rounded-lg border border-blue-200 object-cover bg-white"
            />
          )}
          <div className="flex-1 min-w-0">{renderMatchFeedback()}</div>
        </div>
      )}
    </div>
  );
};
