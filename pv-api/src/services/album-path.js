'use strict';

// An album's *name* is its identity: URLs, DB lookups and everything the SPA sends.
// Its *folder* is where its objects live in MinIO: "<year>/<name>" for new and migrated
// albums, plain "<name>" for albums that predate year folders. The folder is stored in
// albums.path, so code resolves it from the row instead of rebuilding it from the name.
// While every row still has path = "<name>/" this returns the name, so behaviour is
// unchanged until the storage is actually moved.

function albumFolder(album) {
  const folder = String(album.path || '').replace(/^\/+|\/+$/g, '');
  return folder || album.name;
}

// Folder for a brand-new album. No (or an invalid) year goes under "undated", so a key
// never depends on a nullable column.
function newAlbumFolder(name, year) {
  const y = parseInt(year, 10);
  const dir = Number.isInteger(y) && y >= 1000 && y <= 9999 ? String(y) : 'undated';
  return `${dir}/${name}`;
}

module.exports = { albumFolder, newAlbumFolder };
