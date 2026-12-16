# PISCONAUTA on Coolify

One Dockerfile app, one Postgres and one volume, all on the same Coolify server.

## Resources

| What | Settings |
|---|---|
| Postgres | PostgreSQL 17, database `pisconauta`, not publicly exposed |
| App | this repo, branch `main`, build pack **Dockerfile**, port `3000`, health check `/api/health` |
| Volume | mounted on `/app/storage`. Holds the uploaded photos; without it every deploy wipes them |
| Domains | `https://pisconauta.com` and `https://www.pisconauta.com` (redirect www → apex) |

The container runs migrations and the base seed at start, then the server. Both are idempotent.

## Environment

| Key | Value |
|---|---|
| `DATABASE_URL`, `DIRECT_DATABASE_URL` | the internal Postgres URL, both the same (no PgBouncer here) |
| `ALLOW_LOCAL_STORAGE` | `true`: confirms the volume is mounted |
| `APP_URL` | `https://pisconauta.com`. Google sign-in builds its redirect URI from it |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | only used when that admin does not exist yet |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google sign-in |
| `VISION_API_KEY` | optional, OCR for label scans |

Leave `S3_*` unset. Setting `S3_BUCKET` switches storage from the volume to a bucket.

## Moving the live data in

`scripts/import-live.ts` copies all tables and images from another deployment. It only reads the source,
keeps ids and sessions (people stay signed in), and checks row counts and referenced images afterwards.

1. Allow the Coolify server's IP on the source database (DigitalOcean: cluster → Trusted sources).
2. Add to the app's environment, temporarily: `SOURCE_DATABASE_URL` (the direct URL, not the pool),
   `SOURCE_S3_ENDPOINT`, `SOURCE_S3_BUCKET`, `SOURCE_S3_ACCESS_KEY_ID`, `SOURCE_S3_SECRET_ACCESS_KEY`. Redeploy.
3. In the app's terminal:

   ```bash
   npx tsx scripts/import-live.ts            # compare only
   npx tsx scripts/import-live.ts --replace  # overwrite everything here, then verify
   ```

4. Check the site on its temporary Coolify hostname.

`--replace` empties the target first. **Never run it once the new site is live**: it would discard new data.
Restart the app after an import, so its in-memory catalogue cache is fresh.

## Cutover

1. Lower the DNS TTL a few hours ahead.
2. Run the import with `--replace` one last time, right before the switch.
3. TransIP: replace the `@` ALIAS with an `A` record to the Coolify server, and `www` likewise. Leave MX and TXT alone.
4. Once DNS resolves, Coolify requests the certificates (HTTP-01, so not before).
5. Check `/api/health` → `{"ok":true,"storage":"local"}`, sign in by e-mail and Google, upload a photo, open the app.
6. Run the import script **without** `--replace`: a higher count at the source means someone wrote to the old site
   during the switch.
7. Remove the `SOURCE_*` variables and the trusted source.

Rollback: point DNS back. The old deployment stays untouched until it is deleted.

## Backups

- Database: Coolify → the database → Backups, daily, to storage outside this server.
- Photos: the volume is **not** part of that. Copy `/app/storage` off the server too; `.derived/` can be skipped.
