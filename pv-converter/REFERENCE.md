# pv-converter — Code Reference

Python 3 + FastAPI + `uvicorn`, two files (`main.py` 145 lines, `converter.py` 105 lines).
Converts JPEG/HEIC to AVIF and generates a WebP thumbnail, writing both to MinIO. Called
**only** by the Temporal worker (`convertImage` activity) — pv-api never calls it, so the
`converter` block in `pv-api/src/config/index.js` is unused.

---

## 1. `main.py` — HTTP surface

| Endpoint | Input | Output |
|---|---|---|
| `GET /health` | — | `{ status: "healthy"\|"unhealthy", binaries: { avifenc: bool, heif-enc: bool } }`. Runs `avifenc --version` and `heif-enc --version` and checks the return codes, so "healthy" means the OS executables exist, not just that the process is up. |
| `POST /convert` | multipart: `image` (file), `object_name` (form), `bucket` (form) | `{ success, object_name, metrics: { input_mb, output_mb, duration_sec } }` |

### `/convert` flow

1. **MIME gate.** `SUPPORTED_MIME_TYPES = { "image/jpeg": "jpeg", "image/heic": "heic" }`.
   Anything else → **400** `Unsupported type: <mime>`. This is why OneDrive import leaves
   non-JPEG/HEIC images on OneDrive rather than converting them.
2. **Read into RAM**, log the size.
3. **Size guard.** `MAX_INPUT_BYTES = 15 * 1024 * 1024`; over that → **413** with a message
   quoting both actual and limit. 15 MB covers every standard iPhone shot, including a
   48 MP Pro Max HEIC.
4. `convert_to_avif(bytes, file_type)` → AVIF bytes (see §2).
5. `generate_thumbnail_webp(image_bytes)` → WebP bytes. **Failure here is non-fatal**: it is
   caught, logged as a warning, `thumb_data = None`, and the upload continues.
6. `del image_bytes` — the source is dropped before the uploads to keep peak RSS down.
7. `put_object(bucket, object_name, ..., content_type="image/avif")`.
8. Thumbnail: `"/".join(parts[:-1]) + "/thumbs/" + parts[-1].replace(".avif", ".webp")` →
   `put_object(..., content_type="image/webp")`. Also non-fatal if it fails. That key is
   what pv-api's `setAlbumCoverIfEmpty(<base>.webp, ...)` expects.
9. Returns `{ input_mb, output_mb, duration_sec }` — these are what the worker logs.

Any unexpected exception → **500** with `str(e)`; `HTTPException` is re-raised untouched so
the 400/413 codes survive.

### Startup details

- `minio_client` is built at **import time** from `MINIO_ENDPOINT` (default
  `localhost:9000`), `MINIO_ACCESS_KEY` / `MINIO_SECRET_KEY` (default `minioadmin`).
  `secure=False` — TLS terminates at the cluster edge.
- A `HealthEndpointFilter` logging filter on `uvicorn.access` drops `/health` lines so probe
  traffic doesn't flood the log.
- `if __name__ == "__main__"` runs `uvicorn.run(app, host="0.0.0.0", port=3000)`.

---

## 2. `converter.py` — the actual conversion

| Function | Notes |
|---|---|
| `convert_to_avif(input_bytes, file_type) -> bytes` | Creates a `TemporaryDirectory(dir=SCRATCH_DIR)`, writes `input.<type>`, dispatches, reads `output.avif`. The context manager removes intermediates on success **and** failure. |
| `_convert_heic_to_avif(in_p, out_p)` | pillow-heif decodes HEIC in Python RAM → PNG on disk → `heif-enc --avif -q 60` encodes to AVIF. HEIC is a container whose HEVC payload `avifenc` can't read directly. The PNG is `unlink`ed in a `finally`. **No `--speed` flag** — not supported in Alpine's `libheif-tools` 1.21.x. |
| `_convert_jpeg_to_avif(in_p, out_p)` | `avifenc --jobs 1` encodes directly — no intermediate file. |
| `generate_thumbnail_webp(image_bytes, max_width=400) -> bytes` | Pillow: `ImageOps.exif_transpose` (so rotation is baked in), convert to RGB/L, LANCZOS resize only if `width > max_width`, encode `WEBP quality=75`. |

Both encoders are invoked with `capture_output=True, text=True` and a non-zero
`returncode` raises `RuntimeError` with the captured `stderr` — that message is what
surfaces in the worker's per-file failure list.

`SCRATCH_DIR = Path("/app/scratch")` is **deliberately disk-backed, not tmpfs** — it keeps
intermediate PNGs off RAM. The `Dockerfile` creates it with `RUN mkdir -p /app/scratch`; if
that line were dropped, every conversion would fail with `FileNotFoundError`.

Both converters go through **temp files + subprocess** rather than an in-process codec:
`avifenc`/`heif-enc` are the only reliable AVIF encoders. They come from Alpine packages
`libavif-apps` and `libheif-tools`, which is also why `/health` checks for the binaries —
the Python side can start fine while the encoders are missing.

Consequence for capacity planning: conversion is CPU- and memory-heavy per image, which is
why the worker runs with `maxConcurrentActivityTaskExecutions: 1`.

---

## 3. Build

`FROM python:3.11-alpine`. `apk add libheif-tools libavif-apps` plus a build toolchain
(`gcc musl-dev python3-dev linux-headers`) for musl wheels, then
`pip install -r requirements.txt`.
`requirements.txt` (unpinned): `fastapi`, `uvicorn`, `Pillow`, `pillow-heif`,
`python-multipart`, `minio`.

`ENV PYTHONUNBUFFERED=1` (so logs stream instead of buffering), `EXPOSE 3000`,
`CMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "3000"]`.

Deployed by `k8s/base/pv-converter/deployment.yaml` + `service.yaml` — service name
`pv-avif-converter-service`, port 3000, matching `AVIF_CONVERTER_URL` in both the pv-api and
worker ConfigMaps.

No tests.
