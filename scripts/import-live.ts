/**
 * Copies the live database and images from another PISCONAUTA deployment into this one.
 * Written for the move from DigitalOcean to Coolify; run it inside the new container.
 *
 *   npx tsx scripts/import-live.ts             compare row counts, change nothing
 *   npx tsx scripts/import-live.ts --replace   REPLACE every row here with the source's, then copy images
 *
 * Env: SOURCE_DATABASE_URL (direct, not pooled) and, for images, SOURCE_S3_ENDPOINT, SOURCE_S3_BUCKET,
 * SOURCE_S3_ACCESS_KEY_ID, SOURCE_S3_SECRET_ACCESS_KEY. Target: DATABASE_URL and STORAGE_DIR.
 * The source is only read. Both sides must be on the same migrations.
 */
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { Prisma, PrismaClient } from "@prisma/client";

/** Parents before children, so foreign keys hold while inserting. */
const ORDER = [
  "User", "Session", "Region", "Variety", "TastingNoteTerm", "Retailer", "ExchangeRate", "AuthCode", "AuditLog",
  "ContactMessage", "BottleSuggestion", "Producer", "ProducerMember", "Pisco", "PiscoVariety", "PiscoPhoto",
  "PiscoTastingNote", "FlavourProfile", "Award", "PriceListing", "Review", "CellarEntry", "List", "ListItem", "LabelScan",
] as const;

const env = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is not set`); return v; };
const identity = (url: string) => { const u = new URL(url); return `${u.hostname}:${u.port || 5432}${u.pathname}`; };

type Row = Record<string, unknown>;
type Table = { findMany(): Promise<Row[]>; count(): Promise<number>; createMany(a: { data: Row[] }): Promise<{ count: number }> };
const table = (c: unknown, model: string) => (c as Record<string, Table>)[model[0].toLowerCase() + model.slice(1)];

async function main() {
  const replace = process.argv.includes("--replace");
  const models = Prisma.dmmf.datamodel.models;
  const missing = models.map((m) => m.name).filter((n) => !(ORDER as readonly string[]).includes(n));
  if (missing.length) throw new Error(`Models missing from ORDER: ${missing.join(", ")}`);
  if (identity(env("SOURCE_DATABASE_URL")) === identity(env("DATABASE_URL"))) throw new Error("Source and target are the same database.");

  const source = new PrismaClient({ datasourceUrl: env("SOURCE_DATABASE_URL") });
  const target = new PrismaClient();

  const migrations = (c: PrismaClient) => c.$queryRaw<{ m: string }[]>`SELECT migration_name AS m FROM _prisma_migrations WHERE finished_at IS NOT NULL ORDER BY 1`.then((r) => r.map((x) => x.m).join());
  if ((await migrations(source)) !== (await migrations(target))) throw new Error("Source and target are on different migrations.");

  if (replace) {
    // One snapshot of the source, so rows written meanwhile can't leave dangling references.
    const rows = await source.$transaction(async (tx) => {
      const all = new Map<string, Row[]>();
      for (const m of ORDER) all.set(m, await table(tx, m).findMany());
      return all;
    }, { isolationLevel: "RepeatableRead", timeout: 300_000, maxWait: 20_000 });
    if (!rows.get("User")!.length) throw new Error("The source has no users; refusing to replace anything.");

    await target.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`TRUNCATE ${ORDER.map((m) => `"${m}"`).join(", ")}`);
      for (const m of ORDER) {
        const json = models.find((x) => x.name === m)!.fields.filter((f) => f.type === "Json").map((f) => f.name);
        const data = rows.get(m)!.map((r) => { const o = { ...r }; for (const f of json) if (o[f] === null) o[f] = Prisma.DbNull; return o; });
        for (let i = 0; i < data.length; i += 500) await table(tx, m).createMany({ data: data.slice(i, i + 500) });
      }
    }, { timeout: 300_000, maxWait: 20_000 });
  }

  let differs = 0;
  for (const m of ORDER) {
    const [a, b] = [await table(source, m).count(), await table(target, m).count()];
    if (a !== b) differs++;
    console.log(`${a === b ? "=" : "≠"} ${m.padEnd(18)} source ${String(a).padStart(6)}   here ${String(b).padStart(6)}`);
  }

  if (process.env.SOURCE_S3_BUCKET) differs += await images(replace);

  // Every image the database points at must exist here.
  const root = path.resolve(process.env.STORAGE_DIR || "./storage");
  const keys = new Set<string | null>([
    ...(await target.piscoPhoto.findMany()).map((p) => p.storageKey),
    ...(await target.producer.findMany()).flatMap((p) => [p.coverPhotoKey, p.logoPhotoKey]),
    ...(await target.review.findMany()).map((r) => r.photoKey),
  ]);
  keys.delete(null); keys.delete("");
  let lost = 0;
  for (const k of keys) if (!(await size(path.join(root, k!)))) { lost++; console.log(`✗ referenced image not on disk: ${k}`); }
  console.log(`${keys.size} referenced images, ${lost} missing on disk`);
  console.log(differs || lost ? "NOT in sync" : "In sync");
  await Promise.all([source.$disconnect(), target.$disconnect()]);
  if (replace && (differs || lost)) process.exit(1);
}

const size = (file: string) => stat(file).then((s) => s.size, () => 0);

/** Copies objects that are absent or differ in size; returns how many are (still) out of sync. */
async function images(copy: boolean) {
  const root = path.resolve(process.env.STORAGE_DIR || "./storage");
  const Bucket = env("SOURCE_S3_BUCKET");
  const s3 = new S3Client({
    region: "us-east-1", endpoint: env("SOURCE_S3_ENDPOINT"),
    credentials: { accessKeyId: env("SOURCE_S3_ACCESS_KEY_ID"), secretAccessKey: env("SOURCE_S3_SECRET_ACCESS_KEY") },
  });
  let total = 0, copied = 0, behind = 0, ContinuationToken: string | undefined;
  do {
    const page = await s3.send(new ListObjectsV2Command({ Bucket, ContinuationToken }));
    for (const o of page.Contents ?? []) {
      if (!o.Key || o.Key.endsWith("/")) continue;
      total++;
      const file = path.resolve(root, o.Key);
      if (!file.startsWith(root + path.sep)) throw new Error(`Bad key ${o.Key}`);
      if ((await size(file)) === o.Size) continue;
      if (!copy) { behind++; continue; }
      const body = await s3.send(new GetObjectCommand({ Bucket, Key: o.Key }));
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, Buffer.from(await body.Body!.transformToByteArray()));
      if ((await size(file)) === o.Size) copied++; else behind++;
    }
    ContinuationToken = page.NextContinuationToken;
  } while (ContinuationToken);
  console.log(`${total} images at the source, ${copied} copied now, ${behind} not in sync`);
  return behind;
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
