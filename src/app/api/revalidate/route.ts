import { revalidateTag } from "next/cache";
import { NextResponse, type NextRequest } from "next/server";
import { CALENDAR_TAG } from "@/lib/calendar";
import { STANDINGS_TAG } from "@/lib/championship";

// Allow-listed: forwarding any tag would let a caller with the secret drop anything in the cache.
const ALLOWED: readonly string[] = [CALENDAR_TAG, STANDINGS_TAG];

export async function POST(request: NextRequest) {
  const secret = process.env.REVALIDATE_SECRET;

  // Unconfigured: 404, indistinguishable from absent.
  if (!secret) {
    return NextResponse.json({ error: "not found" }, { status: 404 });
  }

  if (request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const body: unknown = await request.json().catch(() => null);
  const tag =
    typeof body === "object" && body !== null && "tag" in body
      ? (body as { tag: unknown }).tag
      : null;

  if (typeof tag !== "string" || !ALLOWED.includes(tag)) {
    return NextResponse.json(
      { error: "tag must be one of: " + ALLOWED.join(", ") },
      { status: 400 },
    );
  }

  revalidateTag(tag);

  return NextResponse.json({ revalidated: tag, now: Date.now() });
}
