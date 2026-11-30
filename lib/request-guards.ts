// Shared guards for public POST endpoints (donations, contact form).

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/

export const NO_STORE_HEADERS = {
  'Cache-Control': 'private, no-store',
}

export function getClientIp(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')
  if (forwarded) {
    const first = forwarded.split(',')[0]?.trim()
    if (first) return first
  }
  return request.headers.get('x-real-ip')?.trim() || 'unknown'
}

// Browsers send an Origin header on every POST made with fetch, including
// same-origin ones, so a request with neither Origin nor Referer did not come
// from our pages. This only filters out unsophisticated scripts (headers can
// be forged); the rate limiter and Stripe Radar are the real defences.
export function isSameOrigin(request: Request): boolean {
  const source = request.headers.get('origin') || request.headers.get('referer')
  if (!source) return false

  try {
    const sourceHost = new URL(source).host
    const requestHost = request.headers.get('x-forwarded-host') || request.headers.get('host')
    if (requestHost && sourceHost === requestHost) return true

    const configuredSiteUrl = process.env.NEXT_PUBLIC_SITE_URL || process.env.NEXT_PUBLIC_BASE_URL
    if (configuredSiteUrl && sourceHost === new URL(configuredSiteUrl).host) return true

    return false
  } catch {
    return false
  }
}

export type RateLimitResult = { limited: boolean; retryAfterSeconds: number }

// Per-instance sliding-window rate limiter. Pair with Vercel Firewall or
// distributed storage (e.g. Upstash) for global enforcement across regions.
export function createRateLimiter({ windowMs, maxRequests }: { windowMs: number; maxRequests: number }) {
  const requestLog = new Map<string, number[]>()

  return function isRateLimited(ip: string, now: number = Date.now()): RateLimitResult {
    const windowStart = now - windowMs
    const recent = (requestLog.get(ip) ?? []).filter((ts) => ts > windowStart)

    if (recent.length >= maxRequests) {
      const oldest = recent[0] ?? now
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - now) / 1000))
      requestLog.set(ip, recent)
      return { limited: true, retryAfterSeconds }
    }

    recent.push(now)
    requestLog.set(ip, recent)

    // Periodically prune stale IPs to bound memory usage
    if (requestLog.size > 1000) {
      for (const [key, timestamps] of requestLog.entries()) {
        if (timestamps.every((ts) => ts <= windowStart)) {
          requestLog.delete(key)
        }
      }
    }

    return { limited: false, retryAfterSeconds: 0 }
  }
}
