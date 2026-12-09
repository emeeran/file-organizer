Place exiftool binaries here (see https://exiftool.org):

  win/exiftool.exe   — Windows build
  pl/exiftool        — macOS/Linux build

exiftool is optional. Photo and video dates/GPS (JPEG, HEIC, TIFF/RAW,
PNG, WebP, MP4, MOV) are parsed natively by the app. exiftool is only a
fallback for files the native parser can't read and for audio tags
(artist/album). The app prefers these bundled binaries and falls back to
an `exiftool` found on PATH; without either, those files group under
"No EXIF" / "No tags" instead of failing (PRD FR-7.4).

exiftool is Artistic-licensed; redistribution is permitted with
attribution — keep the upstream README alongside the binaries.
