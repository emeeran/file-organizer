"""Builds the metadata fixtures in tests/fixtures/media. Run: python3 make-media-fixtures.py

JPEG/PNG fixtures need Pillow; the video fixtures are hand-built (stdlib only):

android.mp4 — mvhd creation time (UTC) + udta/©xyz location, like Android phones.
iphone.mov  — mvhd (UTC) + meta/keys/ilst with com.apple.quicktime.creationdate
              (offset-aware) and location.ISO6709, like iPhones.
"""
import struct, datetime, pathlib

def box(t, body): return struct.pack(">I", 8 + len(body)) + t + body
def full(t, body, v=0): return box(t, struct.pack(">I", v << 24) + body)
QT_EPOCH = datetime.datetime(1904, 1, 1, tzinfo=datetime.timezone.utc)

def mvhd(utc_iso):
    t = int((datetime.datetime.fromisoformat(utc_iso) - QT_EPOCH).total_seconds())
    return full(b"mvhd", struct.pack(">IIII", t, t, 1000, 40) + b"\0" * 76 + struct.pack(">I", 2))

def ftyp(brand): return box(b"ftyp", brand + struct.pack(">I", 0) + brand)

def xyz(s):
    b = s.encode(); return box(b"\xa9xyz", struct.pack(">HH", len(b), 0x15C7) + b)

def apple_meta(items):
    hdlr = full(b"hdlr", b"\0\0\0\0mdta" + b"\0" * 12 + b"\0")
    keys = full(b"keys", struct.pack(">I", len(items)) + b"".join(
        struct.pack(">I", 8 + len(k)) + b"mdta" + k.encode() for k, _ in items))
    ilst = box(b"ilst", b"".join(
        box(struct.pack(">I", i + 1), box(b"data", struct.pack(">II", 1, 0) + v.encode()))
        for i, (_, v) in enumerate(items)))
    return box(b"meta", hdlr + keys + ilst)

out = pathlib.Path(__file__).parent / "media"
(out / "android.mp4").write_bytes(ftyp(b"mp42") + box(b"moov",
    mvhd("2021-07-04T08:15:00+00:00") + box(b"udta", xyz("+48.8584+002.2945/"))))
(out / "iphone.mov").write_bytes(ftyp(b"qt  ") + box(b"moov",
    mvhd("2021-07-04T08:15:00+00:00") + apple_meta([
        ("com.apple.quicktime.creationdate", "2021-07-04T10:15:00+0200"),
        ("com.apple.quicktime.location.ISO6709", "-33.8688-070.6693+010.000/"),
        ("com.apple.quicktime.make", "Apple"),
    ])))

# ---- images (Pillow) ----
from PIL import Image
from PIL.TiffImagePlugin import IFDRational as R

def dms(v):
    v = abs(v); d = int(v); m = int((v - d) * 60); s = round(((v - d) * 60 - m) * 60 * 1000)
    return (R(d, 1), R(m, 1), R(s, 1000))

def jpeg(name, date=None, gps=None):
    ex = Image.Exif(); ex[0x010F] = "TestCam"; ex[0x0110] = "Model X"
    sub = ex.get_ifd(0x8769)
    if date: sub[0x9003] = date; sub[0x9011] = "+02:00"
    if gps:
        g = ex.get_ifd(0x8825); lat, lon = gps
        g[1] = "N" if lat >= 0 else "S"; g[2] = dms(lat); g[3] = "E" if lon >= 0 else "W"; g[4] = dms(lon)
    Image.new("RGB", (8, 8), (200, 120, 40)).save(out / name, exif=ex, quality=50)

jpeg("gps.jpg", "2021:07:04 10:15:00", (48.8584, 2.2945))
jpeg("south-west.jpg", "2019:12:31 23:59:59", (-33.8688, -70.6693))
jpeg("date-only.jpg", "2020:02:29 08:00:00")
jpeg("zero-date.jpg", "0000:00:00 00:00:00")
jpeg("null-island.jpg", "2022:01:01 00:00:00", (0.0, 0.0))
Image.new("RGB", (8, 8)).save(out / "no-exif.png")
