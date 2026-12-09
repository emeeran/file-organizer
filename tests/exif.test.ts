import path from "node:path";
import { describe, expect, it } from "vitest";
import { normalize, photoGroup, readNative, videoLocalTime } from "../src/main/exif";
import type { FileInfo } from "../src/main/types";

// Same fixtures as the Rust tests in src-tauri/src/exif.rs — keep the two in step.
const dir = path.join(__dirname, "fixtures", "media");
const read = (name: string) => readNative(path.join(dir, name), path.extname(name).slice(1));

describe("native metadata", () => {
  it("reads JPEG date, GPS and camera", async () => {
    const v = await read("gps.jpg");
    expect(v?.DateTimeOriginal).toBe("2021:07:04 10:15:00");
    expect(v?.GPSLatitude).toBeCloseTo(48.8584, 4);
    expect(v?.GPSLongitude).toBeCloseTo(2.2945, 4);
    expect(v?.Make).toBe("TestCam");
    expect(v?.Model).toBe("Model X");
  });

  it("signs southern/western coordinates negative", async () => {
    const v = await read("south-west.jpg");
    expect(v?.GPSLatitude).toBeCloseTo(-33.8688, 4);
    expect(v?.GPSLongitude).toBeCloseTo(-70.6693, 4);
  });

  it("drops placeholder dates and 0,0 GPS", async () => {
    const z = await read("zero-date.jpg");
    expect(z).not.toBeNull();
    expect(z?.DateTimeOriginal).toBeUndefined();
    const n = await read("null-island.jpg");
    expect(n?.GPSLatitude).toBeUndefined();
    expect((await read("date-only.jpg"))?.DateTimeOriginal).toBe("2020:02:29 08:00:00");
  });

  it("reads Android MP4: UTC mvhd date + ©xyz GPS", async () => {
    const v = await read("android.mp4");
    expect(v?.DateTimeOriginal).toBe(videoLocalTime("2021-07-04T08:15:00Z"));
    expect(v?.GPSLatitude).toBeCloseTo(48.8584, 4);
    expect(v?.GPSLongitude).toBeCloseTo(2.2945, 4);
  });

  it("reads iPhone MOV: offset-aware creationdate wins over mvhd", async () => {
    const v = await read("iphone.mov");
    expect(v?.DateTimeOriginal).toBe("2021:07:04 10:15:00");
    expect(v?.GPSLatitude).toBeCloseTo(-33.8688, 4);
    expect(v?.GPSLongitude).toBeCloseTo(-70.6693, 4);
    expect(v?.Make).toBe("Apple");
  });

  it("finds nothing useful in a PNG without metadata", async () => {
    const v = await read("no-exif.png");
    expect(v?.DateTimeOriginal ?? v?.GPSLatitude).toBeUndefined();
  });

  it("returns null for unsupported or missing files", async () => {
    expect(await readNative(path.join(dir, "nope.jpg"), "jpg")).toBeNull();
    expect(await readNative(path.join(dir, "gps.jpg"), "mp3")).toBeNull();
  });
});

describe("normalize", () => {
  it("cleans exiftool output the same way", () => {
    const v = normalize({ DateTimeOriginal: "0000:00:00 00:00:00", CreateDate: "2021:07:04 08:15:00", CreationDate: "2021:07:04 10:15:00+02:00", GPSLatitude: 0, GPSLongitude: 0 });
    expect(v).toEqual({ DateTimeOriginal: "2021:07:04 10:15:00" });
    expect(normalize({ CreateDate: "1904:01:01 00:00:00" }).DateTimeOriginal).toBeUndefined();
  });

  it("keeps the shooting offset for offset-aware video dates", () => {
    expect(videoLocalTime("2021-07-04T10:15:00+02:00")).toBe("2021:07:04 10:15:00");
  });
});

describe("photoGroup", () => {
  const file = (name: string): FileInfo => ({
    path: path.join(dir, name), dir, name: path.parse(name).name, ext: path.extname(name).slice(1),
    type: "photo", size: 0, mtime: 0, ctime: 0, atime: 0, isDir: false,
  });
  it("groups by native metadata", async () => {
    expect(await photoGroup(dir, file("gps.jpg"), "city")).toBe("Paris");
    expect(await photoGroup(dir, file("gps.jpg"), "month")).toBe("2021-07");
    expect(await photoGroup(dir, file("null-island.jpg"), "country")).toBe("No GPS");
  });
});
