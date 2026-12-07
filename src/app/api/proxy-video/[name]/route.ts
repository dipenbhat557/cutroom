import { NextResponse } from "next/server";

export const runtime = "nodejs";
export const maxDuration = 60;

/* FilmCraft's importUrl() fetches from the page's origin. A generated clip
   lives on the provider's CDN, and a cross-origin fetch is refused (verified:
   HTTP 403). Streaming it through here makes it same-origin. */

const ALLOWED_HOSTS = [
  "api.higgsfield.ai",
  "higgsfield.ai",
  "storage.googleapis.com",
  "fal.media",
  "v3.fal.media",
  "replicate.delivery",
  "openrouter.ai",
];

function hostAllowed(url: URL) {
  return ALLOWED_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith("." + h));
}

export async function GET(request: Request) {
  const src = new URL(request.url).searchParams.get("src");
  if (!src) return NextResponse.json({ error: "src is required" }, { status: 400 });

  let target: URL;
  try {
    target = new URL(src);
  } catch {
    return NextResponse.json({ error: "src must be an absolute URL" }, { status: 400 });
  }
  if (target.protocol !== "https:") {
    return NextResponse.json({ error: "src must be https" }, { status: 400 });
  }
  if (!hostAllowed(target)) {
    // An open proxy would let anyone fetch anything through this deployment.
    return NextResponse.json({ error: "host not allowed: " + target.hostname }, { status: 403 });
  }

  const upstream = await fetch(target, { headers: { accept: "video/*,*/*" } });
  if (!upstream.ok || !upstream.body) {
    return NextResponse.json({ error: "upstream returned " + upstream.status }, { status: 502 });
  }

  const type = upstream.headers.get("content-type") ?? "video/mp4";
  const length = upstream.headers.get("content-length");
  const headers = new Headers({
    "Content-Type": type,
    "Cache-Control": "public, max-age=3600",
  });
  if (length) headers.set("Content-Length", length);

  return new Response(upstream.body, { status: 200, headers });
}
