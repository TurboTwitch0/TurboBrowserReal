export const FRAME_WINDOW = 5;
const bufferLimit = 64 * 1024;

export function captureBudget(bufferedBytes = 0, outstandingFrames = 0, unpaintedFrames = 0) {
  if (bufferedBytes > bufferLimit || outstandingFrames >= FRAME_WINDOW) return { fps: 6, quality: 55, drop: true };
  if (bufferedBytes > 40 * 1024 || unpaintedFrames >= 8) return { fps: 9, quality: 55, drop: false };
  if (bufferedBytes > 16 * 1024 || unpaintedFrames >= 3) return { fps: 16, quality: 58, drop: false };
  return { fps: 24, quality: 60, drop: false };
}
