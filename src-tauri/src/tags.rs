use crate::types::FileInfo;
use std::path::Path;
use std::time::Duration;

// Tags via OS extended attributes. Linux reads user.xdg.tags; macOS Finder tags
// are best-effort (binary plist printable runs) — same as the reference app.

fn has_command(name: &str) -> bool {
    std::env::var_os("PATH")
        .map(|paths| std::env::split_paths(&paths).any(|dir| dir.join(name).is_file()))
        .unwrap_or(false)
}

pub fn read_tags(f: &FileInfo) -> Vec<String> {
    if f.is_dir {
        return Vec::new();
    }
    if has_command("getfattr") {
        if let Some(out) = crate::proc::run_str(
            Path::new("getfattr"),
            &["-n", "user.xdg.tags", "--only-values", &f.path],
            Duration::from_secs(5),
            1024 * 1024,
        ) {
            let tags: Vec<String> = out.split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect();
            if !tags.is_empty() {
                return tags;
            }
        }
    }
    if cfg!(target_os = "macos") && has_command("xattr") {
        if let Some(out) = crate::proc::run_str(
            Path::new("xattr"),
            &["-p", "com.apple.metadata:_kMDItemUserTags", &f.path],
            Duration::from_secs(5),
            1024 * 1024,
        ) {
            let hex: String = out.chars().filter(|c| c.is_ascii_hexdigit()).collect();
            let bytes: Vec<u8> = (0..hex.len() / 2)
                .filter_map(|i| u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16).ok())
                .collect();
            let text = String::from_utf8_lossy(&bytes);
            let mut tags = Vec::new();
            let mut run = String::new();
            for c in text.chars() {
                if c.is_alphanumeric() || c == ' ' || c == '-' || c == '_' {
                    run.push(c);
                } else {
                    if run.trim().len() >= 2 {
                        tags.push(run.trim().to_string());
                    }
                    run.clear();
                }
            }
            if run.trim().len() >= 2 {
                tags.push(run.trim().to_string());
            }
            return tags;
        }
    }
    Vec::new()
}

pub fn tags_group(f: &FileInfo) -> String {
    let tags = read_tags(f);
    if tags.is_empty() { "No tags".into() } else { tags.join(", ") }
}
