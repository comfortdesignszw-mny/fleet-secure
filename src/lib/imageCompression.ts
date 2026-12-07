export interface CompressImageOptions {
  maxDimension: number;
  quality?: number;
  preserveTransparency?: boolean;
  maxDataUrlLength?: number;
}

export interface CompressedImageResult {
  dataUrl: string;
  width: number;
  height: number;
  mimeType: string;
  approximateBytes: number;
}

function readBlobAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('Could not read image data.'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read selected image file.'));
    reader.readAsDataURL(blob);
  });
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Unsupported or unreadable image format.'));
    img.src = src;
  });
}

type DrawableSource = {
  source: CanvasImageSource;
  width: number;
  height: number;
  cleanup: () => void;
};

async function parseSvgDimensions(blob: Blob): Promise<{ width: number; height: number }> {
  try {
    const text = await blob.slice(0, 8192).text();
    const vbMatch = text.match(/viewBox\s*=\s*["']\s*[\d.-]+\s+[\d.-]+\s+([\d.]+)\s+([\d.]+)\s*["']/i);
    if (vbMatch) {
      const w = Number(vbMatch[1]);
      const h = Number(vbMatch[2]);
      if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
        return { width: w, height: h };
      }
    }
  } catch {
    // Ignore parse error
  }
  return { width: 512, height: 512 };
}

async function loadDrawableImage(file: Blob, sourceDataUrl: string): Promise<DrawableSource> {
  const isSvg =
    file.type === 'image/svg+xml' || sourceDataUrl.startsWith('data:image/svg+xml');

  // Use createImageBitmap when available for non-SVG images (respects EXIF orientation & saves memory)
  if (!isSvg && typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return {
          source: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => {
            try {
              bitmap.close();
            } catch {
              // ignore
            }
          },
        };
      }
      bitmap.close();
    } catch {
      // Fall back to HTMLImageElement
    }
  }

  let objectUrl: string | null = null;
  try {
    const src =
      !isSvg && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? (objectUrl = URL.createObjectURL(file))
        : sourceDataUrl;
    const img = await loadImageElement(src);
    let w = img.naturalWidth || img.width || 0;
    let h = img.naturalHeight || img.height || 0;
    if ((w <= 1 || h <= 1) && isSvg) {
      const svgDims = await parseSvgDimensions(file);
      w = svgDims.width;
      h = svgDims.height;
    }
    return {
      source: img,
      width: Math.max(1, w || 512),
      height: Math.max(1, h || 512),
      cleanup: () => {
        if (objectUrl) {
          URL.revokeObjectURL(objectUrl);
          objectUrl = null;
        }
      },
    };
  } catch (err) {
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
    }
    throw err;
  }
}

function estimateBase64Bytes(dataUrl: string): number {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx === -1) return dataUrl.length;
  const b64Len = dataUrl.length - (commaIdx + 1);
  return Math.max(0, Math.round((b64Len * 3) / 4));
}

function extractDataUrlMime(dataUrl: string): string {
  const m = dataUrl.match(/^data:(image\/[a-z0-9.+-]+);base64,/i);
  return (m?.[1] || 'image/png').toLowerCase();
}

function canvasHasTransparency(canvas: HTMLCanvasElement): boolean {
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    // Sample every 4th pixel for speed
    for (let i = 3; i < data.length; i += 16) {
      if (data[i] < 250) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function renderToCanvas(
  drawable: CanvasImageSource,
  width: number,
  height: number,
  opaqueBackground: boolean
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Image processing canvas is unavailable in this browser.');
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  if (opaqueBackground) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);
  } else {
    ctx.clearRect(0, 0, width, height);
  }
  ctx.drawImage(drawable, 0, 0, width, height);
  return canvas;
}

export async function compressImageFileDetailed(
  file: Blob,
  options: CompressImageOptions
): Promise<CompressedImageResult> {
  if (!file || file.size === 0) {
    throw new Error('Selected image file is empty.');
  }
  if (file.size > 20 * 1024 * 1024) {
    throw new Error('Selected image exceeds 20 MB. Please choose a smaller image file.');
  }
  const sourceDataUrl = await readBlobAsDataUrl(file);
  if (!sourceDataUrl.startsWith('data:image/')) {
    throw new Error('Please choose a valid image file (PNG, JPG, WEBP, GIF, or SVG).');
  }

  const maxLength = options.maxDataUrlLength ?? 420_000;
  const drawable = await loadDrawableImage(file, sourceDataUrl);

  try {
    const srcWidth = drawable.width;
    const srcHeight = drawable.height;
    const largest = Math.max(srcWidth, srcHeight);
    const scale = largest > options.maxDimension ? options.maxDimension / largest : 1;
    const targetWidth = Math.max(1, Math.round(srcWidth * scale));
    const targetHeight = Math.max(1, Math.round(srcHeight * scale));

    // Only keep raw file as-is if already valid server format, within dimension cap, AND well below size limit
    const isNativeServerImage = /^data:image\/(?:png|jpeg|jpg|webp);base64,/i.test(sourceDataUrl);
    if (
      isNativeServerImage &&
      scale === 1 &&
      sourceDataUrl.length <= maxLength &&
      sourceDataUrl.length <= 160_000
    ) {
      return {
        dataUrl: sourceDataUrl,
        width: targetWidth,
        height: targetHeight,
        mimeType: extractDataUrlMime(sourceDataUrl),
        approximateBytes: estimateBase64Bytes(sourceDataUrl),
      };
    }

    const mightHaveAlpha =
      Boolean(options.preserveTransparency) &&
      /^data:image\/(?:png|webp|svg\+xml|gif|avif|x-icon|vnd\.microsoft\.icon)/i.test(
        sourceDataUrl
      );

    if (mightHaveAlpha) {
      const probeCanvas = renderToCanvas(drawable.source, targetWidth, targetHeight, false);
      const actuallyTransparent = canvasHasTransparency(probeCanvas);

      if (actuallyTransparent) {
        const dimensionCandidates = [
          options.maxDimension,
          Math.round(options.maxDimension * 0.78),
          Math.round(options.maxDimension * 0.6),
          Math.min(options.maxDimension, 160),
          128,
        ].filter((dim, idx, arr) => dim >= 64 && arr.indexOf(dim) === idx);

        for (const dim of dimensionCandidates) {
          const s = largest > dim ? dim / largest : 1;
          const w = Math.max(1, Math.round(srcWidth * s));
          const h = Math.max(1, Math.round(srcHeight * s));
          const canvas =
            w === targetWidth && h === targetHeight
              ? probeCanvas
              : renderToCanvas(drawable.source, w, h, false);

          const pngUrl = canvas.toDataURL('image/png');
          if (pngUrl.startsWith('data:image/png;base64,') && pngUrl.length <= maxLength) {
            return {
              dataUrl: pngUrl,
              width: w,
              height: h,
              mimeType: 'image/png',
              approximateBytes: estimateBase64Bytes(pngUrl),
            };
          }

          for (const webpQ of [0.88, 0.74, 0.58]) {
            const webpUrl = canvas.toDataURL('image/webp', webpQ);
            if (webpUrl.startsWith('data:image/webp;base64,') && webpUrl.length <= maxLength) {
              return {
                dataUrl: webpUrl,
                width: w,
                height: h,
                mimeType: 'image/webp',
                approximateBytes: estimateBase64Bytes(webpUrl),
              };
            }
          }
        }
      }
    }

    // Opaque image or fallback: compress cleanly with white background across dimension steps if needed
    const jpegDimensions = [
      options.maxDimension,
      Math.round(options.maxDimension * 0.75),
      Math.round(options.maxDimension * 0.55),
    ].filter((dim, idx, arr) => dim >= 64 && arr.indexOf(dim) === idx);

    for (const dim of jpegDimensions) {
      const s = largest > dim ? dim / largest : 1;
      const w = Math.max(1, Math.round(srcWidth * s));
      const h = Math.max(1, Math.round(srcHeight * s));
      const jpegCanvas = renderToCanvas(drawable.source, w, h, true);

      let quality = options.quality ?? 0.84;
      let result = jpegCanvas.toDataURL('image/jpeg', quality);

      while (result.length > maxLength && quality > 0.36) {
        quality = Math.max(0.36, Number((quality - 0.1).toFixed(2)));
        result = jpegCanvas.toDataURL('image/jpeg', quality);
      }

      if (result.length <= maxLength) {
        return {
          dataUrl: result,
          width: w,
          height: h,
          mimeType: 'image/jpeg',
          approximateBytes: estimateBase64Bytes(result),
        };
      }
    }

    throw new Error('Could not compress image to fit server limits. Please choose a simpler logo image.');
  } finally {
    drawable.cleanup();
  }
}

export async function compressImageFileToDataUrl(
  file: Blob,
  options: CompressImageOptions
): Promise<string> {
  const res = await compressImageFileDetailed(file, options);
  return res.dataUrl;
}

export async function compressDashboardPhoto(file: Blob): Promise<string> {
  return compressImageFileToDataUrl(file, {
    maxDimension: 960,
    quality: 0.68,
    preserveTransparency: false,
    maxDataUrlLength: 420_000,
  });
}

export async function compressCompanyLogoDetailed(file: Blob): Promise<CompressedImageResult> {
  return compressImageFileDetailed(file, {
    maxDimension: 300,
    quality: 0.86,
    preserveTransparency: true,
    maxDataUrlLength: 140_000,
  });
}

export async function compressCompanyLogo(file: Blob): Promise<string> {
  const res = await compressCompanyLogoDetailed(file);
  return res.dataUrl;
}

export async function compressAnnouncementPhoto(file: Blob): Promise<string> {
  if (file.type === 'image/svg+xml') {
    throw new Error('SVG files cannot be uploaded as announcement photos. Please use PNG, JPEG, WEBP, or GIF.');
  }
  return compressImageFileToDataUrl(file, {
    maxDimension: 1200,
    quality: 0.78,
    preserveTransparency: false,
    maxDataUrlLength: 420_000,
  });
}

