use crate::types::FileInfo;
use serde_json::Value;
use std::path::Path;
use std::time::Duration;

// EXIF via bundled exiftool, falling back to PATH.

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
    let bin = exiftool_path(resource_dir);
    let out = crate::proc::run_str(
        Path::new(&bin),
        &["-j", "-n", "-DateTimeOriginal", "-GPSLatitude", "-GPSLongitude", "-Artist", "-Album", &f.path],
        Duration::from_secs(10),
        4 * 1024 * 1024,
    )?;
    let value: Value = serde_json::from_str(&out).ok()?;
    match value {
        Value::Array(arr) => arr.into_iter().next().filter(|v| v.is_object()),
        _ => None,
    }
}

pub fn exiftool_available(resource_dir: &Path) -> bool {
    let bin = exiftool_path(resource_dir);
    let p = Path::new(&bin);
    if p.is_absolute() {
        return p.exists();
    }
    // PATH lookup without spawning a process
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(&bin).is_file()))
        .unwrap_or(false)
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

    #[test]
    fn audio_group_names() {
        let ex = json!({ "Artist": "A", "Album": "B" });
        assert_eq!(audio_group(Some(&ex), "artist-album"), "A/B");
        assert_eq!(audio_group(Some(&serde_json::json!({})), "album"), "Unknown album");
    }
}
