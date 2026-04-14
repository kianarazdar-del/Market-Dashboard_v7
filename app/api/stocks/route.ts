/**
 * GET /api/stocks?symbols=AMZN,TSLA,...
 * Powers My Stocks, Watch List, and Tech & AI tabs.
 *
 * DYNAMIC ROUTE (reads searchParams) → Next.js Data Cache is bypassed.
 * Module-level cache covers warm instances. Hardcoded fallback covers cold starts.
 *
 * NEVER-BLANK GUARANTEE:
 *   1. Module cache (warm instance) → 0 TD calls
 *   2. In-process cooldown → stale or per-symbol fallback rows
 *   3. Fetch quotes → 1 TD call for all symbols batched
 *   4. If fetch fails → per-symbol fallback rows with price:0
 *
 * History/spark/returns: NOT fetched here (saves N TD calls per page load).
 * Loaded lazily via /api/history?symbol=X only when a row is expanded.
 * UI shows N/A badges for return columns until row is expanded — acceptable.
 *
 * Cache TTLs: full result 10 min module-level
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchQuotes, cacheGet, cacheSet, cacheGetStale, isRateLimited, stockFallback } from "@/lib/twelvedata"

const NAMES: Record<string, string> = {
  AMZN:"Amazon", TEM:"Tempus AI", INTC:"Intel", VOO:"Vanguard S&P 500 ETF",
  QQQM:"Invesco Nasdaq-100 ETF", VST:"Vistra Corp", TSLA:"Tesla",
  SMCI:"Super Micro Computer", PLTR:"Palantir", NVDA:"NVIDIA",
  MSFT:"Microsoft", GOOGL:"Alphabet (Google)", META:"Meta Platforms",
  AMD:"Advanced Micro Devices", ADBE:"Adobe", CRM:"Salesforce",
  ORCL:"Oracle", AVGO:"Broadcom",
}

const DESCRIPTIONS: Record<string, string> = {
  AMZN: "World's largest e-commerce company and cloud provider (AWS). Advertising is a major and fast-growing profit driver.",
  TEM:  "Applies AI to healthcare — particularly oncology and genomics — helping doctors make better treatment decisions.",
  INTC: "Largest U.S. chip company by revenue. Undergoing a major transformation to rebuild its manufacturing competitiveness.",
  VOO:  "Tracks the S&P 500 — 500 large U.S. companies. One of the world's lowest-cost index funds.",
  QQQM: "Tracks the Nasdaq-100 — 100 largest non-financial Nasdaq companies. Heavy tech exposure.",
  VST:  "Major U.S. power generator with nuclear and natural gas assets. Increasingly viewed as an AI data center power play.",
  TSLA: "World's leading EV maker, plus energy storage and solar. CEO Elon Musk's actions significantly move the stock.",
  SMCI: "Makes high-performance servers for AI and data center workloads. Tightly tied to the GPU/AI build-out.",
  PLTR: "AI-powered data analytics platforms for government and enterprise. AIP is its key commercial growth product.",
  NVDA: "Designs GPUs that power AI training. The H100 and Blackwell chips made NVIDIA the defining AI infrastructure company.",
  MSFT: "Cloud (Azure), Office 365, and deep OpenAI partnership. Copilot AI is being embedded across all products.",
  GOOGL:"Google parent — search dominates revenue, but Google Cloud is growing fast. Racing to integrate AI everywhere.",
  META: "Facebook, Instagram, WhatsApp. Investing heavily in AI ad targeting and the metaverse via Reality Labs.",
  AMD:  "CPUs and GPUs competing with Intel and NVIDIA. MI300X AI accelerators are gaining enterprise traction.",
  ADBE: "Creative software (Photoshop, Premiere, Acrobat). Firefly AI is being integrated across Creative Cloud.",
  CRM:  "World's leading CRM platform. Einstein AI and Agentforce are central to automating enterprise workflows.",
  ORCL: "Enterprise databases, cloud infra, and business apps. OCI growing fast, partly driven by AI workload demand.",
  AVGO: "Diversified semiconductor company — networking, storage, wireless chips. Added major software business via VMware.",
}

const TTL_RESULT = 600 // 10 min

// Build per-symbol fallback row (used when API unavailable + no cache)
function buildFallback(symbols: string[]) {
  return symbols.map(sym =>
    stockFallback(sym, NAMES[sym] ?? sym, DESCRIPTIONS[sym] ?? "")
  )
}

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get("symbols") ?? ""
  const symbols = raw.split(",").map(s => s.trim().toUpperCase()).filter(Boolean)
  if (!symbols.length) return NextResponse.json({ error: "no symbols", data: [] }, { status: 400 })

  const resultKey = `td:stocks:${symbols.slice().sort().join(",")}`

  // No API key — return fallback rows immediately so UI renders
  if (!process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({
      data: buildFallback(symbols), ts: Date.now(),
      warning: "TWELVE_DATA_API_KEY not configured — showing placeholder data.",
    })
  }

  // ── Layer 1: Module cache ─────────────────────────────────────────────────
  const fullHit = cacheGet(resultKey)
  if (fullHit) return NextResponse.json({ data: fullHit, ts: Date.now(), cached: true })

  // ── Layer 2: Cooldown → stale or per-symbol fallback ─────────────────────
  if (isRateLimited()) {
    const stale = cacheGetStale(resultKey)
    return NextResponse.json({
      data: stale ?? buildFallback(symbols), ts: Date.now(), rateLimited: true,
      warning: "Live data unavailable — showing " + (stale ? "cached" : "placeholder") + " data.",
    })
  }

  // ── Layer 3: Batch quotes — 1 TD call for all symbols ────────────────────
  const { quotes: quoteMap, rateLimited } = await fetchQuotes(symbols, false)

  if (rateLimited) {
    const stale = cacheGetStale(resultKey)
    return NextResponse.json({
      data: stale ?? buildFallback(symbols), ts: Date.now(), rateLimited: true,
      warning: "Live data unavailable — showing " + (stale ? "cached" : "placeholder") + " data.",
    })
  }

  // ── Assemble — quotes only, history deferred to /api/history on row expand ─
  const results = symbols.map(sym => {
    const q = quoteMap[sym]
    if (!q) return stockFallback(sym, NAMES[sym] ?? sym, DESCRIPTIONS[sym] ?? "")
    return {
      symbol:     sym,
      name:       NAMES[sym]        ?? q.name ?? sym,
      desc:       DESCRIPTIONS[sym] ?? "",
      price:      q.price,
      change:     q.change,
      changePct:  q.changePct,
      high:       q.high,
      low:        q.low,
      week52High: q.week52High,
      week52Low:  q.week52Low,
      marketCap:  null,
      pe:         null,
      volume:     q.volume,
      sector:     null,
      returns:    { w1: null, m1: null, ytd: null, y1: null, y5: null },
      spark:      [],
      news:       [],
    }
  })

  cacheSet(resultKey, results, TTL_RESULT)
  return NextResponse.json({ data: results, ts: Date.now(), cached: false })
}
