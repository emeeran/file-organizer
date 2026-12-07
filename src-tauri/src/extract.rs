use crate::types::FileInfo;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::time::Duration;

// Content extraction for content rules and grouping. Plain text natively;
// PDF via poppler (bundled as a deb dependency); DOCX by reading its XML.

const HEAD_BYTES: usize = 64 * 1024;
const MAX_TEXT: usize = 256 * 1024;

fn run(program: &str, args: &[&str]) -> Option<String> {
    crate::proc::run_str(Path::new(program), args, Duration::from_secs(30), MAX_TEXT)
}

fn docx_text(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut zip = zip::ZipArchive::new(file).ok()?;
    let mut entry = zip.by_name("word/document.xml").ok()?;
    let mut xml = String::new();
    entry.by_ref().take(8 * 1024 * 1024).read_to_string(&mut xml).ok()?;
    Some(strip_tags(&xml))
}

fn strip_tags(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len() / 2);
    let mut in_tag = false;
    for c in xml.chars() {
        match c {
            '<' => {
                in_tag = true;
                out.push(' ');
            }
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    unescape(&out)
}

pub fn unescape(s: &str) -> String {
    s.replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&amp;", "&")
}

pub fn extract_text(f: &FileInfo) -> String {
    if f.ext == "pdf" {
        return run("pdftotext", &["-q", &f.path, "-"]).unwrap_or_default();
    }
    if f.ext == "docx" {
        return docx_text(Path::new(&f.path)).unwrap_or_default();
    }
    let Ok(mut file) = fs::File::open(&f.path) else { return String::new() };
    let mut buf = vec![0u8; HEAD_BYTES];
    // bounded head read; trim to what was actually read
    let Ok(n) = file.read(&mut buf) else { return String::new() };
    String::from_utf8_lossy(&buf[..n]).into_owned()
}

pub fn content_group(text: &str, ext: &str) -> String {
    let t = text.chars().take(HEAD_BYTES).collect::<String>().to_lowercase();
    if t.contains("invoice") || t.contains("amount due") || t.contains("total due") {
        "Invoices"
    } else if t.contains("resume") || t.contains("curriculum vitae") || t.contains("work experience") {
        "Resumes"
    } else if t.contains("contract") || t.contains("agreement") || t.contains("hereby") {
        "Contracts"
    } else if t.contains("meeting") || t.contains("agenda") || t.contains("minutes") {
        "Notes"
    } else if ext == "pdf" || ext == "docx" {
        "Documents (other)"
    } else {
        "Text files"
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classifies_keywords() {
        assert_eq!(content_group("Amount Due: 10", "pdf"), "Invoices");
        assert_eq!(content_group("hereby agree", "docx"), "Contracts");
        assert_eq!(content_group("random", "pdf"), "Documents (other)");
        assert_eq!(content_group("random", "txt"), "Text files");
    }

    #[test]
    fn strips_docx_xml() {
        assert_eq!(strip_tags("<w:p><w:t>A &amp; B</w:t></w:p>").trim(), "A & B");
    }
}
