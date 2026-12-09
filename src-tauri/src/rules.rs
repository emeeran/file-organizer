use crate::types::FileInfo;
use chrono::{Datelike, NaiveDate, NaiveDateTime, TimeZone, Utc};
use regex::{Regex, RegexBuilder};
use serde::{Deserialize, Serialize};
use std::sync::{Arc, OnceLock};

// Full condition matrix. Pure functions, unit-testable without the app.

pub type ContentFn = Arc<dyn Fn(&FileInfo) -> String + Send + Sync>;
pub type TagsFn = Arc<dyn Fn(&FileInfo) -> Vec<String> + Send + Sync>;
pub type ExifFn = Arc<dyn Fn(&FileInfo) -> Option<serde_json::Value> + Send + Sync>;

#[derive(Clone, Default)]
pub struct RuleCtx {
    pub content: Option<ContentFn>,
    pub tags: Option<TagsFn>,
    pub exif: Option<ExifFn>,
    pub now: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Rule {
    pub id: String,
    pub field: String,
    pub condition: String,
    pub value: String,
    pub dest: String,
    pub on: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RulesConfig {
    pub version: i64,
    #[serde(default = "combine_default")]
    pub combine: String,
    #[serde(default)]
    pub dirs_from_rules: bool,
    #[serde(default)]
    pub rules: Vec<Rule>,
}

fn combine_default() -> String {
    "or".into()
}

impl Default for RulesConfig {
    fn default() -> Self {
        Self { version: 1, combine: "or".into(), dirs_from_rules: false, rules: Vec::new() }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MatchDest {
    pub rule_id: String,
    pub dest: String,
}

#[derive(Clone, Debug, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct MatchResult {
    pub matched: Vec<(String, MatchDest)>,
    pub unmatched: Vec<FileInfo>,
}

fn size_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^\s*([\d.]+)\s*([kmgtp]?i?b?)\s*$").unwrap())
}

pub fn parse_size(human: &str) -> Option<f64> {
    let caps = size_re().captures(human.trim())?;
    let n: f64 = caps.get(1)?.as_str().parse().ok()?;
    let unit = caps.get(2).map(|m| m.as_str().to_lowercase()).unwrap_or_default().replace('i', "");
    let mult = match unit.as_str() {
        "" | "b" => 1.0,
        "kb" => 1024.0,
        "mb" => 1024.0 * 1024.0,
        "gb" => 1024.0 * 1024.0 * 1024.0,
        "tb" => 1024f64.powi(4),
        "pb" => 1024f64.powi(5),
        _ => 1.0,
    };
    Some(n * mult)
}

fn split_list(v: &str) -> Vec<String> {
    v.split(',').map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect()
}

fn split_multi(v: &str) -> Vec<String> {
    v.split([',', '|']).map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()).collect()
}

fn str_cond(condition: &str, value: &str, hay: &str) -> bool {
    let needles = split_multi(value);
    match condition {
        "contains" => needles.iter().any(|n| hay.contains(n.as_str())),
        "not-contains" => !needles.iter().any(|n| hay.contains(n.as_str())),
        "starts" => needles.iter().any(|n| hay.starts_with(n.as_str())),
        "ends" => needles.iter().any(|n| hay.ends_with(n.as_str())),
        "is" => needles.iter().any(|n| hay == n),
        "regex" => needles.iter().any(|n| {
            RegexBuilder::new(n).case_insensitive(true).build().map(|re| re.is_match(hay)).unwrap_or(false)
        }),
        _ => false,
    }
}

const DAY_MS: f64 = 86_400_000.0;

fn day_index(ms: f64) -> i64 {
    (ms / DAY_MS).floor() as i64
}

fn date_ms(value: &str) -> Option<f64> {
    let d = NaiveDate::parse_from_str(value, "%Y-%m-%d").ok()?;
    Some(Utc.from_utc_datetime(&d.and_hms_opt(0, 0, 0)?).timestamp_millis() as f64)
}

fn lead_int(v: &str) -> i64 {
    let t = v.trim();
    let mut s = String::new();
    for (i, c) in t.chars().enumerate() {
        if c == '-' && i == 0 {
            s.push(c);
        } else if c.is_ascii_digit() {
            s.push(c);
        } else if i == 0 && c == '+' {
            continue;
        } else {
            break;
        }
    }
    s.parse().unwrap_or(0)
}

pub fn date_cond(condition: &str, value: &str, ms: f64, now: f64) -> bool {
    let file_day = day_index(ms);
    let now_day = day_index(now);
    match condition {
        "last-days" => {
            let n = lead_int(value).abs().max(1) - 1;
            file_day > day_index(now - n as f64 * DAY_MS)
        }
        "exactly" => date_ms(value).map(|d| day_index(d) == file_day).unwrap_or(false),
        "before" => date_ms(value).map(|d| ms < d).unwrap_or(false),
        "after" => date_ms(value).map(|d| file_day > day_index(d)).unwrap_or(false),
        "today" => file_day == now_day,
        "yesterday" => file_day == day_index(now - DAY_MS),
        "this-month" => {
            let a = Utc.timestamp_millis_opt(ms as i64).single();
            let b = Utc.timestamp_millis_opt(now as i64).single();
            match (a, b) {
                (Some(a), Some(b)) => a.year() == b.year() && a.month() == b.month(),
                _ => false,
            }
        }
        "this-year" => {
            let a = Utc.timestamp_millis_opt(ms as i64).single();
            let b = Utc.timestamp_millis_opt(now as i64).single();
            match (a, b) {
                (Some(a), Some(b)) => a.year() == b.year(),
                _ => false,
            }
        }
        _ => false,
    }
}

pub fn eval_sync(field: &str, condition: &str, value: &str, f: &FileInfo, now: f64) -> bool {
    match field {
        "name" => str_cond(condition, value, &f.name.to_lowercase()),
        "path" => str_cond(condition, value, &f.dir.to_lowercase()),
        "type" => {
            if condition == "is-not" {
                f.file_type != value.to_lowercase()
            } else {
                f.file_type == value.to_lowercase()
            }
        }
        "ext" => {
            let list = split_list(value);
            let hit = list.iter().any(|e| *e == f.ext);
            if condition == "is-not" {
                !hit
            } else {
                hit
            }
        }
        "size" => {
            let Some(target) = parse_size(value) else { return false };
            match condition {
                "gt" => f.size as f64 > target,
                "lt" => (f.size as f64) < target,
                "equals" => f.size as f64 == target,
                "not-equals" => f.size as f64 != target,
                _ => false,
            }
        }
        "created" => date_cond(condition, value, f.ctime, now),
        "modified" => date_cond(condition, value, f.mtime, now),
        "accessed" => date_cond(condition, value, f.atime, now),
        _ => false,
    }
}

fn eval_async(field: &str, condition: &str, value: &str, f: &FileInfo, ctx: &RuleCtx) -> bool {
    match field {
        "content" => {
            let text = ctx.content.as_ref().map(|c| c(f)).unwrap_or_default().to_lowercase();
            let has = text.contains(&value.to_lowercase());
            if condition == "contains" {
                has
            } else if condition == "not-contains" {
                !has
            } else {
                false
            }
        }
        "tag" => {
            let joined = ctx.tags.as_ref().map(|c| c(f)).unwrap_or_default().join("\n").to_lowercase();
            str_cond(condition, value, &joined)
        }
        "photo" => {
            let Some(ex) = ctx.exif.as_ref().and_then(|c| c(f)) else { return false };
            let t = ex.get("DateTimeOriginal").or_else(|| ex.get("DateTimeCreated"))
                .and_then(|v| v.as_str()).unwrap_or("");
            let ts = parse_exif_date(t);
            let gps = ex.get("GPSLatitude").map(|v| v.is_number()).unwrap_or(false)
                && ex.get("GPSLongitude").map(|v| v.is_number()).unwrap_or(false);
            match condition {
                "has-gps" => gps,
                "no-gps" => !gps,
                "taken-before" => ts.map(|ts| ts < date_ms(value).unwrap_or(f64::NAN)).unwrap_or(false),
                "taken-after" => ts.map(|ts| ts > date_ms(value).unwrap_or(f64::NAN)).unwrap_or(false),
                _ => false,
            }
        }
        "audio" => {
            let ex = ctx.exif.as_ref().and_then(|c| c(f)).unwrap_or(serde_json::Value::Null);
            let s = |k: &str| ex.get(k).and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            match condition {
                "artist-is" => s("Artist") == value.trim().to_lowercase(),
                "album-is" => s("Album") == value.trim().to_lowercase(),
                _ => false,
            }
        }
        _ => false,
    }
}

fn parse_exif_date(t: &str) -> Option<f64> {
    // "2021:07:04 12:00:00" -> epoch ms
    let t = t.trim();
    if t.is_empty() {
        return None;
    }
    let normalized = if t.len() >= 10 && t.is_char_boundary(10) {
        format!("{}-{}-{}{}", &t[0..4], &t[5..7], &t[8..10], &t[10..])
    } else {
        t.to_string()
    };
    for fmt in ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(&normalized, fmt) {
            return Some(Utc.from_utc_datetime(&ndt).timestamp_millis() as f64);
        }
    }
    // exiftool -n may print a plain date
    NaiveDate::parse_from_str(t, "%Y-%m-%d").ok()
        .and_then(|d| d.and_hms_opt(0, 0, 0))
        .map(|d| Utc.from_utc_datetime(&d).timestamp_millis() as f64)
}

fn is_async_field(field: &str) -> bool {
    matches!(field, "content" | "tag" | "photo" | "audio")
}

pub fn eval_rule(rule: &Rule, f: &FileInfo, ctx: &RuleCtx) -> bool {
    if !rule.on {
        return false;
    }
    if is_async_field(&rule.field) {
        eval_async(&rule.field, &rule.condition, &rule.value, f, ctx)
    } else {
        eval_sync(&rule.field, &rule.condition, &rule.value, f, ctx.now.map(|n| n as f64).unwrap_or_else(|| crate::types::ms(std::time::SystemTime::now())))
    }
}

/// Sanitize one path segment (illegal chars, length).
pub fn sanitize_segment(s: &str) -> String {
    static ILLEGAL: OnceLock<Regex> = OnceLock::new();
    static SPACE: OnceLock<Regex> = OnceLock::new();
    static EDGE: OnceLock<Regex> = OnceLock::new();
    let illegal = ILLEGAL.get_or_init(|| Regex::new(r#"[/\\:*?"<>|\x00-\x1f]"#).unwrap());
    let space = SPACE.get_or_init(|| Regex::new(r"\s+").unwrap());
    let edge = EDGE.get_or_init(|| Regex::new(r"^[.\s]+|[.\s]+$").unwrap());
    let out = illegal.replace_all(s, "-");
    let out = space.replace_all(&out, " ");
    let out = edge.replace_all(out.trim(), "");
    out.chars().take(80).collect()
}

fn replace_ci(hay: &str, from: &str, to: &str) -> String {
    RegexBuilder::new(&regex::escape(from)).case_insensitive(true).build().unwrap()
        .replace_all(hay, regex::NoExpand(to)).into_owned()
}

/// Expand destination template placeholders.
pub fn expand_template(tpl: &str, f: &FileInfo, exif: Option<&serde_json::Value>) -> String {
    let dt = Utc.timestamp_millis_opt(f.mtime as i64).single().unwrap_or_else(|| Utc.timestamp_opt(0, 0).unwrap());
    let y = dt.year().to_string();
    let mo = format!("{:02}", dt.month());
    let day = format!("{:02}", dt.day());
    let taken = exif.and_then(|e| e.get("DateTimeOriginal")).and_then(|v| v.as_str()).unwrap_or("").to_string();
    let taken_date = if taken.len() >= 10 { taken[0..10].replace(':', "-") } else { String::new() };
    let taken_y = taken_date.get(0..4).unwrap_or("");
    let taken_mo = taken_date.get(5..7).unwrap_or("");
    let taken_day = taken_date.get(8..10).unwrap_or("");
    let get = |k: &str| exif.and_then(|e| e.get(k)).and_then(|v| v.as_str()).unwrap_or("");
    let artist = if get("Artist").is_empty() { "unknown-artist".to_string() } else { get("Artist").to_string() };
    let album = if get("Album").is_empty() { "unknown-album".to_string() } else { get("Album").to_string() };
    let num = |k: &str| exif.and_then(|e| e.get(k)).and_then(|v| v.as_f64());
    let place = match (num("GPSLatitude"), num("GPSLongitude")) {
        (Some(lat), Some(lon)) => crate::exif::nearest_city(lat, lon),
        _ => None,
    };
    let country = place.map_or("unknown-country", |(_, country)| country);
    let city = place.map_or("unknown-city", |(city, _)| city);
    let size = if f.size < 1024 * 1024 { "small" } else if f.size < 100 * 1024 * 1024 { "medium" } else { "large" };

    let full_date = format!("{y}-{mo}-{day}");
    let ext = if f.ext.is_empty() { "no-ext" } else { f.ext.as_str() };
    let year = if taken_y.is_empty() { y.as_str() } else { taken_y };
    let month = if taken_mo.is_empty() { mo.as_str() } else { taken_mo };
    let day = if taken_day.is_empty() { day.as_str() } else { taken_day };
    let date = if taken_date.is_empty() { full_date.as_str() } else { taken_date.as_str() };
    tpl.split('/')
        .map(|part| {
            let mut p = part.to_string();
            p = replace_ci(&p, "{type}", &f.file_type);
            p = replace_ci(&p, "{ext}", ext);
            p = replace_ci(&p, "{year}", year);
            p = replace_ci(&p, "{month}", month);
            p = replace_ci(&p, "{day}", day);
            p = replace_ci(&p, "{date}", date);
            p = replace_ci(&p, "{name}", &f.name);
            p = replace_ci(&p, "{artist}", &artist);
            p = replace_ci(&p, "{album}", &album);
            p = replace_ci(&p, "{country}", country);
            p = replace_ci(&p, "{city}", city);
            p = replace_ci(&p, "{size}", size);
            sanitize_segment(&p)
        })
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("/")
}

fn dest_for(rule: &Rule, config: &RulesConfig, f: &FileInfo, ctx: &RuleCtx) -> String {
    if !rule.dest.is_empty() {
        let exif = ctx.exif.as_ref().and_then(|c| c(f));
        expand_template(&rule.dest, f, exif.as_ref())
    } else if config.dirs_from_rules {
        sanitize_segment(rule.value.split([',', '|']).next().unwrap_or("matched"))
    } else {
        String::new()
    }
}

pub fn match_rules(files: &[FileInfo], config: &RulesConfig, ctx: &RuleCtx, on_progress: crate::types::ProgressFn) -> MatchResult {
    let active: Vec<&Rule> = config.rules.iter().filter(|r| r.on).collect();
    let mut result = MatchResult::default();
    for (i, f) in files.iter().enumerate() {
        if active.is_empty() {
            result.unmatched.push(f.clone());
        } else if config.combine == "or" {
            match active.iter().find(|r| eval_rule(r, f, ctx)) {
                Some(hit) => {
                    let dest = dest_for(hit, config, f, ctx);
                    result.matched.push((f.path.clone(), MatchDest { rule_id: hit.id.clone(), dest }));
                }
                None => result.unmatched.push(f.clone()),
            }
        } else {
            if active.iter().all(|r| eval_rule(r, f, ctx)) {
                let dest = if config.dirs_from_rules {
                    active.iter()
                        .map(|r| sanitize_segment(r.value.split([',', '|']).next().unwrap_or("")))
                        .filter(|s| !s.is_empty())
                        .collect::<Vec<_>>()
                        .join("/")
                } else {
                    let exif = ctx.exif.as_ref().and_then(|c| c(f));
                    expand_template(&active[0].dest, f, exif.as_ref())
                };
                result.matched.push((f.path.clone(), MatchDest { rule_id: active[0].id.clone(), dest }));
            } else {
                result.unmatched.push(f.clone());
            }
        }
        on_progress(i + 1, files.len());
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fi(name: &str, ext: &str, size: u64, mtime: f64) -> FileInfo {
        FileInfo {
            path: format!("/t/{name}.{ext}"), dir: "/t".into(), name: name.into(), ext: ext.into(),
            file_type: crate::fileinfo::type_for_ext(ext), size, mtime, ctime: mtime, atime: mtime, is_dir: false,
        }
    }

    fn rule(field: &str, condition: &str, value: &str, dest: &str) -> Rule {
        Rule { id: "r1".into(), field: field.into(), condition: condition.into(), value: value.into(), dest: dest.into(), on: true }
    }

    #[test]
    fn sizes_and_extensions() {
        assert_eq!(parse_size("1.5 MB"), Some(1_572_864.0));
        let f = fi("a", "jpg", 5000, 0.0);
        assert!(eval_sync("ext", "is", "jpg,png", &f, 0.0));
        assert!(!eval_sync("ext", "is-not", "jpg", &f, 0.0));
        assert!(eval_sync("size", "gt", "1kb", &f, 0.0));
        assert!(eval_sync("name", "starts", "a", &f, 0.0));
    }

    #[test]
    fn date_conditions_are_utc() {
        let day = 1_625_400_000_000.0; // 2021-07-04T12:00:00Z
        assert!(date_cond("exactly", "2021-07-04", day, day));
        assert!(date_cond("before", "2021-07-05", day, day));
        assert!(!date_cond("after", "2021-07-04", day, day));
        assert!(date_cond("this-month", "", day, day));
    }

    #[test]
    fn expands_templates() {
        let f = fi("report", "pdf", 2048, 1_625_400_000_000.0);
        assert_eq!(expand_template("{type}/{year}/{name}", &f, None), "pdf/2021/report");
        let exif = serde_json::json!({ "Artist": "A/B", "Album": "X" });
        assert_eq!(expand_template("{artist}", &f, Some(&exif)), "A-B");
    }

    #[test]
    fn template_dates_and_places_come_from_exif() {
        // file modified 2021-07-04; photo taken 2019-12-31 in Paris
        let f = fi("img", "jpg", 2048, 1_625_400_000_000.0);
        let exif = serde_json::json!({ "DateTimeOriginal": "2019:12:31 23:59:59", "GPSLatitude": 48.86, "GPSLongitude": 2.35 });
        assert_eq!(expand_template("{year}/{month}/{day}", &f, Some(&exif)), "2019/12/31");
        assert_eq!(expand_template("{country}/{city}", &f, Some(&exif)), "France/Paris");
        // no EXIF: every date part from mtime, places unknown
        assert_eq!(expand_template("{year}/{month}/{day}", &f, None), "2021/07/04");
        assert_eq!(expand_template("{country}/{city}", &f, None), "unknown-country/unknown-city");
    }

    #[test]
    fn sanitizes_segments() {
        assert_eq!(sanitize_segment(" a:b/c*? "), "a-b-c--");
        assert_eq!(sanitize_segment("...x..."), "x");
        assert_eq!(sanitize_segment(&"a".repeat(100)).chars().count(), 80);
    }

    #[test]
    fn matches_first_or_rule() {
        let files = vec![fi("a", "jpg", 1, 0.0), fi("b", "txt", 1, 0.0)];
        let cfg = RulesConfig {
            version: 1, combine: "or".into(), dirs_from_rules: false,
            rules: vec![rule("ext", "is", "jpg", "Images"), rule("ext", "is", "txt", "")],
        };
        let res = match_rules(&files, &cfg, &RuleCtx::default(), &|_, _| {});
        assert_eq!(res.matched.len(), 2);
        assert_eq!(res.matched[0].1.dest, "Images");
        assert_eq!(res.matched[1].1.dest, "");
    }

    #[test]
    fn and_mode_and_dirs_from_rules() {
        let files = vec![fi("a", "jpg", 1, 0.0)];
        let cfg = RulesConfig {
            version: 1, combine: "and".into(), dirs_from_rules: true,
            rules: vec![rule("ext", "is", "jpg", ""), rule("name", "starts", "a", "")],
        };
        let res = match_rules(&files, &cfg, &RuleCtx::default(), &|_, _| {});
        assert_eq!(res.matched.len(), 1);
        assert_eq!(res.matched[0].1.dest, "jpg/a");
    }
}
