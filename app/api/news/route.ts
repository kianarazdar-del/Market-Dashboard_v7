/**
 * GET /api/news?symbol=AAPL
 *
 * Lazy news — called only when a stock row is expanded.
 * fetchNews() handles 30-min module-level caching internally.
 * Always returns { news: [] } on any failure — never errors.
 */
import { NextRequest, NextResponse } from "next/server"
import { fetchNews } from "@/lib/twelvedata"

export async function GET(req: NextRequest) {
  const symbol = req.nextUrl.searchParams.get("symbol")?.trim().toUpperCase() ?? ""
  if (!symbol || !process.env.TWELVE_DATA_API_KEY) {
    return NextResponse.json({ news: [] })
  }
  try {
    const news = await fetchNews(symbol, 5)
    return NextResponse.json({ news })
  } catch {
    return NextResponse.json({ news: [] })
  }
}
