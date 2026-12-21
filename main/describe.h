// Frame header decoder, shared by firmware and host test (host/test_describe.c). Plain C, no ESP deps.
#pragma once
#include <stdint.h>
#include <stdio.h>

#define RD16(p) ((uint16_t)((p)[0] | (p)[1] << 8))
#define APPEND(...) (n += snprintf(o + n, n < cap ? cap - n : 0, __VA_ARGS__))

// Address: short as 0x1a2b (0xffff = bcast), extended as big-endian hex (IEEE order).
static int fmt_addr(char *o, int cap, int mode, const uint8_t *p)
{
    int n = 0;
    if (mode == 2) {
        uint16_t a = RD16(p);
        return a == 0xffff ? snprintf(o, cap, "bcast") : snprintf(o, cap, "0x%04x", a);
    }
    for (int i = 7; i >= 0; i--) APPEND("%02x", p[i]);
    return n;
}

// Human-readable summary of the cleartext MAC + Zigbee NWK header. Never contains '|'.
static int describe(const uint8_t *p, int len, char *o, int cap)
{
    static const char *mac_type[] = {"BEACON", "DATA", "ACK", "CMD", "RSV", "MULTIPURPOSE", "FRAG", "EXT"};
    int n = 0;
    if (len < 3) return snprintf(o, cap, "RUNT");
    uint16_t fcf = RD16(p);
    int type = fcf & 7, sec = fcf >> 3 & 1, ackreq = fcf >> 5 & 1, pc = fcf >> 6 & 1;
    int dm = fcf >> 10 & 3, sm = fcf >> 14 & 3;
    int alen[4] = {0, -1, 2, 8}; // mode 1 reserved -> treat as malformed
    APPEND("%s seq=%u", mac_type[type], p[2]);
    if (alen[dm] < 0 || alen[sm] < 0) { APPEND(" bad-addr-mode"); return n; }
    int i = 3, need = (dm ? 2 + alen[dm] : 0) + (sm ? (pc ? 0 : 2) + alen[sm] : 0);
    if (i + need > len) { APPEND(" truncated"); return n; }
    char src[20] = "-", dst[20] = "-";
    uint16_t pan = 0xffff;
    if (dm) { pan = RD16(p + i); i += 2; fmt_addr(dst, sizeof dst, dm, p + i); i += alen[dm]; }
    if (sm) { if (!pc) { pan = RD16(p + i); i += 2; } fmt_addr(src, sizeof src, sm, p + i); i += alen[sm]; }
    if (dm || sm) APPEND(" %s>%s pan=0x%04x", src, dst, pan);
    if (ackreq) APPEND(" ackreq");
    if (sec) APPEND(" macsec");
    if (type == 3 && i < len) {
        static const char *cmds[] = {"?", "assoc-req", "assoc-resp", "disassoc", "data-req(poll)",
                                     "panid-conflict", "orphan", "beacon-req", "coord-realign", "gts-req"};
        uint8_t c = p[i];
        APPEND(" %s", c < sizeof cmds / sizeof *cmds ? cmds[c] : "cmd");
        APPEND("(0x%02x)", c);
    }
    if (type == 1 && !sec && i + 8 <= len) { // Zigbee NWK header is cleartext even when payload is encrypted
        uint16_t nfc = RD16(p + i);
        int ntype = nfc & 3, ver = nfc >> 2 & 15;
        static const char *nwk_type[] = {"data", "cmd", "rsv", "interpan"};
        if (ver == 2) {
            char nd[8], ns[8];
            fmt_addr(nd, sizeof nd, 2, p + i + 2);
            fmt_addr(ns, sizeof ns, 2, p + i + 4);
            APPEND("; NWK %s %s>%s radius=%u nseq=%u%s", nwk_type[ntype], ns, nd, p[i + 6], p[i + 7],
                   nfc >> 9 & 1 ? " encrypted" : " CLEARTEXT");
        } else {
            APPEND("; payload nwk-ver=%d (not Zigbee PRO / green power?)", ver);
        }
    }
    return n;
}
