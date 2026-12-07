// Genre folders and the keywords that sort catalog subjects into them. Ported from the
// user's books-organizer CLI (fav_scripts/book-organizer): edit GENRES to rename a folder
// or add keywords. Order only breaks ties — the earlier entry wins.

export const GENRES: Record<string, string[]> = {
  "Romance & Fantasy": [
    "romance", "love stories", "fantasy", "fantasy fiction", "magic", "dragons",
    "wizards", "elves", "fairy tales", "sword and sorcery", "paranormal",
  ],
  "Mystery & Thrillers": [
    "mystery", "mysteries", "detective", "thriller", "thrillers", "suspense", "crime",
    "murder", "espionage", "spy", "police procedural", "whodunit", "noir",
  ],
  "Science Fiction": [
    "science fiction", "sci-fi", "space opera", "dystopia", "dystopian", "cyberpunk",
    "time travel", "aliens", "extraterrestrial", "robots", "post-apocalyptic",
  ],
  Horror: ["horror", "ghost stories", "vampires", "zombies", "supernatural", "haunted"],
  "Literary Fiction": [
    "literary fiction", "classics", "classic literature", "fiction", "novel", "novels",
    "short stories", "domestic fiction", "historical fiction", "literature",
  ],
  "Poetry & Drama": ["poetry", "poems", "drama", "plays", "verse"],
  "Children & Young Adult": [
    "juvenile fiction", "juvenile literature", "children's", "young adult", "picture books",
  ],
  "Comics & Graphic Novels": ["comics", "graphic novels", "manga", "comic books"],
  "Biography & Memoir": [
    "biography", "autobiography", "memoir", "memoirs", "biographies", "diaries", "letters",
  ],
  History: [
    "history", "historical", "world war", "civilization", "ancient", "medieval",
    "military history", "archaeology",
  ],
  "Technology & Computing": [
    "computer", "computers", "programming", "software", "python", "javascript", "java",
    "algorithms", "data science", "machine learning", "artificial intelligence",
    "networking", "databases", "web development", "linux", "engineering", "electronics",
    "cybersecurity", "operating systems", "computer science",
  ],
  "Science & Nature": [
    "science", "physics", "chemistry", "biology", "mathematics", "astronomy", "nature",
    "evolution", "ecology", "geology", "natural history", "statistics", "calculus",
  ],
  "Business & Economics": [
    "business", "economics", "finance", "investing", "investment", "management",
    "marketing", "entrepreneurship", "leadership", "accounting", "money", "sales",
  ],
  "Self-Help & Psychology": [
    "self-help", "self-actualization", "personal growth", "psychology", "motivation",
    "success", "habits", "happiness", "mindfulness", "productivity", "relationships",
  ],
  "Religion & Philosophy": [
    "religion", "philosophy", "spirituality", "theology", "christianity", "islam",
    "buddhism", "hinduism", "bible", "ethics", "meditation",
  ],
  "Health & Fitness": [
    "health", "fitness", "medicine", "medical", "nutrition", "diet", "exercise", "yoga",
    "wellness", "anatomy",
  ],
  "Cooking & Food": ["cooking", "cookbook", "cookery", "recipes", "baking", "food", "wine"],
  "Art & Design": [
    "art", "design", "photography", "architecture", "music", "painting", "drawing",
    "graphic design", "film",
  ],
  Travel: ["travel", "guidebooks", "description and travel"],
  "Politics & Society": [
    "political science", "politics", "sociology", "social science", "law", "government",
    "current affairs", "anthropology", "education",
  ],
  "Reference & Language": [
    "reference", "dictionaries", "dictionary", "language", "linguistics", "grammar",
    "encyclopedias", "study guides", "test preparation",
  ],
};

const PATTERNS = Object.entries(GENRES).map(([genre, keywords]) => [
  genre,
  keywords.map((keyword) => [
    keyword,
    new RegExp(`\\b${keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}s?\\b`, "gi"),
  ] as const),
] as const);

// "science fiction" also hits the bare "science", "historical fiction" the bare "history": take those back out
const OVERLAPS: [RegExp, string[]][] = [
  [/\bscience fiction\b/gi, ["Science & Nature", "Literary Fiction"]],
  [/\b(?:fantasy|juvenile|historical|domestic|detective|literary) fiction\b/gi, ["Literary Fiction"]],
  [/\bhistorical fiction\b/gi, ["History"]],
];

/** The genre folder the subjects point at, or null when none of them matches a keyword. */
export function classifyGenres(subjects: string[]): string | null {
  const text = subjects.join(" | ");
  const scores = new Map<string, number>();
  for (const [genre, keywords] of PATTERNS) {
    let score = 0;
    for (const [keyword, pattern] of keywords) {
      const hits = text.match(pattern)?.length ?? 0;
      if (hits) score += (keyword.includes(" ") ? 1.5 : 1) * Math.min(hits, 5); // phrases are more specific
    }
    if (score) scores.set(genre, score);
  }
  for (const [phrase, genres] of OVERLAPS) {
    const hits = Math.min(text.match(phrase)?.length ?? 0, 5);
    for (const genre of genres) {
      if (!scores.has(genre)) continue;
      const score = scores.get(genre)! - hits;
      if (score <= 0) scores.delete(genre);
      else scores.set(genre, score);
    }
  }
  let best: string | null = null;
  for (const [genre, score] of scores) if (!best || score > scores.get(best)!) best = genre;
  return best;
}
