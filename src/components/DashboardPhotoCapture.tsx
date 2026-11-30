import React, { useEffect, useRef, useState } from 'react';
import { Camera, Eye, Loader2, Trash2, Upload, VideoOff, X } from 'lucide-react';
import { compressDashboardPhoto } from '../lib/imageCompression';

interface DashboardPhotoCaptureProps {
  label?: string;
  value: string | null;
  onChange: (dataUrl: string | null) => void;
}

export const DashboardPhotoCapture: React.FC<DashboardPhotoCaptureProps> = ({
  label = 'Dashboard photo showing mileage & fuel',
  value,
  onChange,
}) => {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraStarting, setCameraStarting] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoomOpen, setZoomOpen] = useState(false);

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

  const processBlob = async (blob: Blob) => {
    setProcessing(true);
    setError(null);
    try {
      const compressed = await compressDashboardPhoto(blob);
      onChange(compressed);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not process dashboard photo.');
    } finally {
      setProcessing(false);
    }
  };

  const handleOpenCamera = async () => {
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

  const handleCapture = async () => {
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
      canvas.toBlob(resolve, 'image/jpeg', 0.85)
    );
    if (blob) {
      await processBlob(blob);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    await processBlob(file);
  };

  return (
    <div className="rounded-xl border border-blue-200 bg-blue-50/40 p-3.5 space-y-2.5">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <div className="text-sm font-semibold text-blue-950">{label} (optional)</div>
          <p className="text-xs text-slate-600">
            Visual evidence of odometer &amp; fuel gauge — compressed and automatically removed after 90 days.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={processing || cameraStarting}
            onClick={() => void handleOpenCamera()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3.5 text-xs font-semibold text-blue-900 disabled:opacity-60"
          >
            {processing || cameraStarting ? (
              <Loader2 className="h-4 w-4 animate-spin text-cyan-600" aria-hidden="true" />
            ) : (
              <Camera className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            )}
            <span>{value ? 'Retake Camera' : 'Take Dashboard Photo'}</span>
          </button>

          <button
            type="button"
            disabled={processing}
            onClick={() => fileInputRef.current?.click()}
            className="cyan-glow-outline inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-blue-200 bg-white px-3.5 text-xs font-semibold text-blue-900 disabled:opacity-60"
          >
            <Upload className="h-4 w-4 text-cyan-600" aria-hidden="true" />
            <span>Upload</span>
          </button>
        </div>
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
          <div className="aspect-video w-full overflow-hidden rounded-lg bg-black">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className="h-full w-full object-cover"
            />
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => void handleCapture()}
              className="cyan-glow-btn inline-flex min-h-[40px] items-center gap-1.5 rounded-lg px-4 text-xs font-semibold"
            >
              <Camera className="h-4 w-4" aria-hidden="true" />
              <span>Save Dashboard Snapshot</span>
            </button>
            <button
              type="button"
              onClick={stopCamera}
              className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-slate-600 bg-slate-800 px-3 text-xs font-semibold text-white hover:bg-slate-700"
            >
              <VideoOff className="h-4 w-4" aria-hidden="true" />
              <span>Cancel</span>
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
          {error}
        </div>
      )}

      {value && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-blue-200 bg-white p-2.5">
          <img
            src={value}
            alt="Dashboard odometer and fuel gauge evidence"
            className="h-20 w-28 rounded-lg border border-blue-100 object-cover bg-slate-100"
          />
          <div className="flex-1 min-w-[140px] space-y-1">
            <div className="text-xs font-semibold text-emerald-800">
              Dashboard photo attached (compressed)
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setZoomOpen(true)}
                className="cyan-glow-outline inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-blue-200 bg-white px-2.5 text-xs font-semibold text-blue-900"
              >
                <Eye className="h-3.5 w-3.5 text-cyan-600" aria-hidden="true" />
                <span>View</span>
              </button>
              <button
                type="button"
                onClick={() => onChange(null)}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-lg border border-red-200 bg-red-50 px-2.5 text-xs font-semibold text-red-700 hover:bg-red-100"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Remove</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {zoomOpen && value && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-blue-950/75 p-4 backdrop-blur-xs"
          onClick={() => setZoomOpen(false)}
        >
          <div
            className="relative max-h-[90vh] max-w-2xl overflow-hidden rounded-2xl border border-blue-200 bg-white p-3 shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-2">
              <span className="text-sm font-bold text-blue-950">Dashboard Evidence Preview</span>
              <button
                type="button"
                onClick={() => setZoomOpen(false)}
                aria-label="Close preview"
                className="flex min-h-[40px] min-w-[40px] items-center justify-center rounded-lg text-slate-600 hover:bg-blue-50"
              >
                <X className="h-5 w-5" />
              </button>
            </div>
            <img
              src={value}
              alt="Dashboard photo preview"
              className="max-h-[75vh] w-auto rounded-xl object-contain"
            />
          </div>
        </div>
      )}
    </div>
  );
};
