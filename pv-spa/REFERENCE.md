# pv-spa — Code Reference

Vue 3 (`<script setup>`), Vite, Tailwind, Font Awesome. ~9,500 lines in `src/`. **No Vue
Router and no Pinia** — navigation is a `currentView` string in `App.vue` plus
`history.pushState`, and shared state lives in module-scope singletons.

For *why* specific features work the way they do, see
[`../IMPLEMENTATION_DETAILS.md`](../IMPLEMENTATION_DETAILS.md). Read this file instead of
the source unless something here is wrong.

---

## 1. Entry & shell

### `src/main.js` (9 lines)

`createApp(App).mount('#app')`. Imports Font Awesome CSS then `assets/main.css`.
`assets/style.css` is **commented out** (superseded by the Tailwind stack) — do not
re-enable it.

### `src/App.vue` (284 lines) — the router

State: `currentView` (`"home" | "albums" | "album-detail" | "public-album" | "users" |
"settings" | "bulk-jobs" | "share"`), `selectedAlbumName`, `showLogin`, `showRegister`,
`showShareDialog`, `showSearchResults`, `currentSearchQuery`, `isAuthenticated`,
`currentUser`. Computed: `userRole`, `shareUrl` (from `urlService.generateShareableUrl`),
`isPublicView` (`currentView === 'public-album'`).

Render switch (`v-if` / `v-else-if` on `currentView`):

| View | Component | Notes |
|---|---|---|
| `share` | `ShareUpload` | Rendered **even when logged out**; `AppHeader` is hidden while `isPublicView`, but `/share` keeps the header. |
| `home` | `Home` | |
| `albums` | `Albums` | |
| `album-detail` \| `public-album` | `AlbumViewer` (`:albumName`, `:isPublic`) | |
| `users` | `UserManagement` | guarded by `v-if="isAuthenticated"` |
| `settings` | `Settings` | guarded |
| `bulk-jobs` | `BulkUploadJobs` | guarded |

Always mounted: `AppHeader` (`v-if="!isPublicView"`), `Login`, `Register`, `ShareDialog`,
`SearchResults`, and the global toast stack (bottom-right, `z-[60]`, `aria-live="polite"`).

Navigation contract:
- `handleNavigation(view)` — clears the album URL unless staying in an album view.
- `handleAlbumOpen(album)` / `handleBackToAlbums()` — set/clear `selectedAlbumName` **and**
  the URL slug.
- `handleShareUploaded()` — `history.pushState(null, "", "/")` then switch to
  `bulk-jobs`. Dropping `/share` means a refresh doesn't land back on the upload form.
- `handleLogout()` — `authService.logout()`, reset to `home`.
- `handleStorageChange` — cross-tab logout via the `hbvu_auth_token` storage event.

`onMounted` resolves the initial view from the URL: `/share` → `share`, a public album slug
→ `public-album`, a private album slug (when authenticated) → `album-detail`, else
`albums`/`home`.

---

## 2. Services — `src/services/`

All are **module-scope singletons exported as default**. `apiService` and `authService`
hold a mutual reference (`apiService.setAuthService(authService)` in
`authService.setupApiService()`) so `api.js` can pull a token without importing auth at
module load — that would be a cycle.

### `api.js` (345 lines) — every network call

`class ApiService`, exported as `new ApiService()`. Base URL comes from
`configService.getApiUrl()`.

| Method | HTTP |
|---|---|
| `createDeviceToken(label, password)` | `POST /auth/device-token` |
| `listDeviceTokens()` | `GET /auth/device-tokens` |
| `revokeDeviceToken(jti)` | `DELETE /auth/device-token/:jti` |
| `getHealth()` | `GET /health` |
| `getAlbumContents(name, options)` | `GET /album/:name` |
| `getAlbums(options)` | `GET /albums` |
| `createFolder(folderPath, description, month, year, isPrivate)` | `POST /album/:folderPath` |
| `renameFolder(currentName, newName)` | `PUT /album/:currentName` |
| `updateAlbum(currentName, changes)` | `PUT /album/:currentName` |
| `deleteFolder(bucketName, folderPath)` | `DELETE /buckets/:bucketName/folders` |
| `deleteObject(folderPath, objectName)` | `DELETE /objects/:folderPath/:objectName` |
| `updatePhotoMetadata(folderPath, objectName, metadata)` | `PUT /objects/:folderPath/:objectName` |
| `listOneDriveFolders(path)` | `GET /onedrive/folders` |
| `importFromOneDrive(path, albumName, resume)` | `POST /onedrive/import` |
| `uploadBulkToTemporal(folder, files)` | `POST /bulk/upload/:folder` (multipart, field `images`) |
| `getBulkWorkflowStatus(workflowId)` | `GET /bulk/status/:workflowId` |
| `listBulkJobs({ from, to, limit = 200 })` | `GET /bulk/jobs` |
| `cancelBulkJob(workflowId)` | `POST /bulk/cancel/:workflowId` |
| `getBulkJobProgress(batchId)` | `GET /bulk/progress/:batchId` |
| `getObject(albumName, objectName)` | builds a presigned URL (no `fetch`) |
| `registerUser(userData)` | `POST /user/register` |

Helpers: `getApiBaseUrl()`, `setAuthService(s)`, `getAuthToken()`,
`getBulkUploadUrl(folder)`, `buildBulkWorkflowId(batchId)`.

### `auth.js` (380 lines) — session + user admin

Token in `localStorage` under **`hbvu_auth_token`** (the storage-event listener in
`App.vue` keys off this exact name). `validateToken(token)` decodes the JWT payload and
checks `exp` client-side before trusting a cached session.

| Method | Purpose |
|---|---|
| `init()` | Restore session from storage, `validateToken`, `fetchCurrentUser()`. |
| `fetchCurrentUser()` | `GET /auth/me`; clears auth on failure. |
| `login(username, password, turnstileToken)` | `POST /auth/login`, stores token + user. |
| `logout()` / `clearAuth()` | Wipe storage + in-memory user. |
| `isAuthenticated()` / `isAdmin()` / `getCurrentUser()` / `getToken()` | Synchronous reads. |
| `canPerformAction(action)` | Role → capability gate used by the UI. |
| `getUsers()` / `createUser()` / `updateUser()` / `deleteUser()` / `changePassword({ userId, currentPassword, newPassword })` | Admin CRUD; `changePassword` also serves self-service. |

### `config.js` (111 lines) — runtime API URL

Reads `window.__ENV__`, which `docker-entrypoint.sh` injects at container start into
`index.html`. `getApiUrl()` falls back to a same-origin/Vite-dev value.
`saveConfig(changes)` / `reset()` persist to `localStorage`; `getToken()`;
`testApiConnection(url)` pings `/health`. This is what makes one image deployable to
several clusters.

### `urlService.js` (90 lines) — URL is the source of truth for album/share state

`getCurrentAlbumFromUrl()`, `isPublicAlbumUrl()`, `setAlbumInUrl(slug)`,
`setPublicAlbumInUrl(slug)`, `clearAlbumFromUrl()`, `isShareRoute()`, `getShareParams()`,
`getShareUrl()`, `generateShareableUrl(albumSlug, isPublic = false)`,
`onUrlChange(callback)` (subscribes to `popstate`). `App.vue` calls
`onUrlChange` to re-derive the view on back/forward.

### `uploadMonitor.js` (273 lines) — client-side upload job tracker

`useUploadMonitor()`. State is a module-scope `reactive({})` of jobs keyed by
`` `bulk:${workflowId}` ``; `controllers` is a `Map<jobKey, { workflowStatusService,
progressIntervalId }>` — **one controller per job, not reference-counted**, so
`stopMonitoring(jobKey)` from any component stops polling for everyone. `TERMINAL_STATUSES`
= `COMPLETED, FAILED, TIMED_OUT, TERMINATED, CANCELED, CANCELLED`.

API: `registerBulkUpload({ workflowId, batchId, albumName })` → `jobKey` (the normal entry
point after a 202), `clearTrackedJob(jobKey)`, `syncAllMonitoring()`, plus
`isTerminalUploadStatus(status)` exported separately for callers that only need the
predicate.

Polling is gated on the `monitorBulkUploads` user setting: `monitoringEnabledFor(job)`
reads `userSettings`. When disabled, `syncMonitoringForJob` stops the poller and parks the
job at `ACCEPTED` with an explanatory message instead of pretending to track it. A
`userSettings.onChange` subscription calls `syncAllMonitoring()`, so toggling the setting
starts/stops polling live without a remount.

### `workflowStatusService.js` (102 lines) — single-workflow poller

`new WorkflowStatusService(apiService, workflowId, onUpdate, onError, options)`.
`start()` / `stop()` / `pollOnce()`; `scheduleNextPoll()` does backoff and self-reschedules
via `setTimeout`. Used for one-shot status checks where the monitor's job list model is
overkill.

### `userSettings.js` (55 lines) — persisted preferences

`get(key)` / `set(key, value)` / `getAll()` / `onChange(cb)`, backed by `localStorage`.
Currently one key: `monitorBulkUploads`.

---

## 3. Composables — `src/composables/`

- **`useToast.js` (28 lines)** — module-scope `reactive({ toasts: [] })`. `useToast()`
  returns `{ toasts, showToast }`; `showToast(message, { type, duration })` where `type` is
  `info | success | error | warning` (rendered by `App.vue`, default 4 s). IDs are
  `Date.now()` base-36 + random so two toasts in the same millisecond don't collide.
- **`useUserSettings.js` (25 lines)** — exposes `readonly(state)` + `setMonitorBulkUploads`.
  Subscribes to `userSettings.onChange` so a change in another component (or tab) is
  reflected live.

---

## 4. Utils — `src/utils/timestamp.js` (66 lines)

`formatMetadataTimestamp(value)` — the single formatter used by `PhotoCard`,
`PhotoMetadata`, `PhotoMetadataDetailed`, `VideoGrid`, `VideoLightbox`. Handles ISO strings,
EXIF `YYYY:MM:DD HH:MM:SS`, epoch numbers and the empty/sentinel cases, so timestamps look
identical everywhere.

---

## 5. Components — `src/components/` (30 files)

`App.vue` owns routing; components below are grouped by the view that mounts them.
"Emits" lists only what the parent listens for.

### 5.1 Top level

**`AppHeader.vue` (520 lines)** — nav bar + account menu. Props: `currentView`,
`currentUser`, `isAuthenticated`. Emits `navigate`, `logout`, `login`, `register`,
`search`. Hosts `PasswordChange` (password modal) and `BucketStats` (the Statistics
popover, hidden in public view). The search box emits the raw query; filtering happens in
`SearchResults`.

**`Home.vue` (74 lines)** — logged-out `home` landing view. Calls `apiService.getHealth()`
`onMounted` to show connectivity.

**`Albums.vue` (638 lines)** — the `albums` grid. `onMounted` → `apiService.getAlbums()`;
renders `AlbumCard`s; owns `CreateAlbumDialog` and `OneDriveImportDialog`; admin-only
actions gated on `authService.isAdmin()`. Emits `navigate`, `openAlbum`.

**`AlbumViewer.vue` (750 lines)** — the `album-detail` / `public-album` view, and the most
complex component. Props: `albumName: String`, `isPublic: Boolean`. Emits `back`,
`photoOpened`, `uploadComplete`.
- Tab state splits photos from videos by extension (the same list `stats.js` and
  `onedrive.js` use) — keep those three in sync.
- Loads `apiService.getAlbumContents(name)`, then splits keys into the Images tab
  (`<album>/<file>` with an image extension, excluding `thumbs/`) and the Videos tab.
  This is exactly the set `album-counter.js#isPhotoKey` counts.
- `onMounted` calls `useUploadMonitor().syncAllMonitoring()` so a reload mid-batch resumes
  polling; `onUnmounted` stops what it started.
- Composes `AlbumHeader`, `MediaUpload`, `PhotoGrid`/`VideoGrid`, `PhotoGridEmpty`,
  `PhotoLightbox`, `VideoLightbox`, `DeletePhotoDialog`.

**`UserManagement.vue` (729 lines)** — `users` view. Lists users via
`authService.getUsers()`, create/update/delete, role editing, and embeds `PasswordChange`
for admin password resets. All gated on `isAdmin()`.

**`Settings.vue` (731 lines)** — `settings` view. Three sections: **API configuration**
(`configService`), **preferences** (`useUserSettings` → `monitorBulkUploads`), and
**Device Tokens**. Device-token logic is complete here: `deviceLabel`, `devicePassword`,
`newDeviceToken`, `deviceTokens`, `deviceTokenCopied`, `isLoadingDeviceTokens`,
`isCreatingDeviceToken`, `deviceTokenMessage`, `formatDeviceDate`, `loadDeviceTokens()`,
`createDeviceToken()`, `copyDeviceToken()`, `revokeDeviceToken()`; `loadDeviceTokens()` is
wired into `onMounted`. The plaintext token is shown once (copy-to-clipboard) and never
re-fetched — the API only returns hashes afterwards.

**`BulkUploadJobs.vue` (263 lines)** — `bulk-jobs` view (the Monitor). Reads
`useUploadMonitor().jobs`, lists jobs with progress bars and per-file failures, allows
`cancelBulkJob`. Also the landing view after a `/share` upload.

**`ShareUpload.vue` (238 lines)** — `/share` album picker. Props `isAuthenticated`; emits
`login-needed`, `login-success`, `uploaded`. Lists albums (filtered to the caller's
visibility), lets the user pick or create one, and verifies access. It **does not upload** —
iOS/macOS Shortcuts cannot hand files to a web page, so the Shortcut POSTs bytes straight
to `/bulk/upload/:folder` with a device token; this page only answers "which album?".
On success it emits `uploaded`, and `App.vue` leaves `/share` (see `handleShareUploaded`).

**`Login.vue` (215 lines)** / **`Register.vue` (341 lines)** — modals. `Login` renders the
Cloudflare Turnstile widget when `configService.get('turnstileSiteKey')` is set and passes
the token to `authService.login`. Both emit `*-success` / `close`.

**`SearchResults.vue` (170 lines)** — modal search over album names/metadata. Props
`visible`, `searchQuery`; emits `close`, `select-album`.

**`ShareDialog.vue` (110 lines)** — shows the generated share URL. Props `albumName`,
`shareUrl`; emits `close`. The URL itself comes from `App.vue`'s `shareUrl` computed over
`urlService.generateShareableUrl`.

### 5.2 Album browsing

**`AlbumCard.vue` (153 lines)** — grid tile: cover, name, photo `counter`, privacy badge.
Emits open. Cover comes from the API's `cover` field (backfilled lazily server-side).

**`AlbumHeader.vue` (123 lines)** — title, description, month/year, counts, and the
share/edit/upload actions. Uses `urlService` to build the share link and `useToast` for
feedback.

**`CreateAlbumDialog.vue` (138 lines)** — name + description + month/year + `isPrivate`.
Emits create/close; parent calls `apiService.createFolder`.

**`OneDriveImportDialog.vue` (166 lines)** — browses OneDrive folders via
`apiService.listOneDriveFolders`, then `importFromOneDrive(path, albumName, resume)`.
Registers the job with `useUploadMonitor().registerBulkUpload` so it shows in the Monitor.

**`BucketStats.vue` (80 lines)** — the Statistics popover in `AppHeader`; `GET /stats`.
Renders per-country counts, hence its dependence on the sentinel-skipping in `stats.js`.

### 5.3 Upload

**`MediaUpload.vue` (419 lines)** — the upload dialog. Props `showUploadDialog`,
`albumName` (default `'Test'`), `currentJobId`. Emits `close`, `jobReady`.
`uploadType` selects the path: `'bulk-photos'` → `apiService.uploadBulkToTemporal` (multipart
to `/bulk/upload/:folder`, gets a 202 `{ workflowId, batchId }`, then emits
`jobReady { mode: 'temporal-bulk', batchId, workflowId }` for the parent to
`registerBulkUpload`) vs. the video path, which posts through `/video/upload/:folder` and
emits `jobReady { mode: 'temporal-video', ... }`. It reads `apiService.getApiBaseUrl()` +
`getAuthToken()` directly to build an `XMLHttpRequest` for real byte-progress events, which
`fetch` cannot provide. Hardcodes `const BUCKET_NAME = 'photovault'` — the one place the
SPA names a bucket directly.

**`BulkUploadJobs.vue`** — see 5.1.

### 5.4 Photos & videos

**`PhotoGrid.vue` (116 lines)** — paginated grid. Props `photos`, `photoMetadataLookup`,
`imageLoadedMap`, `albumName`, `bucketName`, `showMetadata` (default true),
`itemsPerPage` (24), `cellSize` (400). Emits `photoClick`, `imageLoad`, `imageError`,
`imageLoadStart`. Implements progressive loading by slicing
`props.photos.slice(0, currentlyDisplayed)` — the parent owns the "load more" trigger.

**`PhotoGridEmpty.vue` (10 lines)** — empty-state placeholder.

**`PhotoCard.vue` (163 lines)** — one tile: lazy `<img>` from a presigned URL, hover
metadata via `formatMetadataTimestamp`, load/error reporting up to `PhotoGrid`.

**`PhotoLightbox.vue` (283 lines)** — full-screen viewer. Prev/next, keyboard nav,
download, delete, and entry points to `PhotoMetadataDetailed` and `EditPhotoMetadata`.
Fetches full-size/EXIF on open.

**`PhotoMetadata.vue` (103 lines)** / **`PhotoMetadataDetailed.vue` (126 lines)** — compact
hover card vs. full EXIF panel (camera, lens, GPS + reverse-geocoded address, ISO, exposure).
Both format through `utils/timestamp.js`.

**`EditPhotoMetadata.vue` (223 lines)** — edit description/date/location. Saves via
`apiService.updatePhotoMetadata`, which rewrites the album's `<album>.json` in MinIO.

**`DeletePhotoDialog.vue` (33 lines)** — confirm-then-emit; the parent calls
`apiService.deleteObject`.

**`VideoGrid.vue` (198 lines)** — video counterpart of `PhotoGrid`; renders each tile as a
`<video :src="getVideoUrl(video)">` pointed at the presigned object URL (no stored poster
frames), and reuses `formatMetadataTimestamp`.

**`VideoLightbox.vue` (342 lines)** — `<video>` player with the same chrome as
`PhotoLightbox`.

### 5.5 Account

**`PasswordChange.vue` (307 lines)** — change-own-password and, for admins, reset another
user's. Calls `authService.changePassword({ userId, currentPassword, newPassword })`.
Embedded by both `AppHeader` and `UserManagement`.

---

## 6. Build & deployment

```bash
cd pv-spa
npm install
npm run dev      # Vite
npm run build    # → dist/
```

`vite.config.js`, `tailwind.config.js`, `postcss.config.js` are stock.
`public/manifest.json` + `public/sw.js` + the `icon-*`/`apple-touch-icon` files make it
installable as a PWA. `sw.js` is deliberately a **no-op**: it takes control immediately
(`skipWaiting` + `clients.claim`) with an empty `fetch` listener — installability without
any caching, so a deploy is never served stale.
`docker-entrypoint.sh` substitutes `API_URL` and `TURNSTILE_SITE_KEY` from the ConfigMap
(`k8s/base/pv-spa/configmap.yaml`) into `window.__ENV__` — that indirection is why
`config.js` reads `window.__ENV__` rather than a build-time constant.
`nginx.conf` serves `dist/` with `try_files ... /index.html`, which is why `/share` and
album slugs work on a hard refresh without any nginx change.

**There is no committed test suite and no test script.** Verify changes with
`npm run build` (it type-checks the template compiler path and catches unknown imports) and
by exercising the view.

`docs/SECURITY.md`, `docs/DEBUG.md`, `docs/CI-CD-SETUP.md`,
`docs/PROGRESSIVE_LOADING_IMPLEMENTATION.md`, `docs/TEMPORAL_BULK_UPLOAD_STRATEGY.md`,
`docs/README.md` cover those topics in depth.
