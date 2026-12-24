/**
 * Fetches any Slack emoji image (PNG, GIF, JPG, WebP, etc.) and converts it to PNG.
 * Compatible with both browser pages (popup / tab) and MV3 service workers (OffscreenCanvas).
 */

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/**
 * Check whether a Uint8Array starts with the 8-byte PNG signature.
 * @param {Uint8Array} bytes
 * @returns {boolean}
 */
export function isPngBytes(bytes) {
  if (!bytes || bytes.length < 8) return false;
  for (let i = 0; i < 8; i += 1) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false;
  }
  return true;
}

/**
 * Compute target canvas and draw rectangle for either original size or
 * centered square containment.
 *
 * @param {number} srcWidth
 * @param {number} srcHeight
 * @param {number} targetSize 0 = keep original dimensions; >0 = square canvas size x size
 * @returns {{ canvasWidth: number, canvasHeight: number, drawX: number, drawY: number, drawWidth: number, drawHeight: number }}
 */
export function computeRenderBox(srcWidth, srcHeight, targetSize = 0) {
  const safeW = Math.max(1, Math.round(srcWidth || 128));
  const safeH = Math.max(1, Math.round(srcHeight || 128));

  if (!targetSize || targetSize <= 0) {
    return {
      canvasWidth: safeW,
      canvasHeight: safeH,
      drawX: 0,
      drawY: 0,
      drawWidth: safeW,
      drawHeight: safeH,
    };
  }

  const scale = Math.min(targetSize / safeW, targetSize / safeH);
  const drawWidth = Math.max(1, Math.round(safeW * scale));
  const drawHeight = Math.max(1, Math.round(safeH * scale));
  const drawX = Math.floor((targetSize - drawWidth) / 2);
  const drawY = Math.floor((targetSize - drawHeight) / 2);

  return {
    canvasWidth: targetSize,
    canvasHeight: targetSize,
    drawX,
    drawY,
    drawWidth,
    drawHeight,
  };
}

/**
 * Render an image source onto a PNG Blob using OffscreenCanvas or HTMLCanvasElement.
 *
 * @param {ImageBitmap | HTMLImageElement} source
 * @param {number} srcWidth
 * @param {number} srcHeight
 * @param {number} targetSize
 * @returns {Promise<Blob>}
 */
async function renderSourceToPngBlob(source, srcWidth, srcHeight, targetSize) {
  const { canvasWidth, canvasHeight, drawX, drawY, drawWidth, drawHeight } = computeRenderBox(
    srcWidth,
    srcHeight,
    targetSize
  );

  if (typeof OffscreenCanvas !== 'undefined') {
    const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create 2D OffscreenCanvas context');
    ctx.clearRect(0, 0, canvasWidth, canvasHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, drawX, drawY, drawWidth, drawHeight);
    return canvas.convertToBlob({ type: 'image/png' });
  }

  if (typeof document !== 'undefined') {
    const canvas = document.createElement('canvas');
    canvas.width = canvasWidth;
    canvas.height = canvasHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Failed to create 2D canvas context');
    ctx.clearRect(0, 0, canvasWidth, canvasHeight);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, drawX, drawY, drawWidth, drawHeight);
    return new Promise((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error('Canvas toBlob returned null'));
      }, 'image/png');
    });
  }

  throw new Error('No canvas implementation available in this context');
}

/**
 * Fallback decoder using HTMLImageElement (handles SVG and edge cases in DOM contexts).
 * @param {Blob} blob
 * @returns {Promise<HTMLImageElement>}
 */
function loadHtmlImageFromBlob(blob) {
  return new Promise((resolve, reject) => {
    const objectUrl = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      reject(new Error('Failed to decode image via HTMLImageElement'));
    };
    img.src = objectUrl;
  });
}

/**
 * Convert an already-fetched image Blob to a PNG Blob.
 *
 * @param {Blob} sourceBlob
 * @param {{ size?: number }} [options]
 * @returns {Promise<{ blob: Blob, bytes: Uint8Array, wasConverted: boolean }>}
 */
export async function convertBlobToPng(sourceBlob, options = {}) {
  const targetSize = Number(options.size || 0);
  const rawBuffer = await sourceBlob.arrayBuffer();
  const rawBytes = new Uint8Array(rawBuffer);

  // Fast lossless path: already PNG and no resize requested
  if (targetSize <= 0 && isPngBytes(rawBytes)) {
    return {
      blob: new Blob([rawBytes], { type: 'image/png' }),
      bytes: rawBytes,
      wasConverted: false,
    };
  }

  let pngBlob;
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(sourceBlob);
      try {
        pngBlob = await renderSourceToPngBlob(bitmap, bitmap.width, bitmap.height, targetSize);
      } finally {
        bitmap.close();
      }
    } catch (bitmapErr) {
      if (typeof document !== 'undefined') {
        const img = await loadHtmlImageFromBlob(sourceBlob);
        pngBlob = await renderSourceToPngBlob(
          img,
          img.naturalWidth || img.width || 128,
          img.naturalHeight || img.height || 128,
          targetSize
        );
      } else {
        throw bitmapErr;
      }
    }
  } else if (typeof document !== 'undefined') {
    const img = await loadHtmlImageFromBlob(sourceBlob);
    pngBlob = await renderSourceToPngBlob(
      img,
      img.naturalWidth || img.width || 128,
      img.naturalHeight || img.height || 128,
      targetSize
    );
  } else {
    throw new Error('No image decoder available');
  }

  const outBytes = new Uint8Array(await pngBlob.arrayBuffer());
  return {
    blob: pngBlob,
    bytes: outBytes,
    wasConverted: true,
  };
}

/**
 * Fetch an image URL and return it as a PNG Blob + Uint8Array.
 *
 * @param {string} url
 * @param {{ size?: number, signal?: AbortSignal }} [options]
 * @returns {Promise<{ blob: Blob, bytes: Uint8Array, wasConverted: boolean }>}
 */
export async function fetchImageAsPngBlob(url, options = {}) {
  const response = await fetch(url, {
    credentials: 'omit',
    signal: options.signal,
  });

  if (!response.ok) {
    throw new Error(`Image fetch failed (${response.status})`);
  }

  const sourceBlob = await response.blob();
  return convertBlobToPng(sourceBlob, options);
}

/**
 * Convert a Blob to a base64 Data URL (safe in MV3 service workers where URL.createObjectURL is unavailable).
 * @param {Blob} blob
 * @returns {Promise<string>}
 */
export async function blobToBase64DataUrl(blob) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  const parts = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    parts.push(String.fromCharCode(...slice));
  }
  const base64 = btoa(parts.join(''));
  return `data:${blob.type || 'image/png'};base64,${base64}`;
}
