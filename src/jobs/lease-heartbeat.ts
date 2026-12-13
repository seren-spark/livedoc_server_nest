/** A failed renewal fences all subsequent writes. Pollers can reclaim after expiry. */
export function startLeaseHeartbeat(expires: Date, renew: () => Promise<boolean>) {
  const controller = new AbortController();
  const interval = Math.max(50, Math.floor((expires.getTime() - Date.now()) / 3));
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      if (!(await renew())) throw new Error('Worker lease lost');
    } catch (error) {
      clearInterval(timer);
      controller.abort(error);
    } finally {
      busy = false;
    }
  }, interval);
  return {
    signal: controller.signal,
    stop: () => clearInterval(timer),
  };
}
