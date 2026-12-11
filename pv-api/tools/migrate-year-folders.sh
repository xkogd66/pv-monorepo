#!/usr/bin/env bash
# Move flat albums ("<name>/") into year folders ("<year>/<name>/") in MinIO.
#
# COPY ONLY. This script never deletes anything and never touches MariaDB. For every
# album it copies the objects, rewrites the album JSON, verifies the copy, and then
# WRITES (does not run) the UPDATE that points albums.path at the new folder. You review
# and apply that SQL yourself, and delete the old prefixes yourself, much later.
#
# Input: a tab-separated export of the albums table, one row per album:
#   mariadb -u root -p -N -B photovault \
#     -e "SELECT name, IFNULL(year,'-'), path FROM albums ORDER BY name" > albums.tsv
# (A '-' for a missing year, not an empty field: bash's read collapses empty tab-separated
# fields and would shift the columns.)
#
# Usage:
#   migrate-year-folders.sh albums.tsv                    # dry run: print the plan
#   migrate-year-folders.sh albums.tsv --only "rio 23"    # dry run for one album
#   migrate-year-folders.sh albums.tsv --only "rio 23" --apply
#   migrate-year-folders.sh albums.tsv --apply            # everything
#
# Env: MC_ALIAS (default mjr), BUCKET (default photovault), OUT (default ./migration-out)
#
# Per album, with --apply:
#   1. mc mirror <name>/ -> <year>/<name>/ (everything except *.json; additive)
#   2. album JSON copied from the SOURCE with every sourceImage "<name>/..." rewritten
#      to "<year>/<name>/..." (regenerated from the source each run, so re-running is safe)
#   3. verify: same object count, same non-JSON object count and bytes, same media[] length
#   4. only if all of that matches, append the UPDATE to $OUT/update-paths.sql and the old
#      prefix to $OUT/delete-later.txt; otherwise the album goes to $OUT/failed.txt
#
# Safe to re-run: albums whose path is no longer "<name>/" are skipped. Run it once more
# right before applying the SQL, so anything uploaded in between is copied too.
# Albums without a valid 4-digit year go to "undated/".

set -uo pipefail

ALIAS="${MC_ALIAS:-mjr}"
BUCKET="${BUCKET:-photovault}"
OUT="${OUT:-./migration-out}"
APPLY=0
ONLY=""
INPUT=""

usage() { sed -n '2,/^set -uo/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --only) ONLY="${2:-}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) INPUT="$1" ;;
  esac
  shift
done

[ -f "$INPUT" ] || { echo "error: input TSV not found (see --help)" >&2; exit 2; }
command -v mc >/dev/null || { echo "error: mc not found" >&2; exit 2; }
command -v jq >/dev/null || { echo "error: jq not found" >&2; exit 2; }

dest_dir() {
  if [[ "$1" =~ ^[0-9]{4}$ ]] && [ "$1" -ge 1000 ]; then echo "$1"; else echo "undated"; fi
}

# "<all objects> <non-json objects> <non-json bytes>" under a prefix (with trailing slash)
stats() {
  mc ls --recursive --json "$ALIAS/$BUCKET/$1" 2>/dev/null | jq -s -r '
    [.[] | select(.type == "file")] as $f
    | ($f | map(select(.key | endswith(".json") | not))) as $m
    | "\($f | length) \($m | length) \($m | map(.size) | add // 0)"'
}

q="'"
esc() { printf '%s' "${1//$q/$q$q}"; }

# A year folder must not collide with an existing album name ("2024" as an album).
while IFS=$'\t' read -r name year path; do
  dd="$(dest_dir "$year")"
  if cut -f1 "$INPUT" | grep -Fxq -- "$dd"; then
    echo "error: an album is named '$dd', which would collide with its year folder" >&2
    exit 2
  fi
done < "$INPUT"

mkdir -p "$OUT"
if [ "$APPLY" = 1 ]; then
  : > "$OUT/update-paths.sql"; : > "$OUT/delete-later.txt"; : > "$OUT/failed.txt"; : > "$OUT/mirror.log"
fi

planned=0; done_n=0; failed_n=0; skipped_n=0

while IFS=$'\t' read -r name year path; do
  [ -n "$name" ] || continue
  if [ -n "$ONLY" ] && [ "$name" != "$ONLY" ]; then continue; fi

  if [ "$path" != "$name/" ]; then
    echo "skip   $name (path is '$path', not a flat '$name/')"; skipped_n=$((skipped_n + 1)); continue
  fi

  dest="$(dest_dir "$year")/$name"
  read -r sn snj ssz <<< "$(stats "$name/")"
  if [ "${sn:-0}" = 0 ]; then
    echo "skip   $name (nothing in storage)"; skipped_n=$((skipped_n + 1)); continue
  fi

  echo "plan   $name -> $dest   ($sn objects; $snj media files, $ssz bytes)"
  planned=$((planned + 1))
  [ "$APPLY" = 1 ] || continue

  fail() { echo "FAILED $name: $1" >&2; printf '%s\t%s\n' "$name" "$1" >> "$OUT/failed.txt"; failed_n=$((failed_n + 1)); }

  # 1. copy everything except the JSON (additive; never deletes)
  if ! mc mirror --exclude "*.json" "$ALIAS/$BUCKET/$name/" "$ALIAS/$BUCKET/$dest/" >> "$OUT/mirror.log" 2>&1; then
    fail "mc mirror reported an error (see mirror.log)"; continue
  fi

  # 2. album JSON: rewrite sourceImage from the source copy
  src_json="$ALIAS/$BUCKET/$name/$name.json"
  dst_json="$ALIAS/$BUCKET/$dest/$name.json"
  media_src=-1; media_dst=-1
  if mc stat "$src_json" >/dev/null 2>&1; then
    tmp="$(mktemp)"
    if ! mc cat "$src_json" | jq --arg old "$name/" --arg new "$dest/" '
        .media |= map(
          if ((.sourceImage // "") | startswith($old))
          then .sourceImage = $new + (.sourceImage[($old | length):])
          else . end)' > "$tmp" || [ ! -s "$tmp" ]; then
      rm -f "$tmp"; fail "could not rewrite the album JSON"; continue
    fi
    media_src="$(mc cat "$src_json" | jq '.media | length')"
    if ! mc cp "$tmp" "$dst_json" >> "$OUT/mirror.log" 2>&1; then
      rm -f "$tmp"; fail "could not write the new album JSON"; continue
    fi
    rm -f "$tmp"
    media_dst="$(mc cat "$dst_json" | jq '.media | length')"
  else
    echo "warn   $name has no $name.json; copied files only"
  fi

  # 3. verify
  read -r dn dnj dsz <<< "$(stats "$dest/")"
  if [ "$dnj" != "$snj" ] || [ "$dsz" != "$ssz" ]; then
    fail "media mismatch: source $snj files / $ssz bytes, copy $dnj files / $dsz bytes"; continue
  fi
  if [ "$dn" != "$sn" ]; then
    fail "object count mismatch: source $sn, copy $dn"; continue
  fi
  if [ "$media_src" != "$media_dst" ]; then
    fail "media[] length mismatch: source $media_src, copy $media_dst"; continue
  fi

  # 4. record only verified albums
  printf "UPDATE albums SET path = '%s/' WHERE name = '%s' AND path = '%s/';\n" \
    "$(esc "$dest")" "$(esc "$name")" "$(esc "$name")" >> "$OUT/update-paths.sql"
  printf '%s/%s/\n' "$ALIAS/$BUCKET" "$name" >> "$OUT/delete-later.txt"
  echo "ok     $name -> $dest"
  done_n=$((done_n + 1))
done < "$INPUT"

echo
if [ "$APPLY" = 1 ]; then
  echo "copied and verified: $done_n   failed: $failed_n   skipped: $skipped_n"
  echo "  SQL to review and run:   $OUT/update-paths.sql"
  echo "  failures:                $OUT/failed.txt"
  echo "  old prefixes (do NOT delete until the app has run on the new paths): $OUT/delete-later.txt"
else
  echo "dry run: $planned album(s) would be copied, $skipped_n skipped. Nothing was changed."
fi
[ "$failed_n" = 0 ]
