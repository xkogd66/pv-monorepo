# pv-temporal-worker — Code Reference

TypeScript, `@temporalio/worker` + `@temporalio/workflow`. Source under `worker/src/`
(~740 lines), not `src/`. Orchestrates batch image conversion and video uploads as durable
workflows so a long batch survives pod restarts.

---

## 1. Entry — `worker/src/index.ts` (73 lines)

1. **Health server first.** A bare `http` server listens on `0.0.0.0:3000` answering
   `/healthz` and `/ready` with `200 OK`, everything else `404`. Bound to `0.0.0.0` (not
   `localhost`) because Kubernetes probes connect over the pod IP. It starts *before*
   connecting to Temporal so probes pass during a slow or failed connection.
2. `Runtime.install({ logger: new DefaultLogger('INFO') })` — suppresses SDK info/debug noise.
3. Env (all required except the address): `TEMPORAL_ADDRESS` (default
   `temporal-frontend.temporal.svc.cluster.local:7233`), `TEMPORAL_NAMESPACE`,
   `TASK_QUEUE`. Missing namespace or queue → **throws** and exits 1.
4. `NativeConnection.connect` → `Worker.create({ ... })`:
   - `workflowsPath: require.resolve('./workflows/index')` — the bundle entry.
   - `bundlerOptions.webpackConfigHook` silences webpack infrastructure logging.
   - **`maxConcurrentActivityTaskExecutions: 1`** — protects the 1 GB RAM limit by forcing
     sequential activity execution. Load-bearing: it is also what keeps pv-metadata's
     unlocked read-modify-write of the album JSON from racing.
   - `activities` — every export from the six activity modules spread into one object.
5. `worker.run()`, `.catch` → log + `exit(1)`.

---

## 2. Workflows

### 2.1 `workflows/image-batch-workflow.ts` (306 lines)

Exports `processBatchImages(input: BatchInput)`, `getProgressQuery`, and the `ImageFile` /
`BatchInput` / `BatchResult` / `BatchProgressState` interfaces.

`BatchInput = { batchId, batchDir, images: ImageFile[], folder?, albumName? }`.
`ImageFile = { filename, path, contentType, remote? }` — `remote` is set only for OneDrive
imports (the rclone source to copy down before processing).

Activity proxies and their timeouts:

| Group | startToCloseTimeout | Retries |
|---|---|---|
| `convertImage`, `extractAndPersistMetadata`, `cleanupBatch`, `downloadFromOneDrive`, `uploadVideoToMinIO` | `60 minutes` | 5 |
| `reportProgress` | **`30 seconds`** | **1** |

The tight `reportProgress` budget is deliberate: it must never block the workflow, so a
transient pv-api restart can't freeze a whole batch for an hour.

Flow:

1. `albumName = input.albumName || input.folder`; missing → throw.
2. Build `progressState`, then `setHandler(getProgressQuery, () => ({ ...progressState }))`
   so `GET /bulk/progress/:id` can read a snapshot at any point.
3. **Sequential** `for (const image of images)` — one image finishes entirely before the next
   starts.
4. Per image:
   - `isVideo = contentType.startsWith('video/')`. Videos skip metadata and conversion and
     are stored as-is via `uploadVideoToMinIO` (same behaviour as `POST /video/upload`).
   - `objectName = predictObjectName(albumName, filename)` — swaps the extension for `.avif`
     (`test/IMG_4293.HEIC` → `test/IMG_4293.avif`).
   - **Metadata first, conversion second.** A metadata failure (or a OneDrive download
     failure) means conversion is **skipped** and the file is counted as failed.
   - Both outcomes are normalised into `{ status: 'fulfilled'|'rejected', value|reason }`
     objects rather than thrown, so one bad file never aborts the batch.
5. On failure: increment `failed`, recompute `processed`/`percentage`, record
   `lastFailedFile`, push `{ filename, error }` (truncated to 300 chars) into `failedFiles`,
   `reportProgress`, `continue`.
6. On success: increment `successful`, recompute, set `lastSuccessFile` **only for
   non-videos** (videos have no thumbnail), `reportProgress`.
7. Finalise: `completedAt`, `percentage = 100`, `error = firstFailure.error` if any, then one
   last `reportProgress` — that call is what makes pv-api run `recountAlbum` and set the album
   cover, because it is the one carrying `state: 'complete'`.
8. `cleanupBatch(batchDir)` always runs, wrapped so a cleanup failure can't fail the
   workflow. Returns `BatchResult`.

`BatchProgressState`: `totalRequested`, `processed`, `successful`, `failed`, `percentage`,
`startedAt`, `updatedAt`, `completedAt`, `message`, `lastSuccessFile`, `lastFailedFile`,
`failedFiles[]`, `error`, `albumName`.

### 2.2 `workflows/processVideoUpload.ts` (80 lines)

`processVideoUpload(input: VideoUploadWorkflowInput)`. Activities: `uploadVideoToMinIO`
(`120 minutes`, 3 retries) and `cleanupBatch` (`5 minutes`, 2 retries). `batchDir` is
`/nfs-storage/video-<batchId>`.

Same `defineQuery('getProgress')` **name and shape** as the image workflow, so
`GET /bulk/progress/:id` is one code path for both. Two differences: it calls
`uploadVideoToMinIO` **once per file** so a single failure doesn't abandon the rest, and it
does **not** call `reportProgress` at all — progress is read purely through the Temporal
query. `cleanupBatch` runs in a `finally`.

---

## 3. Activities — `worker/src/activities/`

| File | Export | Behaviour |
|---|---|---|
| `convertImage.ts` (92) | `convertImage(image, objectName)` | Reads the file, `POST`s multipart (`image`, `object_name`, `bucket`) to `${AVIF_CONVERTER_URL}/convert`. Non-OK → throws with the response text. Returns `{ filename, success: true, objectName, metrics }`. Long `startToCloseTimeout` because AVIF encoding is slow. |
| `metadataActivity.ts` (49) | `extractAndPersistMetadata(imagePath, filename, objectName)` | `POST`s multipart (`file`, `object_name`, `bucket`) to `${METADATA_SERVICE_URL}/extract` with `AbortSignal.timeout(30000)`. Non-OK → throws with the body. The service persists the JSON to MinIO itself; this activity only confirms. |
| `uploadVideo.ts` (44) | `uploadVideoToMinIO({ batchId, folder, videos })` | `createReadStream` + `statSync` → `putObject` with the video's `Content-Type`, then `unlink`s the local copy. **Streams** — videos are never buffered in RAM. Returns `{ uploaded: string[] }`. Own MinIO client from `MINIO_*` env. |
| `downloadFromOneDrive.ts` (12) | `downloadFromOneDrive(remote, localPath)` | `rclone copyto <remote> <localPath>` via promisified `execFile`, using `RCLONE_CONFIG`. Streams to disk — never buffers in worker memory. |
| `cleanup.ts` (13) | `cleanupBatch(batchDir)` | `fs.rm(batchDir, { recursive: true, force: true })`. Swallows errors with a warning — cleanup is best-effort by design. |
| `reportProgress.ts` (70) | `reportProgress(progress)` | `POST http://pv-api-service/bulk/progress`. Maps internal state → API contract (below). |

`reportProgress` maps its input to: `workflowId`, `batchId`, `albumName`, `processed`,
`totalRequested`, `successful`, `failed`, `percentage`, `lastFile`
(`lastSuccessFile \|\| lastFailedFile`), `timestamp`,
`state: completedAt ? 'complete' : 'running'`, `message`, `failedFiles`.

It is written to be **unable to break a workflow**: 5 s `AbortController` timeout per
attempt, 3 attempts with 250 ms → 500 ms doubling backoff, every error swallowed, and it
returns early (no-op) if `globalThis.fetch` is missing. The API URL is hardcoded to
`http://pv-api-service` (the in-cluster service name), not configurable per environment.

---

## 4. Configuration

`worker/package.json` scripts build with `temporalio`'s webpack bundler plus `tsc`.

Env consumed via `process.env`: `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `TASK_QUEUE`,
`AVIF_CONVERTER_URL`, `METADATA_SERVICE_URL`, `MINIO_ENDPOINT`, `MINIO_PORT`,
`MINIO_USE_SSL`, `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY`, `MINIO_BUCKET_NAME`.
`RCLONE_CONFIG` is read by **rclone itself**, not by worker code.

Note the defaults are dev-oriented, not production: `MINIO_ENDPOINT || 'mjolnir'`,
`MINIO_BUCKET_NAME || 'photovault'`, `MINIO_ACCESS_KEY`/`MINIO_SECRET_KEY` default to `''`.
The cluster ConfigMap must supply all of them — boot will not fail if they're missing, it
will just fail on the first upload.

`k8s/base/pv-temporal-worker/configmap.yaml` supplies the non-secret ones; secrets come from
`pv-api-secret`. `worker-deployment.yaml` mounts the **same NFS volume as pv-api** — the
batch directory pv-api writes is the one these activities read.

## 5. Tests & docs

`worker/` has **no test suite**; `.eslintrc.json` is the only quality gate.
`docs/PROGRESS_PERSISTENCE.md`, `docs/PROGRESS_REPORTING.md`, `docs/test-spec.md` and
`docs/test-run-checklist.md` describe the progress model and intended test scenarios.
`tools/temporal-diagnostics.sh` is the operational debugging helper.
