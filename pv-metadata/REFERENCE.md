# pv-metadata — Code Reference

Python 3 + FastAPI, one file (`main.py`, 235 lines). Extracts EXIF from the **original**
upload, reverse-geocodes GPS via Mapbox, and **writes the album's metadata JSON straight to
MinIO** — it returns the same dict but the MinIO write is the real output.

Called only by the Temporal worker's `extractAndPersistMetadata` activity. pv-api does not
call it; pv-api's `metadata-service.js` only does its own Mapbox lookup for
re-geocoding after a metadata edit.

---

## 1. HTTP surface

| Endpoint | Input | Output |
|---|---|---|
| `GET /health` | — | `{"status": "ok"}` |
| `POST /extract` | multipart: `file`, `object_name`, `bucket` (default `MINIO_BUCKET`) | `{ object_name, status: "ok", metadata }` |

### `/extract` flow

1. **Extension gate** (not MIME): `.heic .heif .jpg .jpeg .png` → else **400**
   `Unsupported file type`.
2. `img.getexif()`; **no EXIF at all → early return** `{ object_name, metadata: {} }` and
   **nothing is written to MinIO**. That is why some photos simply have no metadata entry
   rather than an all-`"not found"` record.
3. Read the two sub-IFDs: `get_ifd(0x8769)` (Exif) and `get_ifd(0x8825)` (GPS). All later
   field reads guard on the IFD being present, which is why the code is peppered with
   `if exif_details else None`.
4. **Timestamp** — first available of `DateTimeOriginal` (36867), `DateTimeDigitized`
   (36868), `DateTime` (306), with the offset from 36881/36882/36880, via
   `parse_timestamp(raw, offset)`.
5. **GPS** — `dms_to_decimal(coords, ref)` for lat (2/1) and lon (4/3); if both resolve,
   `coordinates = "lat,lon"`, altitude from tag 6, and `location = await
   reverse_geocode(lat, lon)`.
6. **Build the metadata dict** (schema below) — every missing field becomes the literal
   string `"not found"`, never `null`.
7. `write_metadata_to_minio(bucket, object_name, metadata)`.
8. Any exception → `logger.exception(...)` and the handler falls through **without
   re-raising**, so a failed extraction returns a `null` body with a 200. The worker only
   checks `response.ok`, so this is not counted as a per-file failure — the photo lands in
   the album with no metadata JSON entry.

### Metadata schema (what `AlbumViewer`/`PhotoMetadataDetailed` read)

```json
{
  "sourceImage": "<album>/<file>.avif",
  "timestamp": "2026-03-18T14:24:00+01:00",
  "location": "Carrer ... , Barcelona, Spain",
  "coordinates": "41.380,2.163",
  "altitude": 12.5,
  "camera":   { "make", "model", "software", "lens" },
  "settings": { "iso", "aperture", "shutterSpeed", "focalLength", "flash", "whiteBalance" },
  "dimensions": { "width", "height", "orientation", "colorSpace",
                  "resolution": { "x", "y" } }
}
```

`sourceImage` is the **join key** — it is the AVIF object name (`test/IMG_4293.avif`), not
the uploaded HEIC name.

---

## 2. Helpers

| Function | Behaviour |
|---|---|
| `dms_to_decimal(coords, ref)` | `d + m/60 + s/3600`, negated for `S`/`W`, rounded to 6 dp. Bare `except` → `None`. |
| `parse_timestamp(raw, offset)` | `%Y:%m:%d %H:%M:%S` → ISO with the offset appended, or `.000Z` when no offset. Falls back to `datetime.fromisoformat`, then to `str(raw)`. |
| `format_rational(value)` | Values in `(0,1)` become `"1/<n>"` (shutter speeds read as `1/250`); everything else rounds to 4 dp. |
| `reverse_geocode(lat, lon)` | `httpx.AsyncClient(timeout=5.0)`, `types=address,poi,place`, `place_name` of the first feature. |
| `write_metadata_to_minio(bucket, object_name, metadata)` | See below. |

`reverse_geocode` returns `"not found"` for **all** failure modes — no `MAPBOX_TOKEN`
(logs a warning), non-200, empty features, or an exception. This is deliberate: the
sentinel set is what `pv-api/src/routes/stats.js` filters on before counting countries.

### `write_metadata_to_minio` — the read-modify-write

- Derives the JSON key from the object name: `object_name.split("/")[0]` → folder, so
  `test/IMG_4293.avif` → `test/test.json`.
- `get_object`; on `S3Error` with code `NoSuchKey`, seeds a fresh document
  (`album: { name, created, totalObjects, totalSize, lastModified }`, `media: []`,
  `lastUpdated`). Any **other** `S3Error` is re-raised.
- **Upsert, not append**: filters out any existing entry with the same `sourceImage` before
  appending, so re-processing a photo replaces its record instead of duplicating it.
- `put_object(..., content_type="application/json")`, `indent=2`.

⚠️ **Read-modify-write with no locking.** Two batches writing the same album concurrently
can lose one another's entries. The worker's `maxConcurrentActivityTaskExecutions: 1` is
what currently prevents this — **do not raise that limit** without adding a lock.

---

## 3. Startup & build

- `register_heif_opener()` runs at import so Pillow can open HEIC/HEIF.
- `minio_client` is built at import from `os.environ["MINIO_ENDPOINT"]`,
  `MINIO_ACCESS_KEY`, `MINIO_SECRET_KEY` — **`KeyError` at boot** if any is missing (unlike
  pv-converter, which defaults them). `secure=False`.
- `MAPBOX_TOKEN` optional; `MINIO_BUCKET` defaults to **`photovault`** here (note:
  pv-api's config default is `pv`).
- An `EndpointFilter` on `uvicorn.access` drops `GET /health` lines.
- `requirements.txt`: `fastapi`, `uvicorn`, `Pillow`, `pillow-heif`, `python-multipart`,
  `httpx`, `minio` (unpinned). `Dockerfile` 33 lines.
- Deployed by `k8s/base/pv-metadata/deployment.yaml` + `service.yaml`; the worker's default
  `METADATA_SERVICE_URL` is `http://pv-metadata-service.pv.svc.cluster.local/extract`.

No tests.
