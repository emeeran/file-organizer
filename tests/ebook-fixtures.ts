// Minimal ebook files for tests: a ZIP laid out like an EPUB, a MOBI carrying EXTH records,
// and a one-page PDF with a Title/Author info dictionary.
import { crc32, deflateRawSync } from "node:zlib";

/** Smallest valid ZIP, laid out like an EPUB: "mimetype" stored, every other entry deflated. */
export function zip(files: Record<string, string>, comment = ""): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const nameBuf = Buffer.from(name);
    const stored = name === "mimetype";
    const data = stored ? Buffer.from(text) : deflateRawSync(Buffer.from(text));
    const checksum = crc32(Buffer.from(text));
    const method = stored ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50);
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(text.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(method, 10);
    entry.writeUInt32LE(checksum, 16);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(text.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);

    locals.push(local, nameBuf, data);
    central.push(entry, nameBuf);
    offset += local.length + nameBuf.length + data.length;
  }
  const directory = Buffer.concat(central);
  const count = Object.keys(files).length;
  const archiveComment = Buffer.from(comment);
  const end = Buffer.alloc(22 + archiveComment.length);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(archiveComment.length, 20);
  archiveComment.copy(end, 22);
  return Buffer.concat([...locals, directory, end]);
}

/** An EPUB with the given metadata and one chapter (`chapter` is the chapter's text). */
export function epub(
  subjects: string[] = [],
  meta: { title?: string; author?: string; isbn?: string } = {},
  chapter = "Once upon a time"
): Buffer {
  return zip({
    mimetype: "application/epub+zip",
    "META-INF/container.xml":
      '<?xml version="1.0"?><container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
    "OEBPS/content.opf":
      '<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata>' +
      (meta.title ? `<dc:title>${meta.title}</dc:title>` : "") +
      (meta.author ? `<dc:creator>${meta.author}</dc:creator>` : "") +
      (meta.isbn ? `<dc:identifier>urn:isbn:${meta.isbn}</dc:identifier>` : "") +
      subjects.map((s) => `<dc:subject>${s}</dc:subject>`).join("") +
      '</metadata><manifest><item id="ch1" href="ch1.xhtml" media-type="application/xhtml+xml"/></manifest>' +
      "<spine><itemref idref=\"ch1\"/></spine></package>",
    "OEBPS/ch1.xhtml": `<html><body><p>${chapter}</p></body></html>`,
  });
}

/** A MOBI/AZW: PDB header, record list, record 0 = PalmDOC + MOBI header + EXTH, one text record.
 *  `records` maps EXTH record types to their text (100 author, 104 ISBN, 105 subject, 503 title). */
export function mobi(records: Record<number, string>): Buffer {
  const exth = Buffer.alloc(12);
  exth.write("EXTH", 0, "latin1");
  exth.writeUInt32BE(Object.keys(records).length, 8);
  const list: Buffer[] = [];
  for (const [type, value] of Object.entries(records)) {
    const data = Buffer.from(value, "utf8");
    const record = Buffer.alloc(8 + data.length);
    record.writeUInt32BE(Number(type), 0);
    record.writeUInt32BE(record.length, 4);
    data.copy(record, 8);
    list.push(record);
  }
  const all = Buffer.concat([exth, ...list]);
  all.writeUInt32BE(all.length, 4);

  const header = Buffer.alloc(0xf8); // PalmDOC header (16) + MOBI header (232)
  header.write("MOBI", 16, "latin1");
  header.writeUInt32BE(232, 20);
  header.writeUInt32BE(0x40, 0x80); // 0x40 = has an EXTH header

  const text = Buffer.from("Once upon a time");
  const first = 78 + 2 * 8; // two records listed right after the 78-byte PDB header
  const second = first + header.length + all.length;
  const buf = Buffer.alloc(second + text.length);
  buf.write("Book", 0, "latin1");
  buf.write("BOOK", 60, "latin1"); // type, then creator: together the "BOOKMOBI" signature
  buf.write("MOBI", 64, "latin1");
  buf.writeUInt16BE(2, 76);
  buf.writeUInt32BE(first, 78);
  buf.writeUInt32BE(second, 86);
  header.copy(buf, first);
  all.copy(buf, first + header.length);
  text.copy(buf, second);
  return buf;
}

/** A one-page PDF whose info dictionary carries the title and author, and whose page shows `text`. */
export function pdf(title: string, author: string, text = "Hello"): Buffer {
  const stream = `BT /F1 18 Tf 20 40 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Title (${title}) /Author (${author}) >>`,
  ];
  const parts = ["%PDF-1.4\n"];
  const offsets: number[] = [];
  let length = Buffer.byteLength(parts[0]);
  objects.forEach((object, i) => {
    offsets.push(length);
    const part = `${i + 1} 0 obj\n${object}\nendobj\n`;
    parts.push(part);
    length += Buffer.byteLength(part);
  });
  const xref = length;
  parts.push(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`);
  parts.push(...offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`));
  parts.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.from(parts.join(""), "latin1");
}
