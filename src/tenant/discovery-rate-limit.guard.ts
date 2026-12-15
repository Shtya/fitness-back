import { CanActivate, ExecutionContext, HttpException, HttpStatus, Injectable } from '@nestjs/common';

type Window = { count: number; resetAt: number };

/** Fixed-window counter held in memory, per server process. */
export class WindowCounter {
  private readonly windows = new Map<string, Window>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 20_000,
  ) {}

  /** Seconds to wait, or 0 when the hit is allowed. */
  hit(key: string, now = Date.now()): number {
    const current = this.windows.get(key);
    if (!current || current.resetAt <= now) {
      if (this.windows.size >= this.maxKeys) this.evict(now);
      this.windows.set(key, { count: 1, resetAt: now + this.windowMs });
      return 0;
    }
    current.count += 1;
    return current.count > this.limit ? Math.ceil((current.resetAt - now) / 1000) : 0;
  }

  private evict(now: number) {
    for (const [key, w] of this.windows) if (w.resetAt <= now) this.windows.delete(key);
    // Still full of live windows: drop the oldest instead of growing without bound.
    for (const key of this.windows.keys()) {
      if (this.windows.size < this.maxKeys) break;
      this.windows.delete(key);
    }
  }
}

/**
 * Limits the public "which brand is this?" lookups. A gym shares one address, so the
 * per-address allowance is generous; the hourly one is what stops bulk harvesting.
 * The answer is the same whether or not the email or code exists.
 */
@Injectable()
export class DiscoveryRateLimitGuard implements CanActivate {
  private readonly perMinute = new WindowCounter(20, 60_000);
  private readonly perHour = new WindowCounter(200, 60 * 60_000);

  canActivate(ctx: ExecutionContext): boolean {
    const http = ctx.switchToHttp();
    const req = http.getRequest();
    // req.ip honours `trust proxy`; the raw x-forwarded-for header can be forged.
    const ip = String(req.ip || req.socket?.remoteAddress || 'unknown');
    const wait = Math.max(this.perMinute.hit(ip), this.perHour.hit(ip));
    if (wait > 0) {
      http.getResponse()?.setHeader?.('Retry-After', String(wait));
      throw new HttpException('Too many attempts. Please wait a moment and try again.', HttpStatus.TOO_MANY_REQUESTS);
    }
    return true;
  }
}
