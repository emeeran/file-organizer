use regex::{Regex, RegexBuilder};
use std::sync::OnceLock;

// Genre folders and the keywords that sort catalog subjects into them.
// Order only breaks ties — the earlier entry wins.

pub const GENRES: &[(&str, &[&str])] = &[
    ("Romance & Fantasy", &["romance", "love stories", "fantasy", "fantasy fiction", "magic", "dragons", "wizards", "elves", "fairy tales", "sword and sorcery", "paranormal"]),
    ("Mystery & Thrillers", &["mystery", "mysteries", "detective", "thriller", "thrillers", "suspense", "crime", "murder", "espionage", "spy", "police procedural", "whodunit", "noir"]),
    ("Science Fiction", &["science fiction", "sci-fi", "space opera", "dystopia", "dystopian", "cyberpunk", "time travel", "aliens", "extraterrestrial", "robots", "post-apocalyptic"]),
    ("Horror", &["horror", "ghost stories", "vampires", "zombies", "supernatural", "haunted"]),
    ("Literary Fiction", &["literary fiction", "classics", "classic literature", "fiction", "novel", "novels", "short stories", "domestic fiction", "historical fiction", "literature"]),
    ("Poetry & Drama", &["poetry", "poems", "drama", "plays", "verse"]),
    ("Children & Young Adult", &["juvenile fiction", "juvenile literature", "children's", "young adult", "picture books"]),
    ("Comics & Graphic Novels", &["comics", "graphic novels", "manga", "comic books"]),
    ("Biography & Memoir", &["biography", "autobiography", "memoir", "memoirs", "biographies", "diaries", "letters"]),
    ("History", &["history", "historical", "world war", "civilization", "ancient", "medieval", "military history", "archaeology"]),
    ("Technology & Computing", &["computer", "computers", "programming", "software", "python", "javascript", "java", "algorithms", "data science", "machine learning", "artificial intelligence", "networking", "databases", "web development", "linux", "engineering", "electronics", "cybersecurity", "operating systems", "computer science"]),
    ("Science & Nature", &["science", "physics", "chemistry", "biology", "mathematics", "astronomy", "nature", "evolution", "ecology", "geology", "natural history", "statistics", "calculus"]),
    ("Business & Economics", &["business", "economics", "finance", "investing", "investment", "management", "marketing", "entrepreneurship", "leadership", "accounting", "money", "sales"]),
    ("Self-Help & Psychology", &["self-help", "self-actualization", "personal growth", "psychology", "motivation", "success", "habits", "happiness", "mindfulness", "productivity", "relationships"]),
    ("Religion & Philosophy", &["religion", "philosophy", "spirituality", "theology", "christianity", "islam", "buddhism", "hinduism", "bible", "ethics", "meditation"]),
    ("Health & Fitness", &["health", "fitness", "medicine", "medical", "nutrition", "diet", "exercise", "yoga", "wellness", "anatomy"]),
    ("Cooking & Food", &["cooking", "cookbook", "cookery", "recipes", "baking", "food", "wine"]),
    ("Art & Design", &["art", "design", "photography", "architecture", "music", "painting", "drawing", "graphic design", "film"]),
    ("Travel", &["travel", "guidebooks", "description and travel"]),
    ("Politics & Society", &["political science", "politics", "sociology", "social science", "law", "government", "current affairs", "anthropology", "education"]),
    ("Reference & Language", &["reference", "dictionaries", "dictionary", "language", "linguistics", "grammar", "encyclopedias", "study guides", "test preparation"]),
];

type Patterns = Vec<(&'static str, Vec<(&'static str, Regex)>)>;

fn patterns() -> &'static Patterns {
    static P: OnceLock<Patterns> = OnceLock::new();
    P.get_or_init(|| {
        GENRES.iter()
            .map(|(genre, keywords)| {
                let compiled = keywords.iter()
                    .map(|k| (*k, RegexBuilder::new(&format!(r"\b{}s?\b", regex::escape(k))).case_insensitive(true).build().unwrap()))
                    .collect();
                (*genre, compiled)
            })
            .collect()
    })
}

fn overlaps() -> &'static [(Regex, &'static [&'static str])] {
    static O: OnceLock<Vec<(Regex, &'static [&'static str])>> = OnceLock::new();
    O.get_or_init(|| vec![
        (Regex::new(r"(?i)\bscience fiction\b").unwrap(), &["Science & Nature", "Literary Fiction"]),
        (Regex::new(r"(?i)\b(?:fantasy|juvenile|historical|domestic|detective|literary) fiction\b").unwrap(), &["Literary Fiction"]),
        (Regex::new(r"(?i)\bhistorical fiction\b").unwrap(), &["History"]),
    ])
}

/// The genre folder the subjects point at, or None when none matches a keyword.
pub fn classify_genres(subjects: &[String]) -> Option<String> {
    let text = subjects.join(" | ");
    let mut scores: Vec<(&'static str, f64)> = Vec::new();
    for (genre, keywords) in patterns() {
        let mut score = 0.0;
        for (keyword, pattern) in keywords {
            let hits = pattern.find_iter(&text).count();
            if hits > 0 {
                score += if keyword.contains(' ') { 1.5 } else { 1.0 } * hits.min(5) as f64;
            }
        }
        if score > 0.0 {
            scores.push((genre, score));
        }
    }
    for (phrase, genres) in overlaps() {
        let hits = phrase.find_iter(&text).count().min(5) as f64;
        for genre in *genres {
            if let Some(entry) = scores.iter_mut().find(|(g, _)| g == genre) {
                entry.1 -= hits;
            }
        }
        scores.retain(|(_, s)| *s > 0.0);
    }
    let mut best: Option<(&'static str, f64)> = None;
    for (genre, score) in scores {
        if best.map(|(_, b)| score > b).unwrap_or(true) {
            best = Some((genre, score));
        }
    }
    best.map(|(g, _)| g.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &[&str]) -> Vec<String> {
        v.iter().map(|x| x.to_string()).collect()
    }

    #[test]
    fn matches_keywords() {
        assert_eq!(classify_genres(&s(&["Fantasy fiction"])), Some("Romance & Fantasy".into()));
        assert_eq!(classify_genres(&s(&["Cooking"])), Some("Cooking & Food".into()));
        assert_eq!(classify_genres(&s(&["unclassifiable"])), None);
    }

    #[test]
    fn science_fiction_beats_bare_science() {
        assert_eq!(classify_genres(&s(&["Science fiction", "Science"])), Some("Science Fiction".into()));
    }
}
