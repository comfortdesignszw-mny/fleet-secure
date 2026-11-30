export interface CompressImageOptions {
  maxDimension: number;
  quality?: number;
  preserveTransparency?: boolean;
  maxDataUrlLength?: number;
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

export async function compressImageFileToDataUrl(
  file: Blob,
  options: CompressImageOptions
): Promise<string> {
  if (!file || file.size === 0) {
    throw new Error('Selected image file is empty.');
  }
  const sourceDataUrl = await readBlobAsDataUrl(file);
  if (!sourceDataUrl.startsWith('data:image/')) {
    throw new Error('Please choose a valid image file (PNG, JPG, or WEBP).');
  }

  const maxLength = options.maxDataUrlLength ?? 480_000;
  const img = await loadImageElement(sourceDataUrl);
  const srcWidth = img.naturalWidth || img.width || 1;
  const srcHeight = img.naturalHeight || img.height || 1;
  const largest = Math.max(srcWidth, srcHeight);
  const scale = largest > options.maxDimension ? options.maxDimension / largest : 1;
  const targetWidth = Math.max(1, Math.round(srcWidth * scale));
  const targetHeight = Math.max(1, Math.round(srcHeight * scale));

  // If transparency preservation is requested (e.g. PNG/WEBP logo) and it already fits nicely, keep original format
  const isTransparentCandidate =
    options.preserveTransparency &&
    (sourceDataUrl.startsWith('data:image/png;base64,') ||
      sourceDataUrl.startsWith('data:image/webp;base64,'));

  if (isTransparentCandidate && scale === 1 && sourceDataUrl.length <= maxLength) {
    return sourceDataUrl;
  }

  const canvas = document.createElement('canvas');
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('Image processing canvas is unavailable in this browser.');
  }

  if (!isTransparentCandidate) {
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetWidth, targetHeight);
  }
  ctx.drawImage(img, 0, 0, targetWidth, targetHeight);

  if (isTransparentCandidate) {
    const pngUrl = canvas.toDataURL('image/png');
    if (pngUrl.length <= maxLength) {
      return pngUrl;
    }
    const webpUrl = canvas.toDataURL('image/webp', 0.85);
    if (webpUrl.startsWith('data:image/webp;base64,') && webpUrl.length <= maxLength) {
      return webpUrl;
    }
  }

  let quality = options.quality ?? 0.72;
  let result = canvas.toDataURL('image/jpeg', quality);

  // Progressively step down JPEG quality if still above target maxLength
  while (result.length > maxLength && quality > 0.35) {
    quality = Math.max(0.35, Number((quality - 0.1).toFixed(2)));
    result = canvas.toDataURL('image/jpeg', quality);
  }

  if (result.length > maxLength) {
    throw new Error('Compressed image is still too large. Please capture a smaller or closer photo.');
  }

  return result;
}

export async function compressDashboardPhoto(file: Blob): Promise<string> {
  return compressImageFileToDataUrl(file, {
    maxDimension: 960,
    quality: 0.68,
    preserveTransparency: false,
    maxDataUrlLength: 420_000,
  });
}

export async function compressPlatePhoto(file: Blob): Promise<string> {
  return compressImageFileToDataUrl(file, {
    maxDimension: 1280,
    quality: 0.8,
    preserveTransparency: false,
    maxDataUrlLength: 480_000,
  });
}

export async function compressCompanyLogo(file: Blob): Promise<string> {
  return compressImageFileToDataUrl(file, {
    maxDimension: 480,
    quality: 0.85,
    preserveTransparency: true,
    maxDataUrlLength: 320_000,
  });
}
