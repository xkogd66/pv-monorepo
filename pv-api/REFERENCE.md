# pv-api — Code Reference

Node.js / Express 5, **CommonJS**. The only entry point for clients. ~3,700 lines in
`src/`. This file is the module-by-module reference; for *why* a feature works the way it
does (trade-offs, known gaps) see [`../IMPLEMENTATION_DETAILS.md`](../IMPLEMENTATION_DETAILS.md).

Read this instead of the source. Only open a file if something here is wrong or missing.

---

## 1. Boot sequence — `src/server.js` (202 lines)

Order matters; several comments in the file guard against reordering.

1. `dotenv.config()`, then `require("./config")` — config is read at import time, so
   `process.env` must be populated before anything else is required.
2. `cors(config.cors)` — **first**, before `express.json`.
3. `express.json({ limit: "10mb" })` + `urlencoded({ limit: "10mb" })`. The limit is
   small on purpose: file uploads use multer, not JSON.
4. `initTemporal()` — `Connection.connect` + `new TemporalClient`. **Never throws**: on
   failure `temporalClient = null` and `startTemporalReconnectLoop()` retries every 30 s.
   Routes receive `getTemporalClient` (a getter) rather than the client, so they see
   reconnects.
5. Two MinIO clients:
   - `minioClient` — internal address (`mjolnir:9000`), used for all object I/O.
   - `publicMinioClient` — built from `MINIO_PUBLIC_URL`, used **only** for presigning
     (SigV4 signs the Host header, so the internal name would produce unusable URLs).
     `null` if `MINIO_PUBLIC_URL` is unset.
6. `database.initialize()` — failures are logged, **not fatal** (`initializeDatabase()`
   swallows). The server starts and serves 500s rather than crash-looping; DB tables are
   ensured by the individual `ensure*` helpers on first use.
7. Route registration (all under `/` unless noted):

   | Mount | Factory signature |
   |---|---|
   | `/auth` | `require("./routes/auth")` — plain router |
   | `/user` | `require("./routes/user")` — plain router |
   | `/` | `albumRoutes(minioClient, { publicMinioClient })` |
   | `/` | `statRoutes(minioClient)` |
   | `/bulk` | `temporalRoutes(getTemporalClient, config, { persistProgress, getProgress })` |
   | `/video` | `videoUploadRoutes(minioClient, { getTemporalClient })` |
   | `/onedrive` | `oneDriveRoutes(getTemporalClient, config, minioClient)` |
   | `/` | `healthRoutes(minioClient, getTemporalClient)` |

   Everything except `/auth`, `/user`, `/bulk`, `/video`, `/onedrive` is mounted at the
   root, so its own paths carry the prefix (`/albums`, `/album/:name`, `/stats`, …).

8. `app.listen` **before** probing dependencies. `checkAllDependencies` is
   informational only (it feeds `startupDependencies` in `/health`), and the converter
   probe alone can take 30 s. Awaiting it would push the open port past
   `readinessProbe.initialDelaySeconds` (30 s) with `periodSeconds: 7200` — one missed
   probe parks the pod outside the Service for two hours.

---

## 2. Configuration — `src/config/index.js` (105 lines)

One exported object, no schema validation. Every key falls back to a hardcoded default.

| Key | Env var | Default |
|---|---|---|
| `server.port` | `PORT` | `3000` |
| `server.environment` | `NODE_ENV` | `development` |
| `cors.origin[]` | — | `photos.ekskog.me`, `localhost:5173`, `localhost:3000`, `capacitor://localhost`, `ionic://localhost`, `"null"` |
| `temporal.address` | `TEMPORAL_ADDRESS` | `localhost:7233` |
| `temporal.namespace` | `TEMPORAL_NAMESPACE` | `photovault` |
| `temporal.taskQueue` | `TASK_QUEUE` / `TEMPORAL_TASK_QUEUE` | *(none — required)* |
| `temporal.nfsPath` | `NFS_PATH` | `/nfs-storage` |
| `minio.endpoint` | `MINIO_ENDPOINT` | `mjolnir` |
| `minio.port` | `MINIO_PORT` | `9000` |
| `minio.useSSL` | `MINIO_USE_SSL === "true"` | `false` |
| `minio.accessKey` / `secretKey` | `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` | *(none)* |
| `minio.bucketName` | `MINIO_BUCKET_NAME` | `pv` |
| `minio.publicUrl` | `MINIO_PUBLIC_URL` | `null` |
| `converter.url` | `AVIF_CONVERTER_URL` | *(none — pv-api never calls it)* |
| `metadata.url` | `METADATA_SERVICE_URL` | `http://pv-metadata-service` |
| `auth.jwtSecret` | `JWT_SECRET` | *(none)* |
| `auth.jwtExpiresIn` | `JWT_EXPIRES_IN` | `24h` |
| `database.host` | `DB_HOST` | `mariadb-service.data.svc.cluster.local` |
| `database.port` | `DB_PORT` | `3306` |
| `database.user` | `DB_USER` | `root` |
| `database.password` | `DB_PASSWORD` | *(none)* |
| `database.database` | `DB_NAME` | `pv` |
| `mapbox_token` | `MAPBOX_TOKEN` | *(none)* |
| `kubernetes.publicUrl` | `PUBLIC_API_URL` | `https://vault-api.ekskog.net` |

Pool settings are hardcoded: `connectionLimit: 10`, `queueLimit: 0`,
`connectTimeout: 60000`.

**Trap:** `minio.bucketName` defaults to `pv`, but the deployed ConfigMap
(`k8s/base/pv-api/configmap.yaml`) sets `photovault`. Code that omits the bucket argument
silently targets `pv` locally and `photovault` in the cluster. Always read it from config.

**Trap:** the CORS list contains the literal string `"null"` for macOS Shortcuts
(`file://` origin → `Origin: null`). Only the upload route accepts device tokens, so this
adds no browsing capability.

---

## 3. Middleware — `src/middleware/authMW.js` (290 lines)

Exports: `AuthService`, `authenticateToken`, `authenticateOptional`,
`authenticateUpload`, `requireRole`, `UPLOAD_TOKEN_AUDIENCE`, `UploadTokenError`,
`verifyUploadToken`.

### `AuthService` (static class)

| Method | Behaviour |
|---|---|
| `generateToken(user)` | Signs `{ id, username, email, role }` with `expiresIn: JWT_EXPIRES_IN` (24h). No `aud`, no `jti`. |
| `generateUploadToken(user, { jti, expiresIn = null })` | Same payload **plus** `aud: 'pv-upload'` and `jti`. No `exp` unless `expiresIn` is given. |
| `verifyToken(token)` | `jwt.verify` → decoded payload, or `null` on any failure (never throws). |
| `authenticateUser(username, password)` | `database.authenticateUser`; returns the user or `null`. |
| `getUserById(id)` | `database.getUserById`. |

`POST /auth/device-token` refuses to issue a device token when `config.auth.jwtSecret`
is unset, because a permanent token signed with the repo's fallback development secret
would be forgeable.

### `authenticateToken` — strict session auth

1. No `Authorization: Bearer <t>` → **401** `Access token required`.
2. `verifyToken` returns `null` → **403** `Invalid or expired token`.
3. `decoded.aud === 'pv-upload'` → **403** `This token can only be used to upload`.
   This is what stops a token pasted into a Shortcut from reading albums or minting
   more tokens.
4. User not found → **403** `User not found`.
5. Else `req.user = user` (the **full DB row**), `next()`.

### `authenticateOptional` — never rejects

No token → `next()` with `req.user` unset. Invalid token → logged and ignored. Device
tokens (`aud === 'pv-upload'`) are **skipped**, so they cannot see private albums through
the anonymous-tolerant album routes. Used by `GET /albums`, `/album/:name`,
`/objects/:name`, `/albums/:name/object/:object`.

### `authenticateUpload` — device token OR session

Used only by `POST /bulk/upload/:folder`.

1. No header → `next()` (the route's `requireUploadCapability` then 401s — identical to
   pre-device-token behaviour).
2. `jwt.verify` succeeds and `aud === 'pv-upload'` → `verifyUploadToken`, then
   `req.user` and `req.deviceTokenId = jti`.
3. Any other valid JWT → delegated to `authenticateToken` unchanged.
4. `JsonWebTokenError` / `TokenExpiredError` → delegated to `authenticateToken`
   (same 403s as before).
5. `ER_NO_SUCH_TABLE` → **403** `Upload token revoked`.

### `verifyUploadToken(token)` → `{ user, jti }`

Throws `UploadTokenError(status, message)` — the calls carry an HTTP status:

| Check | Status | Message |
|---|---|---|
| `aud !== 'pv-upload'` | 403 | `Not an upload token` |
| missing `jti` or `id` | 403 | `Malformed upload token` |
| no `device_tokens` row | 403 | `Upload token revoked` |
| `record.user_id !== decoded.id` | 403 | `Upload token does not match its user` |
| user gone | 403 | `User not found` |

Returns the **live DB user**, so demoting an admin takes effect on the next request.

### `requireRole(...roles)`

Factory. `req.user` missing → 401; `req.user.role` not in `roles` → 403
`Insufficient permissions`; else `next()`. `requireRole("admin")` is the common case.
Note `routes/temporalUploads.js` defines its own local `requireUploadCapability` (same
logic, different name) rather than importing this.

---

## 4. Data layer — `src/services/database-service.js` (566 lines)

`mysql2/promise` pool. Exports a **singleton instance** (`module.exports = database`), not
the class. Two private helpers: `slugify(input)` and `makeSlugWithId(name, id)`.

### Connection & seeding

| Method | Notes |
|---|---|
| `initialize()` | Creates the pool, connects, creates the DB if missing, ensures `users`, `albums`, `device_tokens`, then calls `initializeDefaultUsers()`. |
| `isHealthy()` | `SELECT 1` → boolean. Used by `/health`. |
| `initializeDefaultUsers()` | Seeds one account per entry in the hardcoded default list if absent. |
| `createUserIfNotExists({ username, email, password, role })` | Idempotent seed helper. |
| `close()` | `pool.end()`. Called on `SIGINT`. |

### Users

| Method | Returns |
|---|---|
| `authenticateUser(username, password)` | User row (sans `password_hash`) or `null`. `bcryptjs.compare` against `password_hash`. |
| `getUserById(userId)` | Row or `null`. Called on **every** authenticated request. |
| `getAllUsers()` | All rows, no hashes. |
| `createUser({ username, email, password, role = "user" })` | New row. Hashes with bcrypt. |

### Device tokens — `device_tokens`

Schema: `jti` (PK, UUID), `user_id` (FK → users, `ON DELETE CASCADE`), `label`,
`token_hash` (CHAR(64), **SHA-256 — the JWT itself is never stored**), `created_at`,
`last_used_at` (nullable).

| Method | Notes |
|---|---|
| `ensureDeviceTokensTable()` | `CREATE TABLE IF NOT EXISTS`. Called lazily on mint and on every verify (hence the `ER_NO_SUCH_TABLE` guard in `authenticateUpload`). |
| `createDeviceToken({ jti, userId, label, tokenHash })` | Inserts. |
| `getDeviceToken(jti)` | Row or `null` — `null` means revoked. |
| `touchDeviceToken(jti)` | `UPDATE ... SET last_used_at = NOW()`. Fire-and-forget from the upload route; failures are logged only. |
| `listDeviceTokens(userId = null)` | `null` → all tokens (admin list); an id → that user's tokens only. |
| `revokeDeviceToken(jti)` | `DELETE` by `jti`; returns affected rows. |

`token_hash` is stored but **not compared on the hot path** — the signature check in
`verifyUploadToken` already proves authenticity, and the row is keyed by `jti`. The hash
exists so a leaked DB dump cannot be replayed as bearer tokens, and revoking stays a
one-row delete.

### Albums — `albums`

Columns: `id`, `name`, `path`, `description`, `month`, `year`, `cover`, `is_private`,
`counter`, `slug`, timestamps. `slug` is `slugify(name)` plus `-<id>` via
`makeSlugWithId`.

| Method | Notes |
|---|---|
| `createAlbum({ name, path, description = null, month = null, year = null, isPrivate = true })` | `isPrivate` defaults **true** — albums are private unless explicitly shared. |
| `getAlbumByName(name)` / `getAlbumById(id)` / `getAlbumByPath(path)` | Single-row lookups. |
| `getAllAlbums()` | Every row. |
| `updateAlbumDescription(albumId, { name, path, description, month, year, cover, isPrivate })` | Despite the name, updates every mutable field. Recomputes the slug on rename. |
| `setAlbumCoverIfEmpty(coverFilename, albumName)` | `UPDATE ... WHERE cover IS NULL` — first upload wins, later ones never overwrite the cover. |
| `setFileCounter(count, albumName)` | Absolute write (not `+=`), so it is idempotent. Called by `recountAlbum`. |
| `deleteAlbum(albumId)` | Row delete; MinIO cleanup is the route's job. |

---

## 5. Routes

Modules export either a plain `router` (`auth`, `user`) or a **factory** returning a
router, because they need the MinIO/Temporal clients injected.

### 5.1 `src/routes/auth.js` (229 lines) — mounted at `/auth`

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /auth/login` | none | `{ username, password, turnstileToken? }` → `{ token, user }`. 401 on bad credentials. Turnstile is verified when a token is supplied. |
| `GET /auth/me` | `authenticateToken` | Current user from the token. |
| `POST /auth/device-token` | `authenticateToken` | Body `{ label, password }`. **Re-checks the password** — a stolen session JWT must not be able to mint a permanent credential. Refuses when `JWT_SECRET` is unset. Returns the raw JWT **once** and inserts only its hash. `label` required; a device token cannot mint another. |
| `GET /auth/device-tokens` | `authenticateToken` | Own tokens; admins get all, with `username` joined. Never returns `token_hash`. |
| `DELETE /auth/device-token/:jti` | `authenticateToken` | Own token only (admins: any). 404 if not found or not yours. |

### 5.2 `src/routes/user.js` (66 lines) — mounted at `/user`

| Endpoint | Auth | Purpose |
|---|---|---|
| `GET /user/` | none | Self-described probe; returns a placeholder payload. |
| `POST /user/register` | none | Public signup; creates a `user`-role account. |

Admin-facing user CRUD is driven from `GET`/`POST`/`PUT`/`DELETE` handlers in `auth.js`
via the SPA's `authService` (`getUsers`, `createUser`, `updateUser`, `deleteUser`,
`changePassword`), not from this router.

### 5.3 `src/routes/albums.js` (902 lines) — mounted at `/`

The largest module. Every handler is a `(minioClient) => async (req, res)` closure built by
`module.exports = (minioClient, { publicMinioClient = null } = {})`.

| Method & path | Middleware | Handler / behaviour |
|---|---|---|
| `GET /albums` | `authenticateOptional` | `getAlbums` — DB list + cover. **Lazy one-time backfill**: `backfillCover(album)` does one MinIO list per album that predates the `cover` column (comment says to delete it once every album has a cover). |
| `GET /album/:name` | `authenticateOptional` | `getPhotos` — photo objects in the album, presigned via `publicMinioClient`. |
| `GET /objects/:name` | `authenticateOptional` | Alias of `getPhotos`, kept for older clients. |
| `GET /albums/:name/object/:object` | `authenticateOptional` | `getObject` — single object stream. |
| `POST /album/:folderPath` | `authenticateToken`, `requireRole("admin")` | `createAlbum` — creates the MinIO "folder" + DB row. `normalizeFolderPath` strips leading/trailing slashes. |
| `PUT /album/:currentName` | `authenticateToken`, `requireRole("admin")` | `renameAlbum` — rename and/or edit description/month/year/`isPrivate`. Must also move MinIO objects, hence the size. |
| `DELETE /buckets/:bucketName/folders` | `authenticateToken`, `requireRole("admin")` | `deleteAlbumFolder` — recursive delete of the folder and all contents. |
| `DELETE /objects/:folderPath/:objectName` | `authenticateToken`, `requireRole("admin")` | `deleteObjects` — delete one or more objects. |
| `PUT /objects/:folderPath/:objectName` | `authenticateToken`, `requireRole("admin")` | `updatePhotoMetadata` — rewrites the album's `<album>/<album>.json` metadata document. |

Helpers: `normalizeFolderPath(input)`, `backfillCover(album)`,
`countObjectsInPath(minioClient, bucket, prefix)` (promise-wrapped `listObjectsV2`
stream counter).

**Asymmetric naming, matched exactly by `pv-spa/src/services/api.js`:** reads are
`/albums` and `/album/:name`; writes are `POST`/`PUT /album/:x` (singular) but
`DELETE /buckets/...` and `/objects/...`.

### 5.4 `src/routes/temporalUploads.js` (553 lines) — mounted at `/bulk`

Factory signature: `(getTemporalClient, config, { persistProgress, getProgress } = {})`.

Multer: `multer.memoryStorage()` with `limits: { fileSize: 50 * 1024 * 1024, files: 50 }`.
The limits are load-bearing — `memoryStorage` buffers every file before it is written to
NFS, so an unbounded request could OOM the 512Mi pod.

| Endpoint | Auth | Behaviour |
|---|---|---|
| `POST /bulk/upload/:folder` | `authenticateUpload` → `requireUploadCapability` → `upload.array("images")` | Returns **202** immediately with `{ batchId, workflowId }`. Writes files to `<NFS_PATH>/tmp/<batchId>/`, then starts `processBatchImages`. If Temporal is unavailable the batch stays staged on disk; failures are logged as `[CRITICAL BACKGROUND FAILURE]`. Calls `touchDeviceToken(req.deviceTokenId)` when the caller used a device token. |
| `POST /bulk/progress` | **none** (cluster-internal) | Worker → API progress sink. `jobId = workflowId \|\| batchId`. Calls `persistProgress`. On `state === 'complete' && successful > 0`: `recountAlbum(albumName)` (recount, never `+=`, because the activity may retry) and `setAlbumCoverIfEmpty(<base>.webp, albumName)` using `lastFile`. |
| `POST /bulk/cancel/:workflowId` | `authenticateToken`, `requireRole('admin')` | Temporal `cancel`. |
| `GET /bulk/status/:workflowId` | none | `describe()` mapped through `toIsoStringOrNull` to keep JSON date-safe. |
| `GET /bulk/jobs` | none | Recent workflows, newest first. Drives the Monitor view. |
| `GET /bulk/progress/:workflowId` | none | Reads the progress store first, then falls back to a Temporal query. |
| `GET /bulk/test` | none | Connectivity probe. |

`requireUploadCapability` is defined locally in this file: `!req.user` → 401
`Access token required`; `req.user.role !== 'admin'` → 403 `Insufficient permissions`.

### 5.5 `src/routes/videoUpload.js` (80 lines) — mounted at `/video`

`(minioClient, { getTemporalClient } = {})`. Single endpoint:
`POST /video/upload/:folder` (`authenticateToken`, `requireRole('admin')`) — presigns
direct-to-MinIO PUT URLs via `publicMinioClient`, so the browser bypasses pv-api and any
proxy body-size limit.

### 5.6 `src/routes/onedrive.js` (113 lines) — mounted at `/onedrive`

`(getTemporalClient, config, minioClient)`. Both admin-only.

| Endpoint | Behaviour |
|---|---|
| `GET /onedrive/folders?path=` | Lists the year/album tree via the `rclone` remote named in `RCLONE_CONFIG`. Listings are **cached per path for 24 h** (module-scope Map) — a new OneDrive album appears only after the TTL or a pod restart. |
| `POST /onedrive/import` | Body `{ path, albumName, resume }`. Starts `processBatchImages` with `images[].remote` set; the workflow downloads each file with `downloadFromOneDrive` first. `resume: true` skips files already present in MinIO (computed by listing `<album>/`). |

Extension lists: video = the same set `AlbumViewer.vue`/`stats.js` use; convertible
images are limited to what pv-converter accepts (JPEG/HEIC) — anything else is left on
OneDrive.

### 5.7 `src/routes/stats.js` (126 lines) — mounted at `/`

`GET /stats` — gallery-wide totals for the Statistics popover: album count, photo/video
counts, total thumbnails, per-country counts computed from album metadata JSON.

Two details worth knowing before editing:
- Country extraction takes the **last** comma-separated segment of the Mapbox
  `place_name` (most-specific-first order), and skips sentinel strings meaning "no
  resolvable address": `not found`, `API key not configured`, `Address not found`,
  `Address lookup failed`, plus two legacy values from an older pipeline that are still
  baked into old albums' JSON.
- Results are cached in a **module-scope variable**, which is only correct because pv-api
  runs a single replica. A second pod would compute its own copy (wasteful, not wrong).

### 5.8 `src/routes/health.js` (177 lines) — mounted at `/`

| Export | Purpose |
|---|---|
| default factory `(minioClient, getTemporalClient)` | Registers `GET /health`. |
| `.warmTemporalChannel(temporalClient)` | Called once at boot from `server.js` to avoid a cold-start timeout on the first probe. |
| `.checkAllDependencies(minioClient, temporalClient)` | Probes DB, MinIO, Temporal, converter, metadata. Feeds `startupDependencies`. |

`getTemporalClient` is deliberately a **getter**, because the client can be recreated by
the reconnect loop after this route is registered. Individual service checks are exported
alongside and reused by the startup dependency check.

---

## 6. Services — `src/services/`

### `album-counter.js` (55 lines) — exports `{ recountAlbum, isPhotoKey }`

`albums.counter` is a **cache**, maintained by *recounting* rather than by adding and
subtracting deltas. Deltas drift: a re-upload overwrites the same MinIO objects but still
credits its `successful` count, and a retried progress report credits it twice. Recounting
makes the write idempotent, so any write path can call it as often as it likes.

- `isPhotoKey(key, albumName)` — counts exactly what `AlbumViewer.vue`'s Images tab shows:
  objects directly under `<album>/` with an image extension (`avif|jpg|jpeg|png|gif|heic`),
  excluding nested paths (so `thumbs/`) and `_thumb.` files. The regex is deliberately
  wider than the AVIF-only upload path so legacy `.jpg` objects stay counted. **Videos are
  not counted** — the card says "photos".
- `countPhotos(albumName)` — internal; iterates `listAllObjects`.
- `recountAlbum(albumName)` — count, then `database.setFileCounter(count, albumName)`.

Cost: one MinIO listing per upload batch or delete — a write-path cost, so `GET /albums`
still answers from the cached column with zero list calls.

### `metadata-service.js` (32 lines) — `{ getAddressFromCoordinates(coordinates) }`

Reverse-geocodes `"lat,lng"` through Mapbox (`types=address,poi,place`, 5 s timeout).
Returns a **human-readable sentinel string** rather than throwing: `"not found"` (no
coords), `"API key not configured"`, `"Address not found"`, `"Address lookup failed"`,
`"API error: <status>"`. `stats.js` knows this sentinel set and skips them.

EXIF extraction is **not** here — it lives in pv-metadata (Python), called by the worker.

### `sse-service.js` (82 lines) — `{ persistProgress, getProgress }`

Write-behind progress store for `/bulk/progress`, in two layers: a module-scope `Map`
(hot path, `/bulk/progress/:id` reads) and best-effort JSON files under
`src/data/bulk_progress/` (survives an API restart). `persistProgress(jobId, data)` writes
both; the file write is fire-and-forget so a slow disk never delays a 202. `getProgress`
reads the Map first, then falls back to disk.

### `minio-list-service.js` (112 lines) — `{ listAllObjects }`

A hand-rolled, dependency-light S3 `ListObjectsV2` client used by `album-counter.js` and
`onedrive.js`.
- `sha256hex`, `hmacSha256`, `getSigningKey`, `awsEncode` — SigV4 primitives.
- `fetchPage(...)` — one signed, paginated request.
- `parseXml(xml)` — regex-based extraction of `<Key>`/`<Size>` (no XML parser dependency).
- `listAllObjects(endpoint, port, useSSL, accessKey, secretKey, bucket, prefix, maxKeys = 200)`
  — **async generator**, yields objects page by page; used as `for await`.

Why not the MinIO SDK: it is an ESM/CJS awkward dependency here, and the generator lets
callers stop early without buffering the full listing.

### `dependency-status.js` (15 lines) — `{ set, get }`

Module-scope holder for the last startup dependency snapshot
(`{ timestamp, status }`). `server.js` calls `set()` once the async probe resolves;
`/health` includes it as `startupDependencies`. No staleness handling — it is a
startup-time record only.

---

## 7. `tools/`

- `audit-album-counters.js` — one-off script: lists every album, recounts from MinIO and
  reports/reconciles drift in `albums.counter`. Run manually; not wired into the server.
- Monorepo-level `tools/temporal-diagnostics.sh` — see the Temporal worker reference.

---

## 8. Tests

**There is no committed test suite.** `package.json` has no `test` script and no test
directory. Verification has been done with throwaway Node scripts (middleware assertions
against `authMW.js`, route-level assertions with a stubbed DB). If you add a suite, put it
under `pv-api/test/` and wire `npm test` — nothing else needs to change.

## 9. Local development

```bash
cd pv-api
npm install
npm run dev      # nodemon; DEBUG=pv:*,-express:*,-nodemon:*,-express-router:*
```

Debug namespaces in use: `pv:server`, `pv:server:database`, `pv:server:temporal`,
`pv:server:bulk`, `pv:server:sse`, `pv:config`, `pv:album`, `pv:upload`,
`pv:database-service`. The deployed ConfigMap sets
`DEBUG="pv:*,-pv:sse*,-pv:server:sse,-express:*,-nodemon:*,-express-router:*"`.

`nginx-api.conf` is the in-cluster reverse-proxy fragment for this service;
`docs/AUTHENTICATION.md`, `docs/AVIF_UPLOAD_STRATEGY.md`, `docs/PRODUCTION_LOGGING.md`,
`docs/PROGRESS_MONITORING.md`, `docs/DEVELOPMENT.md` cover those topics in depth.
