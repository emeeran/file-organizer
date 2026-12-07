// xtool — tiny X11 driver for the Tauri smoke test (no xdotool available).
//   xtool find <display> <title-substring>   → "id x y w h" for each matching window
//   xtool children <display> <winid>         → "id x y w h name" for direct children
//   xtool move <display> <winid> <x> <y>     → move window
//   xtool click <display> <winid> <x> <y>    → button-1 press/release at window-relative coords
//   xtool key <display> <winid> <keysym>     → focus window + press/release keysym (e.g. Escape)
//   xtool shot <display> <winid> <out.bmp>   → 24-bit BMP screenshot of the window
//   xtool close <display> <winid>            → send WM_DELETE_WINDOW (what a WM's ✕ does)
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/extensions/XTest.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static Window find_windows(Display *d, Window w, const char *title, Window *out, int n, int cap) {
    // title == NULL → collect every window; else collect named windows containing title
    char *name = NULL;
    int hasName = XFetchName(d, w, &name) && name;
    if (!title || (hasName && strstr(name, title))) { if (n < cap) out[n] = w; n++; }
    if (hasName) XFree(name);
    Window root, parent, *kids = NULL;
    unsigned int nkids = 0;
    if (XQueryTree(d, w, &root, &parent, &kids, &nkids)) {
        for (unsigned int i = 0; i < nkids; i++) n = (int)find_windows(d, kids[i], title, out, n, cap);
        if (kids) XFree(kids);
    }
    return (Window)n;
}

static void geom(Display *d, Window w, int *x, int *y, unsigned *width, unsigned *height) {
    Window root, parent, *kids = NULL;
    unsigned int nkids = 0, bw, depth;
    XGetGeometry(d, w, &root, x, y, width, height, &bw, &depth);
    if (XQueryTree(d, w, &root, &parent, &kids, &nkids)) { if (kids) XFree(kids); }
}

int main(int argc, char **argv) {
    if (argc < 3) { fprintf(stderr, "usage: see source\n"); return 2; }
    Display *d = XOpenDisplay(argv[1]);
    if (!d) { fprintf(stderr, "cannot open display %s\n", argv[1]); return 3; }
    const char *cmd = argv[2];

    if (!strcmp(cmd, "list") && argc == 3) {
        Window hits[512] = {0};
        int n = (int)find_windows(d, DefaultRootWindow(d), NULL, hits, 0, 512);
        for (int i = 0; i < n && i < 512; i++) {
            int x, y; unsigned w, h; geom(d, hits[i], &x, &y, &w, &h);
            char *name = NULL;
            XFetchName(d, hits[i], &name);
            printf("%lu %d %d %u %u %s\n", (unsigned long)hits[i], x, y, w, h, name ? name : "");
            if (name) XFree(name);
        }
        return 0;
    }
    if (!strcmp(cmd, "find") && argc == 5) {
        Window hits[64] = {0};
        int n = (int)find_windows(d, DefaultRootWindow(d), argv[4], hits, 0, 64);
        for (int i = 0; i < n && i < 64; i++) {
            int x, y; unsigned w, h; geom(d, hits[i], &x, &y, &w, &h);
            printf("%lu %d %d %u %u\n", (unsigned long)hits[i], x, y, w, h);
        }
        return 0;
    }
    if (!strcmp(cmd, "children") && argc == 4) {
        Window root, parent, *kids = NULL; unsigned int nkids = 0;
        Window w = (Window)strtoul(argv[3], NULL, 10);
        if (XQueryTree(d, w, &root, &parent, &kids, &nkids)) {
            for (unsigned int i = 0; i < nkids; i++) {
                int x, y; unsigned cw, ch; geom(d, kids[i], &x, &y, &cw, &ch);
                char *name = NULL;
                XFetchName(d, kids[i], &name);
                printf("%lu %d %d %u %u %s\n", (unsigned long)kids[i], x, y, cw, ch, name ? name : "");
                if (name) XFree(name);
            }
            if (kids) XFree(kids);
        }
        return 0;
    }
    if (!strcmp(cmd, "move") && argc == 6) {
        Window w = (Window)strtoul(argv[3], NULL, 10);
        XMoveWindow(d, w, atoi(argv[4]), atoi(argv[5]));
        XFlush(d);
        return 0;
    }
    if (!strcmp(cmd, "click") && argc == 6) {
        Window w = (Window)strtoul(argv[3], NULL, 10);
        int x, y; unsigned cw, ch; geom(d, w, &x, &y, &cw, &ch);
        XWarpPointer(d, None, DefaultRootWindow(d), 0, 0, 0, 0, x + atoi(argv[4]), y + atoi(argv[5]));
        XSync(d, False);
        usleep(30000);
        XTestFakeButtonEvent(d, 1, True, CurrentTime);
        XSync(d, False);
        usleep(60000);
        XTestFakeButtonEvent(d, 1, False, CurrentTime);
        XSync(d, False);
        return 0;
    }
    if (!strcmp(cmd, "key") && argc == 5) {
        Window w = (Window)strtoul(argv[3], NULL, 10);
        KeySym ks = XStringToKeysym(argv[4]);
        if (!ks) { fprintf(stderr, "bad keysym %s\n", argv[4]); return 4; }
        XSetInputFocus(d, w, RevertToPointerRoot, CurrentTime);
        XSync(d, False);
        KeyCode kc = XKeysymToKeycode(d, ks);
        XTestFakeKeyEvent(d, kc, True, CurrentTime);
        XSync(d, False);
        usleep(50000);
        XTestFakeKeyEvent(d, kc, False, CurrentTime);
        XSync(d, False);
        return 0;
    }
    if (!strcmp(cmd, "shot") && argc == 5) {
        Window w = (Window)strtoul(argv[3], NULL, 10);
        int x, y; unsigned cw, ch; geom(d, w, &x, &y, &cw, &ch);
        XImage *img = XGetImage(d, w, 0, 0, cw, ch, AllPlanes, ZPixmap);
        if (!img) { fprintf(stderr, "XGetImage failed\n"); return 5; }
        FILE *f = fopen(argv[4], "wb");
        if (!f) { perror("open"); return 6; }
        unsigned row = (cw * 3 + 3) & ~3u; // BMP rows are 4-byte aligned
        unsigned data = row * ch, size = 54 + data;
        unsigned char hdr[54] = {'B','M'};
        *(unsigned *)&hdr[2] = size; *(unsigned *)&hdr[10] = 54;
        *(unsigned *)&hdr[14] = 40; *(int *)&hdr[18] = (int)cw; *(int *)&hdr[22] = (int)ch;
        *(short *)&hdr[26] = 1; *(short *)&hdr[28] = 24; *(unsigned *)&hdr[34] = data;
        fwrite(hdr, 1, 54, f);
        for (int yy = (int)ch - 1; yy >= 0; yy--) {
            for (unsigned xx = 0; xx < cw; xx++) {
                unsigned long p = XGetPixel(img, (int)xx, yy);
                fputc(p & 0xff, f); fputc((p >> 8) & 0xff, f); fputc((p >> 16) & 0xff, f);
            }
            for (unsigned p = cw * 3; p < row; p++) fputc(0, f);
        }
        fclose(f);
        XDestroyImage(img);
        return 0;
    }
    if (!strcmp(cmd, "close") && argc == 4) {
        Window w = (Window)strtoul(argv[3], NULL, 10);
        Atom wmProtocols = XInternAtom(d, "WM_PROTOCOLS", False);
        Atom wmDelete = XInternAtom(d, "WM_DELETE_WINDOW", False);
        XEvent ev = {0};
        ev.xclient.type = ClientMessage;
        ev.xclient.window = w;
        ev.xclient.message_type = wmProtocols;
        ev.xclient.format = 32;
        ev.xclient.data.l[0] = (long)wmDelete;
        ev.xclient.data.l[1] = CurrentTime;
        XSendEvent(d, w, False, NoEventMask, &ev);
        XFlush(d);
        return 0;
    }
    fprintf(stderr, "unknown/bad command\n");
    return 2;
}
