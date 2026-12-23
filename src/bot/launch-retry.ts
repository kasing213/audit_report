/**
 * Keeps the Telegram bot launched. Telegraf's launch() rejects when Telegram
 * can't be reached at start (getMe / deleteWebhook) or on a 401/409 while
 * polling (409: two instances polling during a deploy); after that the bot
 * never polls again, while the server stays up. This relaunches after a wait
 * (2s, 5s, 10s, 30s, then every minute) until it runs, and stops trying once
 * the app is shutting down. A launch that resolves means the bot was stopped
 * on purpose: no relaunch. A bot that ran for 5 minutes or more before failing
 * starts again from the short wait.
 */

export const LAUNCH_RETRY_WAITS_MS = [2000, 5000, 10000, 30000, 60000];
const RAN_LONG_ENOUGH_MS = 5 * 60 * 1000;

export interface KeepLaunchedOptions {
  isStopping: () => boolean;
  onError?: (error: unknown, attempt: number, waitMs: number) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

export async function keepLaunched(launch: () => Promise<void>, opts: KeepLaunchedOptions): Promise<void> {
  const sleep = opts.sleep ?? (ms => new Promise<void>(resolve => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  let attempt = 0;
  for (;;) {
    const startedAt = now();
    try {
      await launch();
      return;
    } catch (error) {
      if (opts.isStopping()) return;
      if (now() - startedAt >= RAN_LONG_ENOUGH_MS) attempt = 0;
      const waitMs = LAUNCH_RETRY_WAITS_MS[Math.min(attempt, LAUNCH_RETRY_WAITS_MS.length - 1)];
      attempt++;
      opts.onError?.(error, attempt, waitMs);
      await sleep(waitMs);
      if (opts.isStopping()) return;
    }
  }
}
