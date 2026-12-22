# Solar Zine

People who filled in the Solar Zine scan its QR code, take a photo of the page and send it. The team sees every photo in a private gallery.

- `/` (and `/1`, `/2`… one per zine edition): take a photo, check it, send it.
- `/admin/`: the private gallery (shared team password): grid, full-screen viewer with arrows, download, delete, download all as ZIP.

Plain Node (≥ 22.9) with no dependencies and no build step.

## Run locally

```bash
cp .env.example .env.local   # then set ADMIN_PASSWORD
npm run dev                  # http://localhost:3000, restarts on changes; photos go to ./data
```

`npm run check` syntax-checks every script.

## Deploy (Railway)

Auto-deploys from `main` (`railway.json`: start `node server/server.mjs`, healthcheck `/healthz`).

- Variables: `ADMIN_PASSWORD` (required). Optional: `SESSION_DAYS` (default 180), `PHOTOS_QUOTA_MB`.
- A volume is required. Photos are stored at `$RAILWAY_VOLUME_MOUNT_PATH` (`photos/`, `thumbs/`, `deleted/`). Without a volume they are lost on every deploy.
- Region: EU.

## How photos are handled

- The phone's own camera takes the photo (`<input capture>`), so there is no camera permission prompt.
- The page redraws it at 2000 px at most, as WebP (JPEG on Safari), about 100–500 KB. This also removes its location data. A 480 px copy is made for the gallery.
- The server checks the contents, size and dimensions of both files, limits uploads per address and keeps free disk space. It ignores a repeated send of the same photo.
- File names hold the date (UTC) and edition: `20261222-153012-e1-a1b2c3d4.webp`.
- Deleting moves the files to `deleted/`; nothing is erased.
- Not indexable: robots meta tags, `robots.txt`, and an `X-Robots-Tag` header on every response.
