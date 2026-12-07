use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

// Book details from Open Library (no key) and Google Books (optional API key).
// Only successful answers are cached, on disk, for 90 days.

const USER_AGENT: &str = "FileOrganizer/0.3 (ebook detail lookup)";
const OPEN_LIBRARY: &str = "https://openlibrary.org";
const GOOGLE_BOOKS: &str = "https://www.googleapis.com/books/v1/volumes";
const CACHE_DAYS: i64 = 90;

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct BookRecord {
    pub title: Option<String>,
    #[serde(default)]
    pub authors: Vec<String>,
    pub publisher: Option<String>,
    #[serde(default)]
    pub subjects: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Cached {
    t: i64,
    data: Value,
}

pub struct Catalog {
    cache_file: PathBuf,
    answers: Mutex<Option<HashMap<String, Cached>>>,
    changed: Mutex<bool>,
    next_request: Mutex<HashMap<String, Instant>>,
    client: reqwest::blocking::Client,
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

fn text(v: &Value) -> Option<String> {
    v.as_str().map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
}

fn names(v: Option<&Value>) -> Vec<String> {
    match v {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|e| match e {
                Value::String(s) => text(&Value::String(s.clone())),
                Value::Object(_) => e.get("name").and_then(text),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

impl Catalog {
    pub fn new(cache_file: PathBuf) -> Self {
        let client = reqwest::blocking::Client::builder()
            .user_agent(USER_AGENT)
            .timeout(Duration::from_secs(20))
            .build()
            .unwrap_or_else(|_| reqwest::blocking::Client::new());
        Self { cache_file, answers: Mutex::new(None), changed: Mutex::new(false), next_request: Mutex::new(HashMap::new()), client }
    }

    pub fn by_isbn(&self, isbn: &str) -> Option<BookRecord> {
        let data = self.get(&format!("{OPEN_LIBRARY}/api/books?bibkeys=ISBN:{isbn}&format=json&jscmd=data"), &[])?;
        let book = data.get(format!("ISBN:{isbn}"))?;
        Some(BookRecord {
            title: book.get("title").and_then(text),
            authors: names(book.get("authors")),
            publisher: names(book.get("publishers")).into_iter().next(),
            subjects: names(book.get("subjects")),
        })
    }

    pub fn search(&self, title: &str, author: Option<&str>) -> Vec<BookRecord> {
        let mut url = format!("{OPEN_LIBRARY}/search.json?title={}", urlencode(title));
        url.push_str("&limit=5&fields=title%2Cauthor_name%2Csubject%2Cpublisher");
        if let Some(a) = author {
            url.push_str(&format!("&author={}", urlencode(a)));
        }
        let Some(data) = self.get(&url, &[]) else { return Vec::new() };
        data.get("docs").and_then(|d| d.as_array()).map(|docs| {
            docs.iter()
                .map(|doc| BookRecord {
                    title: doc.get("title").and_then(text),
                    authors: names(doc.get("author_name")),
                    publisher: names(doc.get("publisher")).into_iter().next(),
                    subjects: names(doc.get("subject")),
                })
                .collect()
        }).unwrap_or_default()
    }

    pub fn google(&self, query: &str, key: &str) -> Vec<BookRecord> {
        let url = format!("{GOOGLE_BOOKS}?q={}&maxResults=5", urlencode(query));
        let Some(data) = self.get(&url, &[("x-goog-api-key", key)]) else { return Vec::new() };
        data.get("items").and_then(|i| i.as_array()).map(|items| {
            items.iter().filter_map(|item| item.get("volumeInfo")).map(|info| BookRecord {
                title: info.get("title").and_then(text),
                authors: names(info.get("authors")),
                publisher: info.get("publisher").and_then(text),
                subjects: names(info.get("categories")),
            }).collect()
        }).unwrap_or_default()
    }

    pub fn save(&self) {
        if !*self.changed.lock().unwrap() {
            return;
        }
        let Some(answers) = self.answers.lock().unwrap().clone() else { return };
        if let Some(dir) = self.cache_file.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let tmp = self.cache_file.with_extension("json.tmp");
        if fs::write(&tmp, serde_json::to_string(&answers).unwrap_or_default()).is_ok() {
            let _ = fs::rename(&tmp, &self.cache_file);
            *self.changed.lock().unwrap() = false;
        }
    }

    fn load(&self) {
        let mut answers = self.answers.lock().unwrap();
        if answers.is_some() {
            return;
        }
        *answers = Some(
            fs::read_to_string(&self.cache_file)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok())
                .unwrap_or_default(),
        );
    }

    /// The cached answer, else one polite GET. Never panics; failures are not cached.
    fn get(&self, url: &str, headers: &[(&str, &str)]) -> Option<Value> {
        self.load();
        {
            let answers = self.answers.lock().unwrap();
            if let Some(hit) = answers.as_ref().and_then(|a| a.get(url)) {
                if now_ms() - hit.t < CACHE_DAYS * 86_400_000 {
                    return Some(hit.data.clone());
                }
            }
        }
        let host = url.split("//").nth(1).unwrap_or(url).split('/').next().unwrap_or("").to_string();
        let start = {
            let mut next = self.next_request.lock().unwrap();
            let now = Instant::now();
            let start = (*next.get(&host).unwrap_or(&now)).max(now);
            next.insert(host, start + Duration::from_millis(250));
            start
        };
        if start > Instant::now() {
            std::thread::sleep(start - Instant::now());
        }
        let mut req = self.client.get(url);
        for (k, v) in headers {
            req = req.header(*k, *v);
        }
        let data = req.send().ok().filter(|r| r.status().is_success()).and_then(|r| r.json::<Value>().ok())?;
        self.answers.lock().unwrap().get_or_insert_with(HashMap::new).insert(url.to_string(), Cached { t: now_ms(), data: data.clone() });
        *self.changed.lock().unwrap() = true;
        Some(data)
    }
}

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// ---- ISBNs ----

// an optional "ISBN" label, then 10 or 13 digits, possibly separated by hyphens or spaces
fn candidate_re() -> &'static regex::Regex {
    static RE: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r"(?i)(?:ISBN(?:-1[03])?[:\s]*)?((?:97[89][\s-]?)?(?:\d[\s-]?){9}[\dXx])").unwrap()
    })
}

fn valid_isbn(isbn: &str) -> bool {
    let bytes = isbn.as_bytes();
    if regex::Regex::new(r"^97[89]\d{10}$").unwrap().is_match(isbn) {
        let sum: u32 = isbn[..12].chars().enumerate().map(|(i, c)| c.to_digit(10).unwrap_or(0) * if i % 2 == 1 { 3 } else { 1 }).sum();
        return (10 - (sum % 10)) % 10 == isbn.chars().nth(12).and_then(|c| c.to_digit(10)).unwrap_or(99);
    }
    if bytes.len() == 10 && bytes[..9].iter().all(|b| b.is_ascii_digit()) && (bytes[9].is_ascii_digit() || bytes[9] == b'X' || bytes[9] == b'x') {
        let sum: u32 = bytes[..9].iter().enumerate().map(|(i, b)| (10 - i as u32) * (*b - b'0') as u32).sum();
        let check = if bytes[9] == b'X' || bytes[9] == b'x' { 10 } else { (bytes[9] - b'0') as u32 };
        return (sum + check) % 11 == 0;
    }
    false
}

/// Valid ISBNs found in text, the ones labelled "ISBN" first.
pub fn find_isbns(text: &str) -> Vec<String> {
    let mut labelled: Vec<String> = Vec::new();
    let mut bare: Vec<String> = Vec::new();
    for cap in candidate_re().captures_iter(text) {
        let Some(m) = cap.get(1) else { continue };
        let isbn: String = m.as_str().chars().filter(|c| *c != '-' && !c.is_whitespace()).collect::<String>().to_uppercase();
        if !valid_isbn(&isbn) || labelled.contains(&isbn) || bare.contains(&isbn) {
            continue;
        }
        let full = cap.get(0).map(|x| x.as_str()).unwrap_or("");
        if full.to_lowercase().starts_with("isbn") {
            labelled.push(isbn);
        } else {
            bare.push(isbn);
        }
    }
    // bare 10-digit hits are noisy: keep bare ISBN-13s only
    labelled.extend(bare.into_iter().filter(|i| i.len() == 13));
    labelled
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_and_finds_isbns() {
        assert_eq!(find_isbns("ISBN 978-0-13-235088-4"), vec!["9780132350884"]);
        assert_eq!(find_isbns("isbn: 0-306-40615-2"), vec!["0306406152"]);
        assert!(find_isbns("9780132350885").is_empty()); // bad checksum
    }

    #[test]
    fn bare_isbn10_is_ignored() {
        assert!(find_isbns("0306406152").is_empty());
        assert_eq!(find_isbns("text 9780132350884 here"), vec!["9780132350884"]);
    }
}
