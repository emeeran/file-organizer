use std::collections::HashMap;
use std::sync::OnceLock;

// Extension -> category map. Categories double as smart-filter groups.

const CATEGORIES: &[(&str, &[&str])] = &[
    ("image", &["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "avif", "svg", "ico", "psd", "ai", "raw", "cr2", "nef", "orf", "arw", "dng"]),
    ("photo", &["jpg", "jpeg", "png", "heic", "heif", "tif", "tiff", "raw", "cr2", "nef", "orf", "arw", "dng", "webp"]),
    ("video", &["mp4", "mkv", "avi", "mov", "wmv", "flv", "webm", "m4v", "mpg", "mpeg", "3gp", "ts", "mts"]),
    ("audio", &["mp3", "flac", "wav", "aac", "ogg", "m4a", "wma", "opus", "aiff", "alac", "mid", "midi"]),
    ("document", &["doc", "docx", "odt", "rtf", "pages", "tex", "md", "markdown"]),
    ("spreadsheet", &["xls", "xlsx", "ods", "csv", "tsv", "numbers"]),
    ("presentation", &["ppt", "pptx", "odp", "key"]),
    ("pdf", &["pdf"]),
    ("ebook", &["epub", "mobi", "azw", "azw3", "fb2", "djvu", "cbz", "cbr"]),
    ("archive", &["zip", "rar", "7z", "tar", "gz", "bz2", "xz", "zst", "lz4", "cab", "iso"]),
    ("code", &["js", "mjs", "cjs", "ts", "tsx", "jsx", "py", "rb", "go", "rs", "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php", "sh", "bash", "zsh", "ps1", "bat", "cmd", "lua", "pl", "r", "sql", "html", "htm", "css", "scss", "vue", "svelte", "dart", "scala", "clj", "ex", "exs", "erl", "hs", "jl", "asm", "ipynb"]),
    ("config", &["json", "yaml", "yml", "toml", "ini", "cfg", "conf", "xml", "env", "properties", "plist", "reg"]),
    ("font", &["ttf", "otf", "woff", "woff2", "eot", "fon"]),
    ("executable", &["exe", "msi", "msix", "appx", "apk", "deb", "rpm", "appimage", "dmg", "pkg", "bat", "cmd", "app", "jar", "bin", "com", "scr"]),
    ("diskImage", &["iso", "img", "vhd", "vhdx", "vmdk", "vdi", "cue", "bin"]),
    ("database", &["db", "sqlite", "sqlite3", "mdb", "accdb"]),
    ("design", &["fig", "sketch", "xd", "afdesign", "afphoto", "afpub", "indd", "cdr", "xcf", "kra", "clip"]),
    ("model3d", &["obj", "fbx", "stl", "glb", "gltf", "blend", "dae", "3ds", "usdz", "usd"]),
    ("cad", &["dwg", "dxf", "step", "stp", "iges", "igs"]),
    ("subtitle", &["srt", "ass", "ssa", "sub", "vtt"]),
    ("torrent", &["torrent"]),
    ("text", &["txt", "log", "nfo", "srt"]),
    ("certificate", &["pem", "crt", "cer", "key", "pfx", "p12"]),
    ("backup", &["bak", "old", "tmp", "swp", "sav"]),
];

fn ext_map() -> &'static HashMap<&'static str, &'static str> {
    static MAP: OnceLock<HashMap<&'static str, &'static str>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut map = HashMap::new();
        // two passes: fine categories (photo, pdf, …) override generic ones (image, document, …)
        let fine = ["photo", "pdf", "diskImage", "presentation", "spreadsheet", "ebook", "subtitle"];
        for pass in 0..2 {
            for (cat, exts) in CATEGORIES {
                if (pass == 0) == fine.contains(cat) {
                    continue;
                }
                for e in *exts {
                    map.insert(*e, *cat);
                }
            }
        }
        map
    })
}

pub fn type_for_ext(ext: &str) -> String {
    ext_map()
        .get(ext.to_lowercase().as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| "other".into())
}

pub fn size_bucket(size: u64) -> String {
    const KB: u64 = 1024;
    const MB: u64 = 1024 * KB;
    const GB: u64 = 1024 * MB;
    if size < KB {
        "Tiny (< 1 KB)"
    } else if size < MB {
        "Small (< 1 MB)"
    } else if size < 10 * MB {
        "Medium (1–10 MB)"
    } else if size < 100 * MB {
        "Large (10–100 MB)"
    } else if size < GB {
        "Huge (100 MB–1 GB)"
    } else {
        "Massive (> 1 GB)"
    }
    .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fine_categories_win() {
        assert_eq!(type_for_ext("pdf"), "pdf");
        assert_eq!(type_for_ext("jpg"), "photo");
        assert_eq!(type_for_ext("epub"), "ebook");
        assert_eq!(type_for_ext("zip"), "archive");
        assert_eq!(type_for_ext("unknown"), "other");
    }

    #[test]
    fn buckets() {
        assert_eq!(size_bucket(10), "Tiny (< 1 KB)");
        assert_eq!(size_bucket(2 * 1024 * 1024), "Medium (1–10 MB)");
        assert_eq!(size_bucket(2 * 1024 * 1024 * 1024), "Massive (> 1 GB)");
    }
}
