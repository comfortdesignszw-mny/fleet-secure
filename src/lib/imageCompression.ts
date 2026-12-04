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

function renderToCanvas(
  img: HTMLImageElement,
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
  ctx.drawImage(img, 0, 0, width, height);
  return canvas;
}

export async function compressImageFileDetailed(
  file: Blob,
  options: CompressImageOptions
): Promise<CompressedImageResult> {
  if (!file || file.size === 0) {
    throw new Error('Selected image file is empty.');
  }
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('Selected image exceeds 15 MB. Please choose a smaller logo file.');
  }
  const sourceDataUrl = await readBlobAsDataUrl(file);
  if (!sourceDataUrl.startsWith('data:image/')) {
    throw new Error('Please choose a valid image file (PNG, JPG, WEBP, GIF, or SVG).');
  }

  const maxLength = options.maxDataUrlLength ?? 480_000;
  const img = await loadImageElement(sourceDataUrl);
  const srcWidth = Math.max(1, img.naturalWidth || img.width || 1);
  const srcHeight = Math.max(1, img.naturalHeight || img.height || 1);
  const largest = Math.max(srcWidth, srcHeight);
  const scale = largest > options.maxDimension ? options.maxDimension / largest : 1;
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  // Detect formats that may carry transparency (SVG/GIF/PNG/WEBP/AVIF/ICO)
  // Note: SVG & GIF are always rasterized through canvas to ensure safety and server format compatibility
  const isNativeServerTransparent =
    options.preserveTransparency &&
    (sourceDataUrl.startsWith('data:image/png;base64,') ||
      sourceDataUrl.startsWith('data:image/webp;base64,'));
  const isTransparentCandidate =
    Boolean(options.preserveTransparency) &&
    (/^data:image\/(?:png|webp|svg\+xml|gif|avif|x-icon|vnd\.microsoft\.icon)/i.test(
      sourceDataUrl
    ));

  if (isNativeServerTransparent && scale === 1 && sourceDataUrl.length <= maxLength) {
    return {
      dataUrl: sourceDataUrl,
      width: targetWidth,
      height: targetHeight,
      mimeType: extractDataUrlMime(sourceDataUrl),
      approximateBytes: estimateBase64Bytes(sourceDataUrl),
    };
  }

  if (isTransparentCandidate) {
    // Try fitting PNG/WEBP across progressively smaller dimensions so transparency never gets dropped
    const dimensionCandidates = [
      options.maxDimension,
      Math.min(options.maxDimension, 360),
      Math.min(options.maxDimension, 260),
    ].filter((dim, idx, arr) => dim > 0 && arr.indexOf(dim) === idx);

    for (const dim of dimensionCandidates) {
      const s = largest > dim ? dim / largest : 1;
      const w = Math.max(1, Math.round(srcWidth * s));
      const h = Math.max(1, Math.round(srcHeight * s));
      const canvas = renderToCanvas(img, w, h, false);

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

      for (const webpQ of [0.9, 0.78]) {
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

  // Fallback to crisp white-backed JPEG (prevents transparent pixels turning black)
  const jpegCanvas = renderToCanvas(img, targetWidth, targetHeight, true);
  let quality = options.quality ?? 0.82;
  let result = jpegCanvas.toDataURL('image/jpeg', quality);

  while (result.length > maxLength && quality > 0.35) {
    quality = Math.max(0.35, Number((quality - 0.1).toFixed(2)));
    result = jpegCanvas.toDataURL('image/jpeg', quality);
  }

  if (result.length > maxLength) {
    throw new Error('Compressed image is still too large. Please upload a smaller logo image.');
  }

  return {
    dataUrl: result,
    width: targetWidth,
    height: targetHeight,
    mimeType: 'image/jpeg',
    approximateBytes: estimateBase64Bytes(result),
  };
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
    maxDimension: 512,
    quality: 0.88,
    preserveTransparency: true,
    maxDataUrlLength: 380_000,
  });
}

export async function compressCompanyLogo(file: Blob): Promise<string> {
  const res = await compressCompanyLogoDetailed(file);
  return res.dataUrl;
}
