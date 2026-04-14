/**
 * GET /api/market — Market Overview tab
 *
 * STATIC ROUTE — no dynamic request params → Next.js Data Cache works.
 * The batch /quote HTTP response is cached at the Vercel CDN edge for 10 min,
 * shared across ALL concurrent function instances. Cold-start cost: 1 TD call.
 *
 * NEVER-BLANK GUARANTEE (three layers):
 *   1. Module cache (warm instance)  → 0 TD calls, instant response
 *   2. Next.js Data Cache (CDN edge) → 0 TD calls, network response from edge
 *   3. Stale module cache (expired)  → return stale data + warning banner
 *   4. Hardcoded MARKET_FALLBACK     → return safe static data + warning banner
 *
 * Cache TTLs: quotes 10 min, sparks {} (not fetched — saves quota)
 */
import { NextResponse } from "next/server"
import { fetchQuotes, cacheGet, cacheSet, cacheGetStale, isRateLimited, MARKET_FALLBACK } from "@/lib/twelvedata"

const ALL_SYMBOLS = ["SPX", "IXIC", "DJI", "RUT", "VXX", "TLT", "BTC/USD", "ETH/USD", "USOIL"]

const NAMES: Record<string, string> = {
  SPX: "S&P 500", IXIC: "Nasdaq Composite", DJI: "Dow Jones", RUT: "Russell 2000",
  VXX: "Volatility (VXX)", TLT: "20-Yr Treasury (TLT)",
  "BTC/USD": "Bitcoin", "ETH/USD": "Ethereum", USOIL: "Crude Oil (WTI)",
}

const CATEGORY: Record<string, string> = {
  SPX: "index", IXIC: "index", DJI: "index", RUT: "index",
  VXX: "macro", TLT: "macro",
  "BTC/USD": "crypto", "ETH/USD": "crypto", USOIL: "oil",
}

const KEY_QUOTES = "td:market:quotes"
const TTL_QUOTES = 600 // 10 min

export async function GET() {
  // No API key configured — return fallback so UI renders
  if (!process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({
      quotes: MARKET_FALLBACK, sparks: {}, news: [], ts: Date.now(),
      warning: "TWELVE_DATA_API_KEY not configured — showing sample data. Add the key in Vercel → Environment Variables.",
    })
  }

  // ── Layer 1: Module-level cache (warm instance) ───────────────────────────
  const moduleQ = cacheGet(KEY_QUOTES)
  if (moduleQ) {
    return NextResponse.json({ quotes: moduleQ, sparks: {}, news: [], ts: Date.now(), cached: true })
  }

  // ── Layer 2: In cooldown → stale or fallback ──────────────────────────────
  if (isRateLimited()) {
    const stale = cacheGetStale(KEY_QUOTES)
    return NextResponse.json({
      quotes: stale ?? MARKET_FALLBACK, sparks: {}, news: [], ts: Date.now(),
      rateLimited: true,
      warning: "Live data temporarily unavailable — showing " + (stale ? "cached" : "sample") + " data.",
    })
  }

  // ── Layer 3: Fetch from Twelve Data (1 request, Data Cache 10 min) ────────
  const { quotes: rawQ, rateLimited } = await fetchQuotes(ALL_SYMBOLS, true)

  if (rateLimited) {
    const stale = cacheGetStale(KEY_QUOTES)
    return NextResponse.json({
      quotes: stale ?? MARKET_FALLBACK, sparks: {}, news: [], ts: Date.now(),
      rateLimited: true,
      warning: "Live data temporarily unavailable — showing " + (stale ? "cached" : "sample") + " data.",
    })
  }

  if (Object.keys(rawQ).length === 0) {
    // API returned nothing (network error, bad key, etc.) — use stale or fallback
    const stale = cacheGetStale(KEY_QUOTES)
    return NextResponse.json({
      quotes: stale ?? MARKET_FALLBACK, sparks: {}, news: [], ts: Date.now(),
      warning: "Market data unavailable — showing " + (stale ? "cached" : "sample") + " data.",
    })
  }

  // Shape quotes for the frontend
  const quotes = ALL_SYMBOLS.filter(sym => rawQ[sym]).map(sym => ({
    symbol:    sym,
    name:      NAMES[sym] ?? rawQ[sym].name ?? sym,
    category:  CATEGORY[sym] ?? "index",
    price:     rawQ[sym].price,
    change:    rawQ[sym].change,
    changePct: rawQ[sym].changePct,
    high:      rawQ[sym].high,
    low:       rawQ[sym].low,
    volume:    rawQ[sym].volume,
  }))

  // Fill any missing symbols with fallback entries so the UI never has gaps
  const missing = MARKET_FALLBACK.filter(f => !quotes.find(q => q.symbol === f.symbol))
  const fullQuotes = [...quotes, ...missing]

  cacheSet(KEY_QUOTES, fullQuotes, TTL_QUOTES)

  return NextResponse.json({ quotes: fullQuotes, sparks: {}, news: [], ts: Date.now(), cached: false })
}
