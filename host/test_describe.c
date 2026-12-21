// Host check for main/describe.h: cc -Wall -I main host/test_describe.c -o /tmp/td && /tmp/td
#include <assert.h>
#include <string.h>
#include "describe.h"

static const char *d(const uint8_t *p, int len)
{
    static char o[160];
    int n = describe(p, len, o, sizeof o);
    assert(n < (int)sizeof o && !strchr(o, '|'));
    return o;
}

int main(void)
{
    // Zigbee data: MAC 0x1a2b->0x0000 PAN 0x1234, NWK data 0x1a2b->0x0000 encrypted
    const uint8_t zb[] = {0x61, 0x88, 0x2a, 0x34, 0x12, 0x00, 0x00, 0x2b, 0x1a, 0x08, 0x02, 0x00, 0x00, 0x2b, 0x1a, 0x1e, 0x07, 0xaa};
    assert(!strcmp(d(zb, sizeof zb), "DATA seq=42 0x1a2b>0x0000 pan=0x1234 ackreq; NWK data 0x1a2b>0x0000 radius=30 nseq=7 encrypted"));
    const uint8_t ack[] = {0x02, 0x00, 0x2a};
    assert(!strcmp(d(ack, 3), "ACK seq=42"));
    // MAC cmd data request (sleepy end device poll): dst short, src ext
    const uint8_t poll[] = {0x63, 0xc8, 0x05, 0x34, 0x12, 0x00, 0x00, 1, 2, 3, 4, 5, 6, 7, 8, 0x04};
    assert(!strcmp(d(poll, sizeof poll), "CMD seq=5 0807060504030201>0x0000 pan=0x1234 ackreq data-req(poll)(0x04)"));
    assert(!strcmp(d(zb, 6), "DATA seq=42 truncated"));
    assert(!strcmp(d(zb, 2), "RUNT"));
    const uint8_t bad[] = {0x41, 0x04, 0x01, 0, 0, 0, 0}; // dst mode 1 = reserved
    assert(!strcmp(d(bad, sizeof bad), "DATA seq=1 bad-addr-mode"));
    char tiny[8]; // output must stay bounded and NUL-terminated
    describe(zb, sizeof zb, tiny, sizeof tiny);
    assert(strlen(tiny) == 7);
    puts("ok");
}
