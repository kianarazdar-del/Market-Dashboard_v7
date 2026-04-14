/**
 * GET /api/history?symbol=AAPL
 *
 * Lazy history — called only when a stock row is expanded.
 * Returns spark (last 60 bars) + computed period returns + 52-week range.
 *
 * Cost: 1 TD request per symbol, cached 24h.
 * Second expand of same symbol within 24h: 0 TD calls (module cache).
 *
 * On failure (rate-limited, no cache): returns empty spark + null returns.
 * The UI shows "N/A" badges and no chart — acceptable graceful degradation.
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchTimeSeries, computeReturns } from "@/lib/twelvedata"

const EMPTY = {
  spark: [], returns: { w1: null, m1: null, ytd: null, y1: null, y5: null },
  week52High: 0, week52Low: 0,
}

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim().toUpperCase() ?? ""
  if (!symbol || !process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json(EMPTY)
  }

  try {
    const { bars, rateLimited } = await fetchTimeSeries(symbol)
    if (rateLimited || !bars.length) return NextResponse.json({ ...EMPTY, rateLimited })

    const lastPrice  = bars[bars.length - 1]?.close ?? 0
    const spark      = bars.slice(-60)
    const returns    = computeReturns(bars, lastPrice)
    const last252    = bars.slice(-252)
    const week52High = last252.length ? Math.max(...last252.map(b => b.close)) : 0
    const week52Low  = last252.length ? Math.min(...last252.map(b => b.close)) : 0

    return NextResponse.json({ spark, returns, week52High, week52Low })
  } catch {
    return NextResponse.json(EMPTY)
  }
}
