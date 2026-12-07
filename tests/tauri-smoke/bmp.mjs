// Minimal 24-bit BMP reader + UI-element locator for the smoke test.
// Buttons: .primary = #2f6fed (accent blue); regular controls = 1px #e2e2e2 border.
// Everything is detected by exact-ish color scans, so click targets derive from
// the real rendered layout instead of hardcoded guesses.
import { readFileSync } from "node:fs";

export function load(path) {
  const b = readFileSync(path);
  const w = b.readUInt32LE(18), h = b.readInt32LE(22);
  const stride = (w * 3 + 3) & ~3;
  const px = (x, y) => {
    const o = 54 + (h - 1 - y) * stride + x * 3;
    return [b[o + 2], b[o + 1], b[o]]; // file order is BGR → [r,g,b]
  };
  const near = (x, y, [r, g, bl], tol = 8) => {
    const [pr, pg, pb] = px(x, y);
    return Math.abs(pr - r) <= tol && Math.abs(pg - g) <= tol && Math.abs(pb - bl) <= tol;
  };
  return { path, w, h, px, near };
}

export const BLUE = [47, 111, 237];   // --accent #2f6fed
export const BORDER = [226, 226, 226]; // --border #e2e2e2

// Rectangles of a solid color (e.g. primary buttons). Returns {x,y,w,h} list.
export function solidRects(img, color, tol = 10) {
  const seen = new Uint8Array(img.w * img.h);
  const rects = [];
  const flood = (sx, sy) => {
    let minX = sx, maxX = sx, minY = sy, maxY = sy, n = 0;
    const stack = [[sx, sy]];
    seen[sy * img.w + sx] = 1;
    while (stack.length) {
      const [x, y] = stack.pop();
      n++;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= img.w || ny >= img.h) continue;
        if (seen[ny * img.w + nx]) continue;
        if (!img.near(nx, ny, color, tol)) continue;
        seen[ny * img.w + nx] = 1;
        stack.push([nx, ny]);
      }
    }
    return { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1, n };
  };
  for (let y = 0; y < img.h; y += 2)
    for (let x = 0; x < img.w; x += 2)
      if (!seen[y * img.w + x] && img.near(x, y, color, tol)) {
        const r = flood(x, y);
        if (r.n > 200 && r.w > 8 && r.h > 8) rects.push(r); // real controls, not specks
      }
  return rects.sort((a, b) => a.y - b.y || a.x - b.x);
}

// Outlined controls (white bg + 1px border): find horizontal border segments and
// pair them up into rectangles of the given height range.
export function outlinedRects(img, box, { minHeight = 18, maxHeight = 70, minWidth = 20, color = BORDER } = {}) {
  const [x0, y0, x1, y1] = box;
  const segs = []; // {y, x0, x1}
  for (let y = y0; y < Math.min(y1, img.h); y++) {
    let runStart = -1;
    for (let x = x0; x <= x1; x++) {
      const is = x < x1 && img.near(x, y, color);
      if (is && runStart < 0) runStart = x;
      if (!is && runStart >= 0) {
        if (x - runStart >= minWidth) segs.push({ y, a: runStart, b: x - 1 });
        runStart = -1;
      }
    }
  }
  const rects = [];
  for (const s of segs) {
    // a button top edge: same-length segment ~height below
    const match = segs.find(
      (t) => t !== s && t.a >= s.a - 3 && t.a <= s.a + 3 && t.y > s.y && t.y - s.y + 1 >= minHeight && t.y - s.y + 1 <= maxHeight && Math.abs(t.b - s.a - (s.b - s.a)) < 12
    );
    if (match) {
      const r = { x: s.a, y: s.y, w: s.b - s.a + 1, h: match.y - s.y + 1 };
      if (!rects.some((q) => Math.abs(q.x - r.x) < 6 && Math.abs(q.y - r.y) < 6)) rects.push(r);
    }
  }
  return rects.sort((a, b) => a.y - b.y || a.x - b.x);
}

export const center = (r) => [r.x + (r.w >> 1), r.y + (r.h >> 1)];
