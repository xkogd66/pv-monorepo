// routes/albums.js
const express = require("express");
const router = express.Router();
const { authenticateToken, authenticateOptional, requireRole } = require("../middleware/authMW");

const database = require("../services/database-service");
const { getAddressFromCoordinates } = require("../services/metadata-service");
const { recountAlbum } = require("../services/album-counter");
const { albumFolder, newAlbumFolder } = require("../services/album-path");

const config = require("../config");

const debug = require("debug");
const debugAlbum = debug("pv:album");
const debugUpload = debug("pv:upload");

function normalizeFolderPath(input) {
  if (typeof input !== "string") return "";
  let p = input.trim();
  try {
    // SPA may send an already-encoded name; tolerate both.
    p = decodeURIComponent(p);
  } catch (_) {
    // ignore decode errors; treat as already-decoded/plain text
  }
  p = p.replace(/^\/+/, ""); // Remove leading slashes
  p = p.replace(/\/+$/, ""); // Remove trailing slashes
  p = p.replace(/\/+/g, "/"); // Replace multiple slashes with single slash
  return p;
}

// Album names are a single path segment, so the name is the last segment of either
// a bare name ("rio") or a storage folder ("2023/rio").
function albumNameOf(folderPath) {
  return String(folderPath).split("/").pop();
}

// The SPA only strips "<album>/" from a photo's name, which no longer matches a
// "2023/<album>/..." key, so it can send the full key where a bare file name used to
// go. Accept both.
function stripFolder(object, folder) {
  const s = String(object);
  return s.startsWith(`${folder}/`) ? s.slice(folder.length + 1) : s;
}

// ponytail: one-time lazy backfill — albums that predate the cover column cost
// one MinIO list each on the first /albums call after deploy, then never again.
// Delete this once every album has a cover.
async function backfillCover(album) {
  if (!album.counter) return null;
  const { listAllObjects } = require("../services/minio-list-service");
  try {
    for await (const obj of listAllObjects(
      config.minio.endpoint,
      config.minio.port,
      config.minio.useSSL,
      config.minio.accessKey,
      config.minio.secretKey,
      config.minio.bucketName,
      `${albumFolder(album)}/thumbs/`,
    )) {
      const filename = obj.name.split("/").pop();
      if (!filename) continue;
      await database.setAlbumCoverIfEmpty(filename, album.name);
      return filename;
    }
  } catch (error) {
    debugAlbum(`Cover backfill failed for ${album.name}: ${error.message}`);
  }
  return null;
}

const getAlbums = (minioClient, publicMinioClient) => async (req, res) => {
  try {
    const allAlbums = await database.getAllAlbums();
    // Anonymous requests never see private albums, not even in a count.
    const albums = req.user ? allAlbums : allAlbums.filter((a) => !a.is_private);
    const presignedExpiry = 3600; // 1 hour

    const albumMetadata = await Promise.all(
      albums.map(async (album) => {
        const cover = album.cover || (await backfillCover(album));

        let coverThumbnailUrl = null;
        if (cover && publicMinioClient) {
          coverThumbnailUrl = await publicMinioClient.presignedGetObject(
            config.minio.bucketName,
            `${albumFolder(album)}/thumbs/${cover}`,
            presignedExpiry,
          );
        }

        return {
          ...album,
          fileCount: album.counter || 0,
          year: album.year ?? null,
          month: album.month ?? null,
          isPrivate: !!album.is_private,
          coverThumbnailUrl,
        };
      }),
    );

    res.json({ success: true, albums: albumMetadata });
  } catch (error) {
    debugAlbum("Error:", error.message);
    res.status(500).json({ success: false, error: error.message });
  }
};

// POST /buckets/:bucketName/folders - Create a folder (Admin only)
const createAlbum = (minioClient) => async (req, res) => {
  try {
    const { folderPath } = req.params;
    const { description, month, year, isPrivate } = req.body;

    // Clean the folder path: remove leading/trailing slashes, then ensure it ends with /
    let cleanPath = folderPath.trim();
    cleanPath = cleanPath.replace(/^\/+/, ""); // Remove leading slashes
    cleanPath = cleanPath.replace(/\/+$/, ""); // Remove trailing slashes
    cleanPath = cleanPath.replace(/\/+/g, "/"); // Replace multiple slashes with single slash

    // The name is the album's identity and its last path segment; a "/" in it would
    // make the name and the storage folder disagree.
    if (!cleanPath || cleanPath.includes("/")) {
      return res.status(400).json({
        success: false,
        error: "Invalid album name",
      });
    }

    // Names are unique across years, so check the DB, not only the storage path.
    if (await database.getAlbumByName(cleanPath)) {
      return res.status(409).json({
        success: false,
        error: "Album already exists",
      });
    }

    const normalizedPath = `${newAlbumFolder(cleanPath, year)}/`;

    const existingObjects = [];
    const stream = minioClient.listObjectsV2(
      config.minio.bucketName,
      normalizedPath,
      false
    );

    for await (const obj of stream) {
      existingObjects.push(obj);
      break; // We only need to check if any object exists with this prefix
    }

    if (existingObjects.length > 0) {
      return res.status(409).json({
        success: false,
        error: "Album already exists",
      });
    }

    // Instead of creating an empty folder marker, create a metadata JSON file
    // This serves as both the folder marker and metadata storage
    const metadataPath = `${normalizedPath}${cleanPath}.json`;

    const initialMetadata = {
      album: {
        name: cleanPath,
        created: new Date().toISOString(),
        totalObjects: 0,
        totalSize: 0,
        lastModified: new Date().toISOString(),
      },
      media: [],
    };

    const metadataContent = Buffer.from(
      JSON.stringify(initialMetadata, null, 2)
    );

    let minIoCreate = await minioClient.putObject(
      config.minio.bucketName,
      metadataPath,
      metadataContent,
      metadataContent.length,
      {
        "Content-Type": "application/json",
        "X-Amz-Meta-Type": "album-metadata",
      }
    );

    let mariaCreate = await database.createAlbum({
      name: cleanPath,
      path: normalizedPath,
      description: description || "",
      month: month || null,
      year: year || null,
      // Defaults to private (matches the albums.is_private column default);
      // only an explicit `false` creates a public album.
      isPrivate: isPrivate !== false,
    });

    res.status(201).json({
      success: true,
      message: `Folder '${cleanPath}' created successfully`,
      data: {
        bucket: config.minio.bucketName,
        folderPath: normalizedPath,
        folderName: cleanPath,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// DELETE /buckets/:bucketName/folders - Delete a folder and all its contents (Admin only)
const deleteAlbumFolder = (minioClient) => async (req, res) => {
  try {
    const requestedBucket = req.params.bucketName;
    const { folderPath } = req.body || {};

    const cleanPath = normalizeFolderPath(folderPath);
    if (!cleanPath) {
      return res.status(400).json({
        success: false,
        error: "folderPath is required",
      });
    }

    // We only support the configured bucket; keep behavior explicit.
    if (requestedBucket && requestedBucket !== config.minio.bucketName) {
      return res.status(404).json({
        success: false,
        error: "Bucket not found",
      });
    }

    // Resolve the storage folder from the album row. No row, no delete: with year
    // folders a bare name like "2024" would otherwise match a whole year of albums.
    const album = await database.getAlbumByName(cleanPath);
    if (!album) {
      return res.status(404).json({
        success: false,
        error: "Album not found",
      });
    }
    const prefix = `${albumFolder(album)}/`;

    // Collect all objects under the folder prefix
    const objectNames = [];
    const stream = minioClient.listObjectsV2(
      config.minio.bucketName,
      prefix,
      true,
    );

    for await (const obj of stream) {
      if (obj && obj.name) objectNames.push(obj.name);
    }

    if (objectNames.length === 0) {
      return res.status(404).json({
        success: false,
        error: "Folder not found or empty",
      });
    }

    // Delete objects in batches to avoid huge requests
    const BATCH_SIZE = 1000;
    for (let i = 0; i < objectNames.length; i += BATCH_SIZE) {
      const batch = objectNames.slice(i, i + BATCH_SIZE);
      // MinIO removeObjects expects an array of object names
      // eslint-disable-next-line no-await-in-loop
      await minioClient.removeObjects(config.minio.bucketName, batch);
    }

    // Best-effort: delete album record from DB (ignore if missing)
    try {
      await database.deleteAlbum(album.id);
    } catch (dbErr) {
      debugAlbum(`DB cleanup failed for album '${cleanPath}': ${dbErr.message}`);
    }

    res.status(200).json({
      success: true,
      message: `Folder '${prefix}' and ${objectNames.length} objects deleted successfully`,
      data: {
        bucket: config.minio.bucketName,
        folderPath: prefix,
        deletedObjects: objectNames.length,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// GET /albums/:albumName/ - Get photos for album by name
const getPhotos = (minioClient, publicMinioClient) => async (req, res) => {
  try {
    const { name } = req.params;

    const album = await database.getAlbumByName(name);

    // Treat a private album as not found for anonymous requests — same
    // response as a nonexistent album, so listing can't be used to confirm
    // a private album's existence.
    if (!album || (album.is_private && !req.user)) {
      return res.status(404).json({
        success: false,
        error: "Album not found",
      });
    }

    const pathFromName = `${albumFolder(album)}/`;

    // Fetch the MinIO objects for this album using the album.path
    const objects = [];
    const { listAllObjects } = require('../services/minio-list-service');

    const presignedExpiry = 3600; // 1 hour

    for await (const obj of listAllObjects(
      config.minio.endpoint,
      config.minio.port,
      config.minio.useSSL,
      config.minio.accessKey,
      config.minio.secretKey,
      config.minio.bucketName,
      pathFromName,
    )) {
      // Skip thumbnails folder
      if (obj.name.includes("/thumbs/")) continue;

      // Skip metadata JSON files
      if (obj.name.endsWith(".json") && obj.name.includes("/")) {
        const pathParts = obj.name.split("/");
        const fileName = pathParts[pathParts.length - 1];
        const folderName = pathParts[pathParts.length - 2];
        if (fileName === `${folderName}.json`) {
          continue;
        }
      }

      let presignedUrl = null;
      if (publicMinioClient) {
        presignedUrl = await publicMinioClient.presignedGetObject(
          config.minio.bucketName,
          obj.name,
          presignedExpiry
        );
      }

      let thumbnailUrl = null;
      if (publicMinioClient) {
        const parts = obj.name.split("/");
        const filename = parts[parts.length - 1];
        const albumPrefix = parts.slice(0, -1).join("/");
        const thumbFilename = filename.replace(/\.avif$/i, ".webp");
        const thumbObjectName = `${albumPrefix}/thumbs/${thumbFilename}`;
        thumbnailUrl = await publicMinioClient.presignedGetObject(
          config.minio.bucketName,
          thumbObjectName,
          presignedExpiry
        );
      }

      objects.push({
        name: obj.name,
        size: obj.size,
        lastModified: obj.lastModified,
        etag: obj.etag,
        type: "file",
        presignedUrl,
        thumbnailUrl,
      });
    }


    res.json({
      success: true,
      album: {
        ...album,
        objects: objects,
        objectCount: objects.length,
      },
    });
  } catch (error) {
    debugAlbum("Error:", error.message);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// GET /albums/:name/object/:object - Fetch a single object from an album
const getObject = (minioClient) => async (req, res) => {
  try {
    const { name, object } = req.params;

    const album = await database.getAlbumByName(name);
    if (!album || (album.is_private && !req.user)) {
      return res.status(404).json({ success: false, error: "Album not found" });
    }

    const folder = albumFolder(album);
    const objectKey = `${folder}/${stripFolder(object, folder)}`;

    // Get object metadata first (for headers like content-type, length)
    const stat = await minioClient.statObject(
      config.minio.bucketName,
      objectKey
    );

    // Set response headers
    const contentType = stat.metaData["content-type"] || "application/octet-stream";
    res.setHeader("Content-Type", contentType);
    res.setHeader("Content-Length", stat.size);
    res.setHeader("ETag", stat.etag);
    if (contentType.startsWith("image/") || contentType.startsWith("video/")) {
      res.setHeader("Cache-Control", "public, max-age=86400, immutable");
    } else {
      res.setHeader("Cache-Control", "no-cache");
    }

    // Stream object to response
    const stream = await minioClient.getObject(
      config.minio.bucketName,
      objectKey
    );
    stream.pipe(res);

    stream.on("error", (err) => {
      res.status(500).json({ success: false, error: err.message });
    });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
};

// DELETE /buckets/:bucketName/objects - Delete objects from a bucket
const deleteObjects = (minioClient) => async (req, res) => {
  try {
    // :folderPath is the album name, or a storage folder ("2023/rio") when the SPA
    // derived it from a sourceImage; the name is its last segment either way.
    const album = await database.getAlbumByName(albumNameOf(req.params.folderPath));
    if (!album) {
      return res.status(404).json({ success: false, error: "Album not found" });
    }
    const folderPath = albumFolder(album);
    const objectName = stripFolder(req.params.objectName, folderPath);
    const objectPath = `${folderPath}/${objectName}`;

    // Delete the object from MinIO
    await minioClient.removeObject(config.minio.bucketName, objectPath);

    const metadataPath = `${folderPath}/${album.name}.json`;

    try {
      // Try to read and update the metadata file
      const metadataStream = await minioClient.getObject(
        config.minio.bucketName,
        metadataPath
      );
      let metadata = "";
      for await (const chunk of metadataStream) {
        metadata += chunk.toString();
      }

      const metadataJson = JSON.parse(metadata);

      // Remove the object from the media array using sourceImage field
      const originalLength = metadataJson.media.length;
      metadataJson.media = metadataJson.media.filter(
        (item) => item.sourceImage !== objectName
      );

      // Update lastUpdated timestamp
      metadataJson.lastUpdated = new Date().toISOString();

      // Only update if we actually removed something
      if (metadataJson.media.length < originalLength) {
        const updatedMetadata = Buffer.from(
          JSON.stringify(metadataJson, null, 2)
        );
        await minioClient.putObject(
          config.minio.bucketName,
          metadataPath,
          updatedMetadata,
          updatedMetadata.length,
          {
            "Content-Type": "application/json",
          }
        );
      } else {
        //debugUpload(`[albums.js] Object ${objectName} not found in metadata, skipping metadata update`);
      }
    } catch (metadataError) {
      // If metadata file doesn't exist or can't be read, log it but don't fail the deletion
      //debugUpload(`[albums.js] Metadata update failed (non-critical): ${metadataError.message}`);
    }

    // Delete the corresponding WebP thumbnail if it exists
    const thumbName = objectName.replace(/\.avif$/i, '.webp');
    const thumbPath = `${folderPath}/thumbs/${thumbName}`;
    minioClient.removeObject(config.minio.bucketName, thumbPath).catch(() => {});

    // Recount the album rather than decrementing, so the counter self-heals
    recountAlbum(album.name).catch(() => {});

    res.status(200).json({
      success: true,
      message: `Object ${objectName} deleted from ${config.minio.bucketName}`,
      data: {
        deletedObject: objectName,
        objectPath: objectPath,
        metadataUpdated: true,
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Failed to delete object. " + error.message,
    });
  }
};

// PUT /buckets/:bucketName/objects - Update photo metadata in the album JSON file
const updatePhotoMetadata = (minioClient) => async (req, res) => {
  debugAlbum(`Update photo metadata request received: ${JSON.stringify(req.params)} with body: ${JSON.stringify(req.body)}`
  );
  try {
    const { objectName } = req.params;
    const { metadata } = req.body;

    if (!req.params.folderPath || !objectName || !metadata) {
      return res.status(400).json({
        success: false,
        message: "folderPath, objectName, and metadata are required.",
      });
    }

    // :folderPath is the album name, or a storage folder ("2023/rio") when the SPA
    // derived it from a sourceImage; the name is its last segment either way. The
    // real folder always comes from the album row, never from the client.
    const album = await database.getAlbumByName(albumNameOf(req.params.folderPath));
    if (!album) {
      return res.status(404).json({ success: false, message: "Album not found." });
    }
    const folderPath = albumFolder(album);

    debugAlbum(
      `Updating metadata for ${folderPath}/${objectName} with data: ${JSON.stringify(
        metadata
      )}`
    );

    // If coordinates are provided, attempt to find address (non-blocking)
    if (metadata.coordinates) {
      await getAddressFromCoordinates(metadata.coordinates)
        .then((address) => {
          metadata.location = address;
          debugAlbum(`[albums.js (379)] METADATA ${JSON.stringify(metadata)}`);
        })
        .catch((err) => {
          debugAlbum(`Error finding address: ${err}`);
        });
    }

    // Construct the metadata file path
    const metadataPath = `${folderPath}/${album.name}.json`;

    try {
      // Read the current metadata file
      const metadataStream = await minioClient.getObject(
        config.minio.bucketName,
        metadataPath
      );
      let currentMetadata = "";
      for await (const chunk of metadataStream) {
        currentMetadata += chunk.toString();
      }

      const metadataJson = JSON.parse(currentMetadata);

      // Find and update the specific photo's metadata. The album JSON can hold
      // duplicate entries for one sourceImage; the SPA lookup keeps the last one
      // while findIndex would hit the first, so the edit looked unsaved.
      const sourceImage = `${folderPath}/${objectName}`;
      const photoIndex = metadataJson.media.findIndex(
        (item) => item.sourceImage === sourceImage
      );

      if (photoIndex === -1) {
        return res.status(404).json({
          success: false,
          message: "Photo not found in metadata.",
        });
      } else {
        debugAlbum(
          `[albums.js (409)] METADATA JSON ${JSON.stringify(metadata)}`
        );
        // Update the metadata for this photo
        const updated = {
          ...metadataJson.media[photoIndex],
          ...metadata,
        };
        // Replace the first match in place and drop any duplicates of it.
        metadataJson.media = metadataJson.media.flatMap((item, i) =>
          item.sourceImage !== sourceImage ? [item] : i === photoIndex ? [updated] : []
        );
        debugAlbum(
          `[albums.js (414)] METADATA CHANGED TO >> ${JSON.stringify(
            metadataJson.media[photoIndex]
          )}`
        );
      }

      // Update the lastUpdated timestamp
      metadataJson.lastUpdated = new Date().toISOString();

      // Write the updated metadata back to MinIO
      const updatedMetadataContent = Buffer.from(
        JSON.stringify(metadataJson, null, 2)
      );
      await minioClient.putObject(
        config.minio.bucketName,
        metadataPath,
        updatedMetadataContent,
        updatedMetadataContent.length,
        {
          "Content-Type": "application/json",
        }
      );

      res.status(200).json({
        success: true,
        message: "Photo metadata updated successfully.",
        data: {
          updatedPhoto: objectName,
          metadataPath: metadataPath,
        },
      });
    } catch (metadataError) {
      debugAlbum(`Error updating metadata: ${metadataError.message}`);
      return res.status(500).json({
        success: false,
        message: "Failed to update metadata file.",
        error: metadataError.message,
      });
    }
  } catch (error) {
    debugAlbum(`Update metadata error: ${error.message}`);
    res.status(500).json({
      success: false,
      error: "Failed to update photo metadata. " + error.message,
    });
  }
};

// PUT /album/:currentName - Update an album (rename and/or edit metadata) (Admin only)
const renameAlbum = (minioClient) => async (req, res) => {
  try {
    const { currentName } = req.params;
    const { newName, description, month, year, cover, isPrivate } = req.body;

    // Check if album exists
    const album = await database.getAlbumByName(currentName);
    if (!album) {
      return res.status(404).json({
        success: false,
        error: "Album not found",
      });
    }

    // Normalize editable fields; fall back to existing values for anything not sent.
    const cleanNewName =
      typeof newName === "string" && newName.trim() ? newName.trim() : currentName;
    const isRename = cleanNewName !== currentName;
    // Same rule as createAlbum: the name is one path segment.
    if (isRename && cleanNewName.includes("/")) {
      return res.status(400).json({
        success: false,
        error: "Invalid album name",
      });
    }
    const normalizeInt = (value) => {
      if (value === undefined || value === null || value === "") return null;
      const n = parseInt(value, 10);
      return Number.isNaN(n) ? null : n;
    };
    const nextDescription = description !== undefined ? description : album.description;
    const nextMonth = month !== undefined ? normalizeInt(month) : album.month;
    const nextYear = year !== undefined ? normalizeInt(year) : album.year;
    // Cover is stored as a bare thumbnail filename (see Album Cover docs) — a
    // manual pick here overwrites unconditionally, unlike the upload-time
    // auto-cover which only fires while the column is still empty.
    const nextCover =
      cover !== undefined
        ? String(cover).trim().split("/").pop().replace(/\.avif$/i, ".webp") || null
        : undefined;
    const nextIsPrivate = isPrivate !== undefined ? !!isPrivate : undefined;

    if (!isRename) {
      // Metadata-only update — no storage movement required.
      const updateResult = await database.updateAlbumDescription(album.id, {
        description: nextDescription,
        month: nextMonth,
        year: nextYear,
        cover: nextCover,
        isPrivate: nextIsPrivate,
      });
      if (!updateResult) {
        return res.status(500).json({
          success: false,
          error: "Failed to update album in database",
        });
      }
      return res.status(200).json({
        success: true,
        message: `Album '${currentName}' updated successfully`,
        data: {
          name: currentName,
          description: nextDescription,
          month: nextMonth,
          year: nextYear,
          cover: nextCover,
          isPrivate: nextIsPrivate,
        },
      });
    }

    // A rename keeps the album in its year folder: only the last segment changes.
    // Albums still on a flat path ("<name>") have no year folder to keep.
    const oldFolder = albumFolder(album);
    const yearDir = oldFolder.endsWith(`/${album.name}`)
      ? oldFolder.slice(0, -album.name.length)
      : "";
    const newNormalizedPath = `${yearDir}${cleanNewName}/`;

    // Check if new name already exists
    const existingAlbum = await database.getAlbumByName(cleanNewName);
    if (existingAlbum) {
      return res.status(409).json({
        success: false,
        error: "Album with this name already exists",
      });
    }

    // Check if new path already exists in MinIO
    const existingObjects = [];
    const stream = minioClient.listObjectsV2(
      config.minio.bucketName,
      newNormalizedPath,
      false
    );
    for await (const obj of stream) {
      existingObjects.push(obj);
      break; // We only need to check if any object exists with this prefix
    }

    if (existingObjects.length > 0) {
      return res.status(409).json({
        success: false,
        error: "Album path already exists in storage",
      });
    }

    const oldPath = `${oldFolder}/`;
    const oldMetadataPath = `${oldPath}${album.name}.json`;
    const newMetadataPath = `${newNormalizedPath}${cleanNewName}.json`;

    // Start transaction-like operation for MinIO
    try {
      // 1. Read current metadata
      const metadataStream = await minioClient.getObject(
        config.minio.bucketName,
        oldMetadataPath
      );
      let metadata = "";
      for await (const chunk of metadataStream) {
        metadata += chunk.toString();
      }
      const metadataJson = JSON.parse(metadata);

      // 2. Update metadata with new album name
      metadataJson.album.name = cleanNewName;
      metadataJson.lastUpdated = new Date().toISOString();

      // 3. Update media paths in metadata (sourceImage fields)
      metadataJson.media = metadataJson.media.map((item) => ({
        ...item,
        sourceImage: item.sourceImage.replace(oldPath, newNormalizedPath),
      }));

      // 4. List all objects in the old album path
      const objectsToMove = [];
      const listStream = minioClient.listObjectsV2(
        config.minio.bucketName,
        oldPath,
        true
      );
      for await (const obj of listStream) {
        objectsToMove.push(obj);
      }

      // 5. Copy all objects to new path (EXCLUDING the old metadata file)
      for (const obj of objectsToMove) {
        // Skip the old metadata JSON file - we'll create a new one with updated content
        if (obj.name === oldMetadataPath) {
          continue;
        }

        const newKey = obj.name.replace(oldPath, newNormalizedPath);

        // Copy object
        await minioClient.copyObject(
          config.minio.bucketName,
          newKey,
          `${config.minio.bucketName}/${obj.name}`
        );
      }

      // 6. Put updated metadata at new location
      const updatedMetadataContent = Buffer.from(
        JSON.stringify(metadataJson, null, 2)
      );
      await minioClient.putObject(
        config.minio.bucketName,
        newMetadataPath,
        updatedMetadataContent,
        updatedMetadataContent.length,
        {
          "Content-Type": "application/json",
          "X-Amz-Meta-Type": "album-metadata",
        }
      );

      // 7. Update database (carry over any edited metadata)
      const updateResult = await database.updateAlbumDescription(album.id, {
        name: cleanNewName,
        path: newNormalizedPath,
        description: nextDescription,
        month: nextMonth,
        year: nextYear,
        cover: nextCover,
        isPrivate: nextIsPrivate,
      });

      if (!updateResult) {
        throw new Error("Failed to update album in database");
      }

      // 8. Delete old objects (only after successful copy and DB update)
      for (const obj of objectsToMove) {
        await minioClient.removeObject(config.minio.bucketName, obj.name);
      }

      res.status(200).json({
        success: true,
        message: `Album '${currentName}' renamed to '${cleanNewName}' successfully`,
        data: {
          oldName: currentName,
          newName: cleanNewName,
          oldPath: oldPath,
          newPath: newNormalizedPath,
          objectsMoved: objectsToMove.length,
        },
      });
    } catch (minioError) {
      debugAlbum(
        "MinIO operation failed during rename:",
        minioError.message
      );
      // Note: In a production system, you might want to implement rollback logic here
      // For now, we'll return the error and let the admin handle cleanup if needed
      res.status(500).json({
        success: false,
        error: `Storage operation failed: ${minioError.message}`,
      });
    }
  } catch (error) {
    debugAlbum("Rename album error:", error.message);
    res.status(500).json({
      success: false,
      error: error.message,
    });
  }
};

// Consolidate the module.exports into a single export
module.exports = (minioClient, { publicMinioClient = null } = {}) => {
  router.get("/albums", authenticateOptional, getAlbums(minioClient, publicMinioClient));
  router.get("/album/:name", authenticateOptional, getPhotos(minioClient, publicMinioClient));
  router.get("/objects/:name", authenticateOptional, getPhotos(minioClient, publicMinioClient));
  router.get("/albums/:name/object/:object", authenticateOptional, getObject(minioClient));
  router.delete(
    "/buckets/:bucketName/folders",
    authenticateToken,
    requireRole("admin"),
    deleteAlbumFolder(minioClient),
  );
  router.post(
    "/album/:folderPath",
    authenticateToken,
    requireRole("admin"),
    createAlbum(minioClient)
  );
  router.put(
    "/album/:currentName",
    authenticateToken,
    requireRole("admin"),
    renameAlbum(minioClient)
  );
  router.delete(
    "/objects/:folderPath/:objectName",
    authenticateToken,
    requireRole("admin"),
    deleteObjects(minioClient)
  );
  router.put(
    "/objects/:folderPath/:objectName",
    authenticateToken,
    requireRole("admin"),
    updatePhotoMetadata(minioClient)
  );

  return router;
};

// Helper: counts objects under a given prefix (album path) in MinIO
function countObjectsInPath(minioClient, bucket, prefix) {
  return new Promise((resolve, reject) => {
    let count = 0;
    const stream = minioClient.listObjectsV2(bucket, prefix, true);

    stream.on("data", () => {
      count++;
    });

    stream.on("end", () => {
      resolve(count);
    });

    stream.on("error", (err) => {
      reject(err);
    });
  });
}
