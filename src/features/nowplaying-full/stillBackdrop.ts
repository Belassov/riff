export const STILL_COVER_SIZE = 128;
const BLUR_RADIUS = 64;

/** Center crop as with object-fit: cover, then scale the CSS blur to the backing store. */
export function stillCoverRaster(w: number, h: number, imageWidth: number, imageHeight: number) {
  const scale = Math.min(1, STILL_COVER_SIZE / Math.max(w, h));
  const cropScale = Math.min(imageWidth / w, imageHeight / h);
  const sw = w * cropScale, sh = h * cropScale;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
    blur: BLUR_RADIUS * scale,
    sx: (imageWidth - sw) / 2,
    sy: (imageHeight - sh) / 2,
    sw,
    sh,
  };
}
