use crate::types::FileInfo;
use chrono::{DateTime, FixedOffset, Local, NaiveDateTime};
use nom_exif::{ExifTag, Metadata, TrackInfoTag};
use serde_json::{Map, Value};
use std::path::Path;
use std::time::Duration;

// Photo/video metadata is parsed natively (nom-exif); exiftool is an optional
// fallback for formats the native parser can't read and for audio tags.
// Both paths produce the same normalized shape:
//   DateTimeOriginal "YYYY:MM:DD HH:MM:SS" (local wall-clock time of capture),
//   GPSLatitude / GPSLongitude signed decimal degrees, Make, Model, Artist, Album.

/// Extensions tried with the native parser before falling back to exiftool.
pub const NATIVE_EXTS: &[&str] = &[
    "jpg", "jpeg", "jpe", "heic", "heif", "avif", "tif", "tiff", "png", "webp",
    "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf",
    "mov", "mp4", "m4v", "3gp",
];

pub fn exiftool_path(resource_dir: &Path) -> String {
    let bin = if cfg!(windows) { "exiftool.exe" } else { "exiftool" };
    let dir = if cfg!(windows) { "win" } else { "pl" };
    let bundled = resource_dir.join("resources").join("exiftool").join(dir).join(bin);
    if bundled.exists() {
        bundled.to_string_lossy().into_owned()
    } else {
        bin.to_string()
    }
}

pub fn read_exif(resource_dir: &Path, f: &FileInfo) -> Option<Value> {
    if f.is_dir {
        return None;
    }
    let native = if NATIVE_EXTS.contains(&f.ext.as_str()) {
        read_native(Path::new(&f.path))
    } else {
        None
    };
    if native.as_ref().is_some_and(has_date_or_gps) {
        return native;
    }
    // native parse failed or found nothing useful: exiftool may read more (XMP, odd RAWs)
    match read_exiftool(resource_dir, f) {
        Some(v) if native.is_none() || has_date_or_gps(&v) => Some(v),
        _ => native,
    }
}

fn has_date_or_gps(v: &Value) -> bool {
    v.get("DateTimeOriginal").is_some() || v.get("GPSLatitude").is_some()
}

/// Native read: EXIF for images, container metadata for video. `None` when the
/// file can't be parsed at all.
pub fn read_native(path: &Path) -> Option<Value> {
    let mut out = Map::new();
    match nom_exif::read_metadata(path).ok()? {
        Metadata::Exif(ex) => {
            let date = [ExifTag::DateTimeOriginal, ExifTag::CreateDate]
                .iter()
                .find_map(|t| ex.get(*t).and_then(|v| v.as_datetime()))
                .map(|d| d.into_naive());
            if let Some(d) = date {
                out.insert("DateTimeOriginal".into(), Value::String(fmt_exif(d)));
            }
            if let Some(g) = ex.gps_info() {
                insert_gps(&mut out, g.latitude_decimal(), g.longitude_decimal());
            }
            for (tag, key) in [(ExifTag::Make, "Make"), (ExifTag::Model, "Model")] {
                if let Some(s) = ex.get(tag).and_then(|v| v.as_str()) {
                    insert_text(&mut out, key, s);
                }
            }
        }
        Metadata::Track(tr) => {
            let created = tr.get(TrackInfoTag::CreateDate).and_then(|v| match v {
                nom_exif::EntryValue::DateTime(d) => Some(video_local_time(*d)),
                nom_exif::EntryValue::NaiveDateTime(d) => Some(*d),
                _ => None,
            });
            if let Some(d) = created {
                out.insert("DateTimeOriginal".into(), Value::String(fmt_exif(d)));
            }
            if let Some(g) = tr.gps_info() {
                insert_gps(&mut out, g.latitude_decimal(), g.longitude_decimal());
            }
            for (tag, key) in [(TrackInfoTag::Make, "Make"), (TrackInfoTag::Model, "Model")] {
                if let Some(s) = tr.get(tag).and_then(|v| v.as_str()) {
                    insert_text(&mut out, key, s);
                }
            }
        }
    }
    Some(normalize(Value::Object(out)))
}

/// Video containers store UTC (mvhd) or an offset-aware date (Apple
/// creationdate). Offset-aware → wall-clock time where it was shot;
/// UTC → this machine's local time, matching exiftool's QuickTimeUTC.
pub fn video_local_time(d: DateTime<FixedOffset>) -> NaiveDateTime {
    if d.offset().local_minus_utc() != 0 {
        d.naive_local()
    } else {
        d.with_timezone(&Local).naive_local()
    }
}

fn fmt_exif(d: NaiveDateTime) -> String {
    d.format("%Y:%m:%d %H:%M:%S").to_string()
}

fn insert_gps(out: &mut Map<String, Value>, lat: Option<f64>, lon: Option<f64>) {
    if let (Some(lat), Some(lon)) = (lat, lon) {
        out.insert("GPSLatitude".into(), Value::from(lat));
        out.insert("GPSLongitude".into(), Value::from(lon));
    }
}

fn insert_text(out: &mut Map<String, Value>, key: &str, s: &str) {
    let s = s.trim_matches(|c: char| c.is_whitespace() || c == '\0');
    if !s.is_empty() {
        out.insert(key.into(), Value::String(s.to_string()));
    }
}

fn read_exiftool(resource_dir: &Path, f: &FileInfo) -> Option<Value> {
    let bin = exiftool_path(resource_dir);
    let out = crate::proc::run_str(
        Path::new(&bin),
        &[
            "-j", "-n", "-api", "QuickTimeUTC",
            "-DateTimeOriginal", "-CreationDate", "-CreateDate", "-GPSLatitude", "-GPSLongitude",
            "-Make", "-Model", "-Artist", "-Album", &f.path,
        ],
        Duration::from_secs(10),
        4 * 1024 * 1024,
    )?;
    let value: Value = serde_json::from_str(&out).ok()?;
    match value {
        Value::Array(arr) => arr.into_iter().next().filter(|v| v.is_object()).map(normalize),
        _ => None,
    }
}

/// Valid "YYYY:MM:DD HH:MM:SS" prefix of an EXIF date, or None for blanks,
/// placeholder zeros ("0000:00:00 …") and the 1904 QuickTime epoch.
fn valid_exif_date(s: &str) -> Option<String> {
    let head: String = s.trim().chars().take(19).collect();
    let d = NaiveDateTime::parse_from_str(&head, "%Y:%m:%d %H:%M:%S").ok()?;
    (d.format("%Y").to_string().parse::<i32>().ok()? > 1904).then_some(head)
}

/// Shared cleanup for native and exiftool output: CreationDate/CreateDate fill in a missing
/// DateTimeOriginal, invalid dates are dropped, and 0,0 / out-of-range GPS is dropped.
pub fn normalize(v: Value) -> Value {
    let Value::Object(mut m) = v else { return v };
    // CreationDate: Apple's offset-aware video date (exiftool name), wall-clock time
    let date = ["DateTimeOriginal", "CreationDate", "CreateDate"]
        .iter()
        .find_map(|k| m.get(*k).and_then(|v| v.as_str()).and_then(valid_exif_date));
    m.remove("CreationDate");
    m.remove("CreateDate");
    match date {
        Some(d) => m.insert("DateTimeOriginal".into(), Value::String(d)),
        None => m.remove("DateTimeOriginal"),
    };
    let lat = m.get("GPSLatitude").and_then(|v| v.as_f64());
    let lon = m.get("GPSLongitude").and_then(|v| v.as_f64());
    let gps_ok = matches!((lat, lon), (Some(a), Some(b))
        if a.abs() <= 90.0 && b.abs() <= 180.0 && !(a == 0.0 && b == 0.0));
    if !gps_ok {
        m.remove("GPSLatitude");
        m.remove("GPSLongitude");
    }
    Value::Object(m)
}

// shortcut: nearest-city country lookup (~40 cities) instead of polygon data —
// fine for photo organization; swap in a full city DB for "city" mode publicly.
const CITIES: &[(&str, &str, f64, f64)] = &[
    ("New York", "United States", 40.71, -74.01), ("Los Angeles", "United States", 34.05, -118.24),
    ("Chicago", "United States", 41.88, -87.63), ("Toronto", "Canada", 43.65, -79.38),
    ("Mexico City", "Mexico", 19.43, -99.13), ("Sao Paulo", "Brazil", -23.55, -46.63),
    ("Buenos Aires", "Argentina", -34.60, -58.38), ("Lima", "Peru", -12.05, -77.04),
    ("London", "United Kingdom", 51.51, -0.13), ("Paris", "France", 48.86, 2.35),
    ("Berlin", "Germany", 52.52, 13.41), ("Madrid", "Spain", 40.42, -3.70),
    ("Rome", "Italy", 41.90, 12.50), ("Amsterdam", "Netherlands", 52.37, 4.90),
    ("Vienna", "Austria", 48.21, 16.37), ("Prague", "Czechia", 50.08, 14.44),
    ("Warsaw", "Poland", 52.23, 21.01), ("Kyiv", "Ukraine", 50.45, 30.52),
    ("Stockholm", "Sweden", 59.33, 18.07), ("Oslo", "Norway", 59.91, 10.75),
    ("Copenhagen", "Denmark", 55.68, 12.57), ("Helsinki", "Finland", 60.17, 24.94),
    ("Lisbon", "Portugal", 38.72, -9.14), ("Dublin", "Ireland", 53.35, -6.26),
    ("Athens", "Greece", 37.98, 23.73), ("Istanbul", "Turkey", 41.01, 28.98),
    ("Moscow", "Russia", 55.76, 37.62), ("Cairo", "Egypt", 30.04, 31.24),
    ("Lagos", "Nigeria", 6.52, 3.38), ("Nairobi", "Kenya", -1.29, 36.82),
    ("Johannesburg", "South Africa", -26.20, 28.05), ("Casablanca", "Morocco", 33.57, -7.59),
    ("Dubai", "UAE", 25.20, 55.27), ("Tel Aviv", "Israel", 32.09, 34.78),
    ("Mumbai", "India", 19.08, 72.88), ("Delhi", "India", 28.61, 77.21),
    ("Bangkok", "Thailand", 13.76, 100.50), ("Singapore", "Singapore", 1.35, 103.82),
    ("Jakarta", "Indonesia", -6.21, 106.85), ("Hong Kong", "Hong Kong", 22.32, 114.17),
    ("Shanghai", "China", 31.23, 121.47), ("Beijing", "China", 39.90, 116.41),
    ("Seoul", "South Korea", 37.57, 126.98), ("Tokyo", "Japan", 35.68, 139.69),
    ("Manila", "Philippines", 14.60, 120.98), ("Sydney", "Australia", -33.87, 151.21),
    ("Melbourne", "Australia", -37.81, 144.96), ("Auckland", "New Zealand", -36.85, 174.76),
];

fn haversine(lat1: f64, lon1: f64, lat2: f64, lon2: f64) -> f64 {
    let r = 6371.0;
    let rad = std::f64::consts::PI / 180.0;
    let dlat = (lat2 - lat1) * rad;
    let dlon = (lon2 - lon1) * rad;
    let a = (dlat / 2.0).sin().powi(2) + (lat1 * rad).cos() * (lat2 * rad).cos() * (dlon / 2.0).sin().powi(2);
    2.0 * r * a.sqrt().asin()
}

pub fn nearest_city(lat: f64, lon: f64) -> Option<(&'static str, &'static str)> {
    CITIES.iter()
        .map(|(city, country, clat, clon)| (*city, *country, haversine(lat, lon, *clat, *clon)))
        .min_by(|a, b| a.2.partial_cmp(&b.2).unwrap_or(std::cmp::Ordering::Equal))
        .map(|(city, country, _)| (city, country))
}

fn str_field<'a>(ex: &'a Value, key: &str) -> &'a str {
    ex.get(key).and_then(|v| v.as_str()).unwrap_or("")
}

pub fn photo_group(ex: Option<&Value>, mode: &str) -> String {
    let Some(ex) = ex else { return "No EXIF".into() };
    let taken = str_field(ex, "DateTimeOriginal");
    if taken.is_empty() {
        return "No date".into();
    }
    let iso: String = taken.chars().take(10).collect::<String>().replace(':', "-");
    match mode {
        "year" => iso.chars().take(4).collect(),
        "month" => iso.chars().take(7).collect(),
        "date" => iso,
        _ => {
            let lat = ex.get("GPSLatitude").and_then(|v| v.as_f64());
            let lon = ex.get("GPSLongitude").and_then(|v| v.as_f64());
            let near = match (lat, lon) {
                (Some(a), Some(b)) => nearest_city(a, b),
                _ => None,
            };
            match near {
                Some((city, _)) if mode == "city" => city.to_string(),
                Some((_, country)) => country.to_string(),
                None => "No GPS".into(),
            }
        }
    }
}

pub fn audio_group(ex: Option<&Value>, mode: &str) -> String {
    let Some(ex) = ex else { return "No tags".into() };
    let artist = Some(str_field(ex, "Artist").trim()).filter(|s| !s.is_empty()).unwrap_or("Unknown artist");
    let album = Some(str_field(ex, "Album").trim()).filter(|s| !s.is_empty()).unwrap_or("Unknown album");
    match mode {
        "artist" => artist.to_string(),
        "album" => album.to_string(),
        _ => format!("{artist}/{album}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn photo_modes() {
        let ex = json!({ "DateTimeOriginal": "2021:07:04 12:00:00", "GPSLatitude": 48.86, "GPSLongitude": 2.35 });
        assert_eq!(photo_group(Some(&ex), "year"), "2021");
        assert_eq!(photo_group(Some(&ex), "month"), "2021-07");
        assert_eq!(photo_group(Some(&ex), "date"), "2021-07-04");
        assert_eq!(photo_group(Some(&ex), "city"), "Paris");
        assert_eq!(photo_group(None, "year"), "No EXIF");
    }

    fn fixture(name: &str) -> std::path::PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../tests/fixtures/media").join(name)
    }

    #[test]
    fn native_jpeg_date_gps_camera() {
        let v = read_native(&fixture("gps.jpg")).unwrap();
        assert_eq!(v["DateTimeOriginal"], "2021:07:04 10:15:00");
        assert!((v["GPSLatitude"].as_f64().unwrap() - 48.8584).abs() < 1e-4);
        assert!((v["GPSLongitude"].as_f64().unwrap() - 2.2945).abs() < 1e-4);
        assert_eq!(v["Make"], "TestCam");
        assert_eq!(v["Model"], "Model X");
        assert_eq!(photo_group(Some(&v), "city"), "Paris");
    }

    #[test]
    fn native_southern_western_hemisphere_is_negative() {
        let v = read_native(&fixture("south-west.jpg")).unwrap();
        assert!((v["GPSLatitude"].as_f64().unwrap() + 33.8688).abs() < 1e-4);
        assert!((v["GPSLongitude"].as_f64().unwrap() + 70.6693).abs() < 1e-4);
    }

    #[test]
    fn native_drops_placeholder_date_and_null_island() {
        let z = read_native(&fixture("zero-date.jpg")).unwrap();
        assert!(z.get("DateTimeOriginal").is_none());
        assert_eq!(photo_group(Some(&z), "year"), "No date");
        let n = read_native(&fixture("null-island.jpg")).unwrap();
        assert!(n.get("GPSLatitude").is_none());
        assert_eq!(photo_group(Some(&n), "country"), "No GPS");
        let d = read_native(&fixture("date-only.jpg")).unwrap();
        assert_eq!(d["DateTimeOriginal"], "2020:02:29 08:00:00");
    }

    #[test]
    fn native_android_mp4_utc_date_and_xyz_gps() {
        let v = read_native(&fixture("android.mp4")).unwrap();
        let want = video_local_time(DateTime::parse_from_rfc3339("2021-07-04T08:15:00Z").unwrap());
        assert_eq!(v["DateTimeOriginal"], fmt_exif(want));
        assert!((v["GPSLatitude"].as_f64().unwrap() - 48.8584).abs() < 1e-4);
        assert!((v["GPSLongitude"].as_f64().unwrap() - 2.2945).abs() < 1e-4);
    }

    #[test]
    fn native_iphone_mov_prefers_offset_aware_date() {
        let v = read_native(&fixture("iphone.mov")).unwrap();
        assert_eq!(v["DateTimeOriginal"], "2021:07:04 10:15:00");
        assert!((v["GPSLatitude"].as_f64().unwrap() + 33.8688).abs() < 1e-4);
        assert!((v["GPSLongitude"].as_f64().unwrap() + 70.6693).abs() < 1e-4);
        assert_eq!(v["Make"], "Apple");
    }

    #[test]
    fn video_time_keeps_shooting_offset() {
        let d = DateTime::parse_from_rfc3339("2021-07-04T10:15:00+02:00").unwrap();
        assert_eq!(fmt_exif(video_local_time(d)), "2021:07:04 10:15:00");
    }

    #[test]
    fn normalize_exiftool_output() {
        let v = normalize(json!({ "DateTimeOriginal": "0000:00:00 00:00:00", "CreateDate": "2021:07:04 08:15:00", "CreationDate": "2021:07:04 10:15:00+02:00", "GPSLatitude": 0, "GPSLongitude": 0 }));
        assert_eq!(v["DateTimeOriginal"], "2021:07:04 10:15:00");
        assert!(v.get("CreateDate").is_none() && v.get("CreationDate").is_none() && v.get("GPSLatitude").is_none());
        assert!(normalize(json!({ "CreateDate": "1904:01:01 00:00:00" })).get("DateTimeOriginal").is_none());
    }

    #[test]
    fn unreadable_file_is_none() {
        assert!(read_native(&fixture("no-exif.png")).map_or(true, |v| !has_date_or_gps(&v)));
    }

    #[test]
    fn audio_group_names() {
        let ex = json!({ "Artist": "A", "Album": "B" });
        assert_eq!(audio_group(Some(&ex), "artist-album"), "A/B");
        assert_eq!(audio_group(Some(&serde_json::json!({})), "album"), "Unknown album");
    }
}
