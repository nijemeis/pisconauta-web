import { getDerivative, getObject } from "@/lib/storage";

const WIDTHS = [200, 400, 600, 800, 1200, 1600];

/** Serves stored images; `?w=` snaps to a fixed ladder so derivatives stay cacheable. */
export async function GET(req: Request, ctx: { params: Promise<{ key: string[] }> }) {
  const { key } = await ctx.params;
  const w = Number(new URL(req.url).searchParams.get("w"));
  const name = key.join("/");
  let data: Buffer;
  try {
    data = w ? await getDerivative(name, WIDTHS.find((x) => x >= w) ?? 1200) : await getObject(name);
  } catch { return new Response("Not found", { status: 404 }); }
  const type = w ? "image/webp" : "image/jpeg";
  return new Response(new Uint8Array(data), {
    headers: {
      "content-type": type,
      "cache-control": "public, max-age=31536000, immutable",
    },
  });
}
