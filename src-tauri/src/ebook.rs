use crate::catalog::{find_isbns, BookRecord, Catalog};
use crate::engine::Engine;
use crate::genres::classify_genres;
use crate::rules::sanitize_segment;
use crate::types::{FileInfo, GroupPairs, ProgressFn};
use regex::Regex;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::OnceLock;
use unicode_normalization::UnicodeNormalization;
use zip::ZipArchive;

// Ebooks (EPUB, MOBI/AZW, PDF) organized by genre, author, publisher or format.
// A book is identified by the ISBN in its metadata, its file name or its first and
// last pages; without one, by its title and author. Details then come from the file,
// Open Library, and — with an API key — Google Books.
// shortcut: CBZ/FB2/DJVU are not read, and nothing is guessed from the book's text.

pub const NO_GENRE: &str = "No genre";
pub const NOT_EBOOK: &str = "(not an ebook)";
const MAX_META: usize = 1 << 20;

#[derive(Default, Clone)]
struct Book {
    subjects: Vec<String>,
    title: Option<String>,
    title_guessed: bool,
    authors: Vec<String>,
    isbns: Vec<String>,
}

// ---- embedded metadata ----

fn zip_text(zip: &mut ZipArchive<File>, name: &str) -> Option<String> {
    let mut entry = zip.by_name(name).ok()?;
    if entry.size() as usize > MAX_META {
        return None;
    }
    let mut buf = Vec::new();
    entry.by_ref().take(MAX_META as u64).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn unescape_xml(s: &str) -> String {
    static NUM: OnceLock<Regex> = OnceLock::new();
    let num = NUM.get_or_init(|| Regex::new(r"&#(x[0-9a-fA-F]+|\d+);").unwrap());
    let out = num.replace_all(s, |caps: &regex::Captures| {
        let n = &caps[1];
        let code = if n.starts_with('x') || n.starts_with('X') {
            u32::from_str_radix(&n[1..], 16).ok()
        } else {
            n.parse::<u32>().ok()
        };
        code.and_then(char::from_u32).map(|c| c.to_string()).unwrap_or_default()
    });
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
}

/// Text of every `<tag>` element in an XML string.
fn tags(xml: &str, tag: &str) -> Vec<String> {
    let re = Regex::new(&format!(r"(?s)<{}(?:\s[^>]*)?>([^<]*)</{}>", regex::escape(tag), regex::escape(tag)));
    let Ok(re) = re else { return Vec::new() };
    re.captures_iter(xml)
        .filter_map(|c| c.get(1))
        .map(|m| unescape_xml(m.as_str()).trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// A link in the OPF, resolved to the name of its ZIP entry ("../Text/a%20b.xhtml").
fn zip_path(opf_path: &str, href: &str) -> String {
    let base = &opf_path[..opf_path.rfind('/').map(|i| i + 1).unwrap_or(0)];
    let mut parts: Vec<String> = Vec::new();
    for part in format!("{base}{}", unescape_xml(href)).split('/') {
        if part == ".." {
            parts.pop();
        } else if !part.is_empty() && part != "." {
            parts.push(percent_encoding::percent_decode_str(part).decode_utf8_lossy().into_owned());
        }
    }
    parts.join("/")
}

fn epub_book(path: &Path) -> Option<Book> {
    let file = File::open(path).ok()?;
    let mut zip = ZipArchive::new(file).ok()?;
    let container = zip_text(&mut zip, "META-INF/container.xml").unwrap_or_default();
    let opf_path = Regex::new(r#"full-path\s*=\s*["']([^"']+)["']"#).ok()?
        .captures(&container)
        .and_then(|c| c.get(1).map(|m| m.as_str().to_string()))
        .unwrap_or_default();
    let opf = if opf_path.is_empty() { None } else { zip_text(&mut zip, &opf_path) };
    let opf_text = opf.clone().unwrap_or_default();
    let mut identifiers: Vec<String> = tags(&opf_text, "dc:identifier")
        .into_iter()
        .map(|id| {
            let lower = id.to_lowercase();
            if lower.starts_with("urn:isbn:") { format!("ISBN {}", &id[9..]) } else { id }
        })
        .collect();
    let calibre = Regex::new(r#"(?i)<meta\s+name="calibre:isbn"\s+content="([^"]*)""#).unwrap();
    for c in calibre.captures_iter(&opf_text) {
        identifiers.push(format!("ISBN {}", &c[1]));
    }
    let mut isbns = find_isbns(&identifiers.join("\n"));
    if isbns.is_empty() && !opf_text.is_empty() {
        // the copyright page with the ISBN is one of the first chapters, or one of the last
        let item_re = Regex::new(r"<item\b([^>]*)>").unwrap();
        let id_re = Regex::new(r#"\bid="([^"]+)""#).unwrap();
        let href_re = Regex::new(r#"\bhref="([^"]+)""#).unwrap();
        let items: HashMap<String, String> = item_re.captures_iter(&opf_text)
            .filter_map(|c| {
                let attrs = &c[1];
                let id = id_re.captures(attrs)?.get(1)?.as_str().to_string();
                let href = href_re.captures(attrs)?.get(1)?.as_str().to_string();
                Some((id, href))
            })
            .collect();
        let spine_re = Regex::new(r#"(?i)<itemref\b[^>]*\bidref="([^"]+)""#).unwrap();
        let spine: Vec<String> = spine_re.captures_iter(&opf_text).map(|c| c[1].to_string()).collect();
        let mut chosen: Vec<&String> = spine.iter().take(8).collect();
        for id in spine.iter().rev().take(2).collect::<Vec<_>>().into_iter().rev() {
            if !chosen.contains(&id) {
                chosen.push(id);
            }
        }
        let tag_re = Regex::new(r"<[^>]+>").unwrap();
        let mut text: Vec<String> = Vec::new();
        for id in chosen {
            if let Some(href) = items.get(id) {
                if let Some(html) = zip_text(&mut zip, &zip_path(&opf_path, href)) {
                    text.push(tag_re.replace_all(&html, " ").into_owned());
                }
            }
        }
        isbns = find_isbns(&text.join("\n"));
    }
    Some(Book {
        subjects: tags(&opf_text, "dc:subject"),
        title: tags(&opf_text, "dc:title").into_iter().next(),
        title_guessed: false,
        authors: tags(&opf_text, "dc:creator"),
        isbns,
    })
}

fn read_u32_be(buf: &[u8], at: usize) -> Option<u32> {
    buf.get(at..at + 4).map(|b| u32::from_be_bytes([b[0], b[1], b[2], b[3]]))
}

/// EXTH records of a MOBI/AZW by record type (100 author, 104 ISBN, 105 subject,
/// 503 title): PDB header → first record → MOBI header → EXTH.
fn mobi_records(path: &Path) -> HashMap<u32, Vec<String>> {
    let Ok(mut file) = File::open(path) else { return HashMap::new() };
    for window in [32 * 1024usize, 256 * 1024] {
        let mut buf = vec![0u8; window];
        let Ok(n) = file.read(&mut buf) else { return HashMap::new() };
        buf.truncate(n);
        if buf.get(60..68) != Some(b"BOOKMOBI") {
            return HashMap::new();
        }
        let Some(first) = read_u32_be(&buf, 78).map(|v| v as usize) else { return HashMap::new() };
        let Some(flags) = read_u32_be(&buf, first + 0x80) else { return HashMap::new() };
        if first + 0x84 > buf.len() || flags & 0x40 == 0 {
            return HashMap::new();
        }
        let Some(mobi_len) = read_u32_be(&buf, first + 20) else { return HashMap::new() };
        let exth = first + 16 + mobi_len as usize;
        if buf.get(exth..exth + 4) != Some(b"EXTH") {
            return HashMap::new();
        }
        let Some(count) = read_u32_be(&buf, exth + 8) else { return HashMap::new() };
        let mut records: HashMap<u32, Vec<String>> = HashMap::new();
        let mut p = exth + 12;
        let mut complete = true;
        for _ in 0..count {
            let len = read_u32_be(&buf, p + 4).map(|v| v as usize).unwrap_or(0);
            if len < 8 || p + len > buf.len() {
                complete = false;
                break;
            }
            let Some(kind) = read_u32_be(&buf, p) else { break };
            let value = String::from_utf8_lossy(&buf[p + 8..p + len]).into_owned();
            records.entry(kind).or_default().push(value);
            p += len;
        }
        if complete {
            return records;
        }
        file = match File::open(path) { Ok(f) => f, Err(_) => return HashMap::new() };
    }
    HashMap::new()
}

fn mobi_book(records: HashMap<u32, Vec<String>>) -> Book {
    Book {
        subjects: records.get(&105).cloned().unwrap_or_default(),
        title: records.get(&503).and_then(|v| v.first().cloned()),
        title_guessed: false,
        authors: records.get(&100).cloned().unwrap_or_default(),
        isbns: find_isbns(&records.get(&104).map(|v| v.join("\n")).unwrap_or_default()),
    }
}

// ---- PDF (poppler: pdftotext/pdfinfo ship as a package dependency) ----

fn pdf_field(output: &str, key: &str) -> Option<String> {
    output.lines().find_map(|line| {
        let (k, v) = line.split_once(':')?;
        if k.trim() == key {
            let v = v.trim().to_string();
            if v.is_empty() { None } else { Some(v) }
        } else {
            None
        }
    })
}

fn pdftotext(path: &str, first: Option<u32>, last: Option<u32>) -> String {
    let mut args: Vec<String> = vec!["-q".into()];
    if let (Some(f), Some(l)) = (first, last) {
        args.push("-f".into());
        args.push(f.to_string());
        args.push("-l".into());
        args.push(l.to_string());
    }
    args.push(path.to_string());
    args.push("-".into());
    let refs: Vec<&str> = args.iter().map(|s| s.as_str()).collect();
    crate::proc::run_str(Path::new("pdftotext"), &refs, std::time::Duration::from_secs(60), 256 * 1024)
        .unwrap_or_default()
}

fn pdf_book(f: &FileInfo) -> Book {
    let info = crate::proc::run_str(Path::new("pdfinfo"), &[&f.path], std::time::Duration::from_secs(30), 1 << 20)
        .unwrap_or_default();
    let title = pdf_field(&info, "Title");
    let author = pdf_field(&info, "Author");
    // the ISBN is usually printed on the copyright page, sometimes only on the back cover
    let meta = crate::proc::run_str(Path::new("pdfinfo"), &["-meta", &f.path], std::time::Duration::from_secs(30), MAX_META)
        .unwrap_or_default();
    let mut isbns = find_isbns(&format!("{} {} {}", title.clone().unwrap_or_default(), author.clone().unwrap_or_default(), meta));
    if isbns.is_empty() {
        let pages = pdf_field(&info, "Pages").and_then(|p| p.parse::<u32>().ok()).unwrap_or(0);
        let mut printed = pdftotext(&f.path, Some(1), Some(15));
        if pages >= 3 {
            printed.push_str(&pdftotext(&f.path, Some(pages - 2), Some(pages)));
        }
        isbns = find_isbns(&printed);
    }
    let authors = Regex::new(r"(?i)\s*[;&]\s*|\s+and\s+")
        .unwrap()
        .split(author.as_deref().unwrap_or(""))
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    Book { subjects: Vec::new(), title, title_guessed: false, authors, isbns }
}

const JUNK_TITLE: &str = r"(?i)^(untitled|unknown|document\d*|microsoft word|title|book|cover|\d+)\b|\.(docx?|indd|qxd|pdf|tex)$";

/// What the file itself says about the book. Never panics.
fn read_book(f: &FileInfo, engine: &Engine) -> Book {
    let mut book = Book::default();
    let parsed = if f.ext == "pdf" {
        let _guard = engine.pdf_lock.lock().unwrap();
        Some(pdf_book(f))
    } else if f.ext == "epub" {
        epub_book(Path::new(&f.path))
    } else {
        Some(mobi_book(mobi_records(Path::new(&f.path))))
    };
    if let Some(parsed) = parsed {
        book = parsed;
    }
    let junk = Regex::new(JUNK_TITLE).unwrap();
    let too_short = book.title.as_ref().map(|t| t.trim().chars().count() < 2).unwrap_or(false);
    if too_short || book.title.as_ref().map(|t| junk.is_match(t.trim())).unwrap_or(false) {
        book.title = None;
    }
    let guessed = from_filename(&f.name);
    if book.title.is_none() {
        book.title = Some(guessed.0);
        book.title_guessed = true; // a file name is for searching, not proof of identity
    }
    if book.authors.is_empty() {
        if let Some(a) = guessed.1 {
            book.authors.push(a);
        }
    }
    for isbn in find_isbns(&format!("ISBN {}", f.name.replace('_', " "))) {
        if !book.isbns.contains(&isbn) {
            book.isbns.push(isbn);
        }
    }
    book
}

const PERSON: &str = r"^([A-Z][\w'’.()-]*)(\s+[A-Z][\w'’.()-]*)+$";

/// "Title - Author" or "Author - Title" file names.
fn from_filename(stem: &str) -> (String, Option<String>) {
    static NOTES: OnceLock<Regex> = OnceLock::new();
    static SEP: OnceLock<Regex> = OnceLock::new();
    static PERSON_RE: OnceLock<Regex> = OnceLock::new();
    let notes = NOTES.get_or_init(|| Regex::new(r"(?i)\([^()]*(?:z-?lib|1lib|libgen|\.sk\b|unknown)[^()]*\)").unwrap());
    let sep = SEP.get_or_init(|| Regex::new(r"\s+-\s+").unwrap());
    let person = PERSON_RE.get_or_init(|| Regex::new(PERSON).unwrap());
    let cleaned = notes.replace_all(stem, "").replace('_', " ").trim().to_string();
    let parts: Vec<&str> = sep.split(&cleaned).map(|s| s.trim()).filter(|s| !s.is_empty()).collect();
    let is_author = |s: &str| {
        !Regex::new(r"(?i)unknown|anonymous").unwrap().is_match(s)
            && person.is_match(&s.replace('-', " "))
    };
    if parts.len() > 1 {
        if is_author(parts[parts.len() - 1]) {
            return (parts[..parts.len() - 1].join(" - "), Some(parts[parts.len() - 1].to_string()));
        }
        if is_author(parts[0]) {
            return (parts[1..].join(" - "), Some(parts[0].to_string()));
        }
    }
    (cleaned, None)
}

// ---- details ----

/// "Last, First" → "First Last", without "(editor)" notes.
fn first_name(name: &str) -> String {
    static NOTES: OnceLock<Regex> = OnceLock::new();
    static LAST_FIRST: OnceLock<Regex> = OnceLock::new();
    let notes = NOTES.get_or_init(|| Regex::new(r"\s*\([^)]*\)").unwrap());
    let lf = LAST_FIRST.get_or_init(|| Regex::new(r"^(.+?),\s*(.+)$").unwrap());
    let plain = notes.replace_all(name, "").split_whitespace().collect::<Vec<_>>().join(" ");
    if let Some(c) = lf.captures(&plain) {
        if c[2].split_whitespace().count() <= 3 {
            return format!("{} {}", &c[2], &c[1]);
        }
    }
    plain
}

fn surname(name: &str) -> String {
    let base = if name.contains(',') {
        name.split(',').next().unwrap_or("")
    } else {
        name.trim().split_whitespace().last().unwrap_or("")
    };
    base.nfkd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .flat_map(|c| c.to_lowercase())
        .filter(|c| c.is_alphabetic())
        .collect()
}

/// The title without its subtitle.
fn main_title(title: &str) -> String {
    static SPLIT: OnceLock<Regex> = OnceLock::new();
    let split = SPLIT.get_or_init(|| Regex::new(r":|\s+[-–—]\s+|\s+\(").unwrap());
    let t = split.split(title).next().unwrap_or("").trim();
    if t.is_empty() { title.to_string() } else { t.to_string() }
}

/// …reduced to the words that matter, so two editions' titles can be compared.
fn title_key(title: &str) -> String {
    static ARTICLE: OnceLock<Regex> = OnceLock::new();
    static NON_ALNUM: OnceLock<Regex> = OnceLock::new();
    let article = ARTICLE.get_or_init(|| Regex::new(r"(?i)^(the|an|a)\s+").unwrap());
    let non = NON_ALNUM.get_or_init(|| Regex::new(r"[^a-z0-9]+").unwrap());
    let normalized: String = main_title(title)
        .nfkd()
        .filter(|c| !unicode_normalization::char::is_combining_mark(*c))
        .flat_map(|c| c.to_lowercase())
        .collect();
    let out = article.replace(&normalized, "");
    non.replace_all(&out, " ").trim().to_string()
}

#[derive(Clone, Copy, PartialEq)]
pub enum Need {
    Subjects,
    Authors,
    Publisher,
}

fn satisfies(details: &BookRecord, need: Need) -> bool {
    match need {
        Need::Subjects => classify_genres(&details.subjects).is_some(),
        Need::Authors => !details.authors.is_empty(),
        Need::Publisher => details.publisher.is_some(),
    }
}

pub fn resolve_book(f: &FileInfo, catalog: &Catalog, google_key: &str, need: Need, engine: &Engine) -> BookRecord {
    {
        let cache = engine.resolved.lock().unwrap();
        if let Some((mtime, with_key, details)) = cache.get(Path::new(&f.path)) {
            if *mtime == f.mtime && *with_key == !google_key.is_empty() && satisfies(details, need) {
                return details.clone();
            }
        }
    }
    let mut details = BookRecord::default();
    let book = read_book(f, engine);
    details.title = book.title.clone();
    details.authors.extend(book.authors.clone());
    details.subjects.extend(book.subjects.clone());

    let known_title = book.title.clone().filter(|_| !book.title_guessed);
    let take = |records: Vec<BookRecord>, details: &mut BookRecord| {
        // another book with a similar name is no use: keep title matches, prefer a matching author
        let by_title: Vec<BookRecord> = records
            .into_iter()
            .filter(|r| known_title.as_ref().map(|k| r.title.as_ref().map(|t| title_key(k) == title_key(t)).unwrap_or(true)).unwrap_or(true))
            .collect();
        let by_author: Vec<&BookRecord> = if book.authors.is_empty() {
            Vec::new()
        } else {
            by_title.iter()
                .filter(|r| r.authors.iter().any(|a| book.authors.iter().any(|b| surname(a) == surname(b))))
                .collect()
        };
        let chosen: Vec<&BookRecord> = if by_author.is_empty() {
            by_title.iter().collect()
        } else {
            by_author
        };
        for r in chosen {
            if details.title.is_none() {
                details.title = r.title.clone();
            }
            if details.publisher.is_none() {
                details.publisher = r.publisher.clone();
            }
            for a in &r.authors {
                if !details.authors.contains(a) {
                    details.authors.push(a.clone());
                }
            }
            for s in &r.subjects {
                if !details.subjects.contains(s) {
                    details.subjects.push(s.clone());
                }
            }
        }
    };

    let isbns: Vec<String> = book.isbns.iter().take(2).cloned().collect();
    for isbn in &isbns {
        take(catalog.by_isbn(isbn).into_iter().collect(), &mut details);
        if satisfies(&details, need) {
            break;
        }
    }
    if !satisfies(&details, need) && !google_key.is_empty() && !isbns.is_empty() {
        take(catalog.google(&format!("isbn:{}", isbns[0]), google_key), &mut details);
    }
    if !satisfies(&details, need) {
        if let Some(title) = book.title.clone() {
            let author = first_name(book.authors.first().map(|s| s.as_str()).unwrap_or(""));
            let t = main_title(&title);
            take(catalog.search(&t, if author.is_empty() { None } else { Some(&author) }), &mut details);
            if !satisfies(&details, need) && !google_key.is_empty() {
                let q = if author.is_empty() {
                    format!("intitle:\"{t}\"")
                } else {
                    format!("intitle:\"{t}\" inauthor:\"{author}\"")
                };
                take(catalog.google(&q, google_key), &mut details);
            }
        }
    }

    engine.resolved.lock().unwrap().insert(
        Path::new(&f.path).to_path_buf(),
        (f.mtime, !google_key.is_empty(), details.clone()),
    );
    details
}

fn author_name(name: Option<&String>) -> String {
    let out = name.map(|n| sanitize_segment(&first_name(n))).unwrap_or_default();
    if out.is_empty() { "Unknown author".into() } else { out }
}

fn publisher_name(publisher: Option<&String>) -> String {
    static TRAILING: OnceLock<Regex> = OnceLock::new();
    static COMPANY: OnceLock<Regex> = OnceLock::new();
    let trailing = TRAILING.get_or_init(|| Regex::new(r"[.,;:\s]+$").unwrap());
    let company = COMPANY.get_or_init(|| Regex::new(r"(?i)[.,\s]+(?:inc|llc|ltd|limited|gmbh|plc|ag|bv|nv)\.?$").unwrap());
    let trimmed = trailing.replace(publisher.map(|s| s.as_str()).unwrap_or(""), "").into_owned();
    let plain = company.replace(&trimmed, "");
    let out = sanitize_segment(plain.as_ref());
    if out.is_empty() { "Unknown publisher".into() } else { out }
}

/// Group files by a book detail; everything that is not an ebook or a PDF is listed but never moved.
pub fn group_ebooks(files: &[FileInfo], by: &str, engine: &Engine, google_key: &str, on_progress: ProgressFn) -> GroupPairs {
    let need = match by {
        "genre" => Some(Need::Subjects),
        "author" => Some(Need::Authors),
        "publisher" => Some(Need::Publisher),
        _ => None,
    };
    let done = AtomicUsize::new(0);
    let key_of = |f: &FileInfo| -> String {
        if f.file_type != "ebook" && f.file_type != "pdf" {
            return NOT_EBOOK.to_string();
        }
        let Some(need) = need else {
            return if f.ext.is_empty() { "no extension".into() } else { f.ext.to_uppercase() };
        };
        let details = resolve_book(f, &engine.catalog, google_key, need, engine);
        let key = match by {
            "genre" => classify_genres(&details.subjects).unwrap_or_else(|| NO_GENRE.to_string()),
            "author" => author_name(details.authors.first()),
            _ => publisher_name(details.publisher.as_ref()),
        };
        let n = done.fetch_add(1, Ordering::SeqCst) + 1;
        on_progress(n, files.len());
        key
    };

    let mut keys: Vec<String> = Vec::with_capacity(files.len());
    for chunk in files.chunks(8) {
        // a handful at a time: catalog lookups and reads on network drives are slow
        let mut found: Vec<String> = std::thread::scope(|scope| {
            let handles: Vec<_> = chunk.iter().map(|f| scope.spawn(|| key_of(f))).collect();
            handles.into_iter().map(|h| h.join().unwrap_or_else(|_| NOT_EBOOK.to_string())).collect()
        });
        keys.append(&mut found);
    }
    engine.catalog.save();

    let mut groups: GroupPairs = Vec::new();
    for (f, key) in files.iter().zip(keys) {
        if let Some((_, v)) = groups.iter_mut().find(|(k, _)| *k == key) {
            v.push(f.clone());
        } else {
            groups.push((key, vec![f.clone()]));
        }
    }
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splits_file_names_into_title_and_author() {
        assert_eq!(from_filename("Clean Code - Robert C. Martin"), ("Clean Code".into(), Some("Robert C. Martin".into())));
        let (t, a) = from_filename("Some Book (z-library.sk, 1lib.sk)");
        assert_eq!(t, "Some Book");
        assert_eq!(a, None);
    }

    #[test]
    fn normalizes_names_and_titles() {
        assert_eq!(first_name("Martin, Robert C."), "Robert C. Martin");
        assert_eq!(first_name("Robert C. Martin (editor)"), "Robert C. Martin");
        assert_eq!(surname("Robert C. Martin"), "martin");
        assert_eq!(main_title("Clean Code: A Handbook"), "Clean Code");
        assert_eq!(title_key("The Lean Startup"), "lean startup");
    }

    #[test]
    fn publisher_suffixes_collapse() {
        assert_eq!(publisher_name(Some(&"O'Reilly Media, Inc.".to_string())), "O'Reilly Media");
        assert_eq!(publisher_name(None), "Unknown publisher");
        assert_eq!(author_name(None), "Unknown author");
    }
}
