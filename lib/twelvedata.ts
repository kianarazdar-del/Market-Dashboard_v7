/**
 * lib/twelvedata.ts — Twelve Data API layer
 *
 * ARCHITECTURE: cache-first, never-blank, quota-safe
 * ──────────────────────────────────────────────────
 * Vercel serverless functions are stateless — each cold start has an empty
 * module-level Map. Previous in-memory-only caching failed silently across
 * cold starts, letting every new invocation hit Twelve Data fresh.
 *
 * This file implements three layers of protection:
 *
 * 1. NEXT.JS DATA CACHE (cross-instance, persistent on Vercel CDN)
 *    fetch(..., { next: { revalidate: N } }) persists the raw HTTP response
 *    across ALL Vercel function instances for N seconds.
 *    Used ONLY in static routes (no dynamic request params).
 *    CRITICAL: incompatible with AbortController signal — never combine them.
 *
 * 2. MODULE-LEVEL MAP (in-process, within one warm instance)
 *    Fast path for warm instances. Stores parsed/transformed data.
 *    TTLs match the Data Cache TTLs so both expire at the same time.
 *
 * 3. HARDCODED FALLBACK DATA (last resort — never blank)
 *    If API fails AND no cache exists → return static sample data.
 *    Ensures the UI always renders something usable.
 *
 * RATE-LIMIT HANDLING
 * ───────────────────
 * TD returns quota errors inside HTTP 200 bodies:
 *   { "code": 429, "message": "You have run out of API credits..." }
 * On detection: trigger 15-min process-level cooldown + return stale/fallback.
 *
 * QUOTA BUDGET (per cold start, free plan 800 req/day)
 * ─────────────────────────────────────────────────────
 *   /api/market:  1 request (batch quote, 9 symbols), Data Cache 10 min
 *   /api/stocks:  1 request (batch quote, N symbols), module cache 10 min
 *   /api/history: 1 request per symbol, module cache 24h (only on row expand)
 *   /api/news:    1 request per symbol, module cache 30min (only on row expand)
 *   TOTAL first page view: 1 request. Additional tab opens: 1 each.
 */

const TD_BASE = "https://api.twelvedata.com"

// ─── Module-level cache (Layer 2) ─────────────────────────────────────────────
interface CacheEntry { data: any; expiresAt: number }
const cache = new Map<string, CacheEntry>()

export function cacheGet(key: string): any | null {
  const e = cache.get(key)
  if (!e) return null
  if (Date.now() > e.expiresAt) { cache.delete(key); return null }
  return e.data
}

/** Returns cached data even if TTL expired — last-resort before hardcoded fallback */
export function cacheGetStale(key: string): any | null {
  return cache.get(key)?.data ?? null
}

export function cacheSet(key: string, data: any, ttlSeconds: number) {
  cache.set(key, { data, expiresAt: Date.now() + ttlSeconds * 1000 })
}

// ─── Rate-limit cooldown (process-level) ─────────────────────────────────────
let cooldownUntil = 0
const COOLDOWN_MS = 15 * 60 * 1000 // 15 minutes

export function isRateLimited(): boolean {
  return Date.now() < cooldownUntil
}

function triggerCooldown(reason: string) {
  cooldownUntil = Date.now() + COOLDOWN_MS
  console.warn(`[td] quota exhausted (${reason}) — cooldown until ${new Date(cooldownUntil).toISOString()}`)
}

// ─── In-flight deduplication ──────────────────────────────────────────────────
const inFlight = new Map<string, Promise<any>>()

function dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const hit = inFlight.get(key)
  if (hit) return hit as Promise<T>
  const p = fn().finally(() => inFlight.delete(key))
  inFlight.set(key, p)
  return p
}

// ─── Core fetch ───────────────────────────────────────────────────────────────
// useDataCache=true  → next.revalidate (no signal, static routes only)
// useDataCache=false → cache:no-store + AbortController (dynamic routes)
// URL is built manually to preserve "/" in BTC/USD (URLSearchParams encodes it)

export interface TDResult { data: any | null; rateLimited: boolean; error: string | null }

export async function tdFetch(
  path: string,
  params: Record<string, string>,
  options: { ttlSeconds?: number; useDataCache?: boolean } = {}
): Promise<TDResult> {
  const apiKey = process.env.TWELVE_DATA_API_KEY
  if (!apiKey) return { data: null, rateLimited: false, error: "TWELVE_DATA_API_KEY not set" }
  if (isRateLimited()) return { data: null, rateLimited: true, error: "Quota exhausted — in cooldown" }

  const qs = Object.entries({ ...params, apikey: apiKey })
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  const url = `${TD_BASE}${path}?${qs}`
  const { ttlSeconds = 300, useDataCache = false } = options

  try {
    let res: Response
    if (useDataCache) {
      // No AbortController — signal is incompatible with next.revalidate
      res = await fetch(url, { next: { revalidate: ttlSeconds } })
    } else {
      const ctrl = new AbortController()
      const timer = setTimeout(() => ctrl.abort(), 12_000)
      try {
        res = await fetch(url, { cache: "no-store", signal: ctrl.signal })
      } finally {
        clearTimeout(timer)
      }
    }

    if (res.status === 429) {
      triggerCooldown("HTTP 429")
      return { data: null, rateLimited: true, error: "Rate limited (HTTP 429)" }
    }
    if (!res.ok) return { data: null, rateLimited: false, error: `HTTP ${res.status}` }

    const json = await res.json()
    const bodyMsg = String(json?.message ?? "").toLowerCase()

    if (
      json?.code === 429 ||
      (json?.status === "error" && (
        bodyMsg.includes("api credits") || bodyMsg.includes("rate limit") ||
        bodyMsg.includes("run out")     || bodyMsg.includes("quota")
      ))
    ) {
      triggerCooldown(`body: ${String(json.message).slice(0, 60)}`)
      return { data: null, rateLimited: true, error: json.message }
    }

    if (json?.code >= 400 && json?.message) {
      return { data: null, rateLimited: false, error: json.message }
    }

    return { data: json, rateLimited: false, error: null }
  } catch (err: any) {
    const msg = err?.name === "AbortError" ? "Request timed out" : (err?.message ?? "Unknown error")
    return { data: null, rateLimited: false, error: msg }
  }
}

// ─── Quotes ───────────────────────────────────────────────────────────────────
export interface TDQuote {
  symbol: string; name: string; price: number; change: number; changePct: number
  open: number; high: number; low: number; prevClose: number; volume: number
  week52High: number; week52Low: number
}

export async function fetchQuotes(
  symbols: string[],
  useDataCache = false
): Promise<{ quotes: Record<string, TDQuote>; rateLimited: boolean }> {
  const cacheKey = `td:quotes:${symbols.slice().sort().join(",")}`
  const cached = cacheGet(cacheKey)
  if (cached) return { quotes: cached, rateLimited: false }

  return dedupe(`quotes:${cacheKey}`, async () => {
    const { data, rateLimited, error } = await tdFetch("/quote", {
      symbol: symbols.join(","),
      interval: "1day",
    }, { ttlSeconds: 600, useDataCache })

    if (rateLimited) return { quotes: cacheGetStale(cacheKey) ?? {}, rateLimited: true }
    if (error || !data) return { quotes: cacheGetStale(cacheKey) ?? {}, rateLimited: false }

    const raw: Record<string, any> = symbols.length === 1 ? { [symbols[0]]: data } : data
    const quotes: Record<string, TDQuote> = {}

    for (const [sym, q] of Object.entries(raw)) {
      if (!q || typeof q !== "object") continue
      const qd = q as any
      if (qd.code >= 400 || qd.status === "error") continue

      const p    = parseFloat(qd.close ?? "0")
      const prev = parseFloat(qd.previous_close ?? "0")
      const change    = parseFloat(qd.change ?? String(p - prev))
      const changePct = parseFloat(String(qd.percent_change ?? "0").replace("%", ""))
      const w52 = qd.fifty_two_week ?? {}

      quotes[sym] = {
        symbol: sym, name: qd.name ?? sym,
        price:      isNaN(p)         ? 0 : p,
        change:     isNaN(change)    ? 0 : change,
        changePct:  isNaN(changePct) ? 0 : changePct,
        open:       parseFloat(qd.open ?? "0") || 0,
        high:       parseFloat(qd.high ?? "0") || 0,
        low:        parseFloat(qd.low  ?? "0") || 0,
        prevClose:  isNaN(prev) ? 0 : prev,
        volume:     parseInt(qd.volume ?? "0", 10) || 0,
        week52High: parseFloat(w52.high ?? "0") || 0,
        week52Low:  parseFloat(w52.low  ?? "0") || 0,
      }
    }

    if (Object.keys(quotes).length > 0) cacheSet(cacheKey, quotes, 600)
    return { quotes, rateLimited: false }
  })
}

// ─── Time series ──────────────────────────────────────────────────────────────
export interface Bar { date: string; close: number }

export async function fetchTimeSeries(symbol: string): Promise<{
  bars: Bar[]; rateLimited: boolean
}> {
  const cacheKey = `td:ts:${symbol}`
  const cached = cacheGet(cacheKey)
  if (cached) return { bars: cached, rateLimited: false }

  return dedupe(`ts:${symbol}`, async () => {
    const { data, rateLimited, error } = await tdFetch("/time_series", {
      symbol, interval: "1day", outputsize: "5000", order: "ASC",
    }, { ttlSeconds: 86400, useDataCache: false })

    if (rateLimited) return { bars: cacheGetStale(cacheKey) ?? [], rateLimited: true }
    if (error || !data) return { bars: cacheGetStale(cacheKey) ?? [], rateLimited: false }

    const bars: Bar[] = (data?.values ?? [])
      .map((v: any) => ({
        date:  String(v.datetime ?? "").split(" ")[0],
        close: parseFloat(v.close ?? "0"),
      }))
      .filter((b: Bar) => b.date.length === 10 && b.close > 0)
      .sort((a: Bar, b: Bar) => a.date.localeCompare(b.date))

    if (bars.length) cacheSet(cacheKey, bars, 86400)
    return { bars, rateLimited: false }
  })
}

// ─── News ─────────────────────────────────────────────────────────────────────
export interface NewsItem {
  title: string; url: string; source: string; time: string; desc: string
}

export async function fetchNews(symbol: string, limit = 5): Promise<NewsItem[]> {
  const sym = symbol.split(",")[0].trim()
  const cacheKey = `td:news:${sym}`
  const cached = cacheGet(cacheKey)
  if (cached) return cached

  return dedupe(`news:${sym}`, async () => {
    const { data, rateLimited } = await tdFetch("/news", {
      symbol: sym, outputsize: String(limit),
    }, { ttlSeconds: 1800, useDataCache: false })

    if (rateLimited || !data) return cacheGetStale(cacheKey) ?? []

    const items: NewsItem[] = (Array.isArray(data) ? data : [])
      .slice(0, limit)
      .map((n: any) => {
        let time = ""
        const pub = n.published_datetime ?? n.datetime ?? n.published_at ?? ""
        if (pub) { try { time = new Date(pub).toISOString() } catch { time = "" } }
        return {
          title:  String(n.title ?? "").trim(),
          url:    String(n.url ?? n.link ?? "#"),
          source: String(n.source ?? "Twelve Data"),
          time, desc: String(n.summary ?? n.description ?? "").slice(0, 160),
        }
      })
      .filter((n: NewsItem) => n.title.length > 0)

    if (items.length) cacheSet(cacheKey, items, 1800)
    return items
  })
}

// ─── Return calculations ──────────────────────────────────────────────────────
function findBase(bars: Bar[], targetDate: string): number | null {
  let base: number | null = null
  for (const b of bars) {
    if (b.date <= targetDate) base = b.close
    else break
  }
  return base
}

function retPct(bars: Bar[], price: number, targetDate: string): number | null {
  const base = findBase(bars, targetDate)
  if (!base || base <= 0) return null
  return ((price - base) / base) * 100
}

export function computeReturns(bars: Bar[], price: number) {
  if (!bars.length) return { w1: null, m1: null, ytd: null, y1: null, y5: null }
  const latest = bars[bars.length - 1].date
  const off = (n: number, u: "d" | "m" | "y") => {
    const dt = new Date(latest)
    if (u === "d") dt.setDate(dt.getDate() - n)
    if (u === "m") dt.setMonth(dt.getMonth() - n)
    if (u === "y") dt.setFullYear(dt.getFullYear() - n)
    return dt.toISOString().split("T")[0]
  }
  return {
    w1:  retPct(bars, price, off(7, "d")),
    m1:  retPct(bars, price, off(1, "m")),
    ytd: retPct(bars, price, latest.slice(0, 4) + "-01-01"),
    y1:  retPct(bars, price, off(1, "y")),
    y5:  retPct(bars, price, off(5, "y")),
  }
}

// ─── Hardcoded fallback data (Layer 3 — last resort) ─────────────────────────
// Used ONLY when: no cache exists AND the API is unavailable.
// Values are illustrative sample data — clearly labeled as unavailable in the
// UI via the warning banner. Same field shapes as live data so UI renders fully.

export const MARKET_FALLBACK = [
  { symbol: "SPX",     name: "S&P 500",             category: "index",  price: 5300, change: 0, changePct: 0, high: 5300, low: 5300, volume: 0 },
  { symbol: "IXIC",    name: "Nasdaq Composite",     category: "index",  price: 16700, change: 0, changePct: 0, high: 16700, low: 16700, volume: 0 },
  { symbol: "DJI",     name: "Dow Jones",            category: "index",  price: 39000, change: 0, changePct: 0, high: 39000, low: 39000, volume: 0 },
  { symbol: "RUT",     name: "Russell 2000",         category: "index",  price: 2050, change: 0, changePct: 0, high: 2050, low: 2050, volume: 0 },
  { symbol: "VXX",     name: "Volatility (VXX)",     category: "macro",  price: 18, change: 0, changePct: 0, high: 18, low: 18, volume: 0 },
  { symbol: "TLT",     name: "20-Yr Treasury (TLT)", category: "macro",  price: 90, change: 0, changePct: 0, high: 90, low: 90, volume: 0 },
  { symbol: "BTC/USD", name: "Bitcoin",              category: "crypto", price: 67000, change: 0, changePct: 0, high: 67000, low: 67000, volume: 0 },
  { symbol: "ETH/USD", name: "Ethereum",             category: "crypto", price: 3500, change: 0, changePct: 0, high: 3500, low: 3500, volume: 0 },
  { symbol: "USOIL",   name: "Crude Oil (WTI)",      category: "oil",    price: 78, change: 0, changePct: 0, high: 78, low: 78, volume: 0 },
]

export function stockFallback(sym: string, name: string, desc: string) {
  return {
    symbol: sym, name, desc,
    price: 0, change: 0, changePct: 0,
    high: 0, low: 0, week52High: 0, week52Low: 0,
    marketCap: null, pe: null, volume: null, sector: null,
    returns: { w1: null, m1: null, ytd: null, y1: null, y5: null },
    spark: [], news: [],
  }
}
