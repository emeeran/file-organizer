Place exiftool binaries here (see https://exiftool.org):

  win/exiftool.exe   — Windows build
  pl/exiftool        — macOS/Linux build

The app prefers these bundled binaries and falls back to an `exiftool`
found on PATH. Without either, photo/audio organizing groups files
under "No EXIF" instead of failing (PRD FR-7.4).

exiftool is Artistic-licensed; redistribution is permitted with
attribution — keep the upstream README alongside the binaries.
