// zigsniff: passive IEEE 802.15.4 / Zigbee sniffer. Receive only — see CLAUDE.md.
// Serial protocol (NOTES.md D5):
//   F t=<sec.usec> ch=<n> rssi=<dBm> lqi=<n> len=<n> | <human description> | <hex_psdu_no_fcs>
//   S t=<sec.usec> ch=<n> rx=<n> drop=<n> sfd=<n> fail=<n> auto_ack=<on|off>
//   I <text>
// Commands: "c <11..26>" lock channel, "s [sec]" survey (dwell/ch) + lock busiest, "h" help.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include "esp_attr.h"
#include "esp_ieee802154.h"
#include "esp_timer.h"
#include "nvs_flash.h"
#include "driver/usb_serial_jtag.h"
#include "driver/usb_serial_jtag_vfs.h"
#include "describe.h"

// Private driver API (components/ieee802154/private_include/esp_ieee802154_pib.h).
// Defaults are auto-ACK ON, which in promiscuous mode ACKs *every* ACK-request frame
// on the channel. We must turn it off to stay passive.
void ieee802154_pib_set_auto_ack_tx(bool enable);
bool ieee802154_pib_get_auto_ack_tx(void);
void ieee802154_pib_set_enhance_ack_tx(bool enable);

#define SURVEY_DWELL_MS 3000 // boot default; Zigbee routers send link-status every ~15 s, use "s <sec>" for longer
#define STATUS_MS 10000

typedef struct {
    uint64_t ts;
    int8_t rssi;
    uint8_t lqi, ch, len;
    uint8_t psdu[127];
} frame_t;

static QueueHandle_t s_q;
static volatile uint8_t s_ch = 11;
static volatile uint32_t s_rx, s_drop, s_sfd, s_fail;

// Diagnostics: SFD = any 802.15.4 preamble heard; fail = frame aborted / bad CRC.
void IRAM_ATTR esp_ieee802154_receive_sfd_done(void) { s_sfd++; }
void IRAM_ATTR esp_ieee802154_receive_failed(uint16_t error) { s_fail++; }

void IRAM_ATTR esp_ieee802154_receive_done(uint8_t *frame, esp_ieee802154_frame_info_t *info)
{
    frame_t f;
    uint8_t phr = frame[0] & 0x7f;
    f.len = phr >= 2 ? phr - 2 : 0; // trailing 2 bytes are RSSI/LQI, not FCS
    memcpy(f.psdu, frame + 1, f.len);
    f.ts = info->timestamp;
    f.rssi = info->rssi;
    f.lqi = info->lqi;
    f.ch = s_ch;
    esp_ieee802154_receive_handle_done(frame);
    s_rx++;
    BaseType_t woken = pdFALSE;
    if (xQueueSendFromISR(s_q, &f, &woken) != pdTRUE) s_drop++;
    portYIELD_FROM_ISR(woken);
}

static void set_channel(uint8_t ch)
{
    s_ch = ch;
    esp_ieee802154_set_channel(ch);
    esp_ieee802154_receive(); // applies pending PIB (channel) and restarts RX
}

static void survey(uint32_t dwell_ms)
{
    uint8_t best = 11;
    uint32_t best_n = 0;
    for (uint8_t ch = 11; ch <= 26; ch++) {
        set_channel(ch);
        uint32_t start = s_rx, sfd = s_sfd;
        vTaskDelay(pdMS_TO_TICKS(dwell_ms));
        uint32_t n = s_rx - start;
        printf("I survey ch=%u frames=%lu sfd=%lu\n", ch, (unsigned long)n, (unsigned long)(s_sfd - sfd));
        if (n > best_n) best_n = n, best = ch;
    }
    set_channel(best);
    printf("I locked ch=%u\n", best);
}

static void writer_task(void *arg)
{
    static char line[160 + 2 * 127];
    frame_t f;
    for (;;) {
        xQueueReceive(s_q, &f, portMAX_DELAY);
        int n = snprintf(line, sizeof line, "F t=%llu.%06llu ch=%u rssi=%d lqi=%u len=%u | ",
                         f.ts / 1000000, f.ts % 1000000, f.ch, f.rssi, f.lqi, f.len);
        n += describe(f.psdu, f.len, line + n, 160 - n);
        if (n > 159) n = 159; // snprintf truncated: drop its NUL, keep the line intact
        n += sprintf(line + n, " | ");
        for (int i = 0; i < f.len; i++) n += sprintf(line + n, "%02x", f.psdu[i]);
        line[n++] = '\n';
        fwrite(line, 1, n, stdout);
        fflush(stdout);
    }
}

static void status_task(void *arg)
{
    for (;;) {
        vTaskDelay(pdMS_TO_TICKS(STATUS_MS));
        uint64_t t = esp_timer_get_time();
        printf("S t=%llu.%06llu ch=%u rx=%lu drop=%lu sfd=%lu fail=%lu auto_ack=%s\n", t / 1000000, t % 1000000,
               s_ch, (unsigned long)s_rx, (unsigned long)s_drop, (unsigned long)s_sfd, (unsigned long)s_fail,
               ieee802154_pib_get_auto_ack_tx() ? "ON!" : "off");
        fflush(stdout);
    }
}

static void help(void)
{
    printf("I commands: c <11-26> lock channel | s [sec] scan all channels, lock busiest | h help\n"
           "I lines: F frame | S status every 10 s | I info. F = fields | decoded header | raw hex\n");
}

void app_main(void)
{
    esp_err_t nvs = nvs_flash_init(); // PHY calibration data lives in NVS
    if (nvs == ESP_ERR_NVS_NO_FREE_PAGES || nvs == ESP_ERR_NVS_NEW_VERSION_FOUND) {
        nvs_flash_erase(); // left behind by another firmware (esp-sdr shares the NVS partition)
        nvs = nvs_flash_init();
    }
    ESP_ERROR_CHECK(nvs);
    usb_serial_jtag_driver_config_t usj = USB_SERIAL_JTAG_DRIVER_CONFIG_DEFAULT();
    ESP_ERROR_CHECK(usb_serial_jtag_driver_install(&usj));
    usb_serial_jtag_vfs_use_driver(); // blocking stdin for the command loop
    setvbuf(stdin, NULL, _IONBF, 0);

    s_q = xQueueCreate(64, sizeof(frame_t));
    ESP_ERROR_CHECK(esp_ieee802154_enable()); // resets PIB to defaults: configure after this
    ieee802154_pib_set_auto_ack_tx(false);
    ieee802154_pib_set_enhance_ack_tx(false);
    esp_ieee802154_set_promiscuous(true);
    esp_ieee802154_set_rx_when_idle(true);
    printf("I rx_start=%d\n", esp_ieee802154_receive());

    xTaskCreate(writer_task, "writer", 4096, NULL, 5, NULL);
    xTaskCreate(status_task, "status", 3072, NULL, 4, NULL);

    printf("I boot zigsniff: passive 802.15.4 sniffer, receive only, auto_ack=%s\n",
           ieee802154_pib_get_auto_ack_tx() ? "ON!" : "off");
    help();
    survey(SURVEY_DWELL_MS);

    char cmd[32];
    for (;;) { // command loop
        if (!fgets(cmd, sizeof cmd, stdin)) { vTaskDelay(pdMS_TO_TICKS(100)); continue; }
        if (cmd[0] == 'c') {
            int ch = atoi(cmd + 1);
            if (ch >= 11 && ch <= 26) { set_channel(ch); printf("I locked ch=%d\n", ch); }
            else printf("I bad channel\n");
        } else if (cmd[0] == 'h' || cmd[0] == '?') {
            help();
        } else if (cmd[0] == 's') {
            int sec = atoi(cmd + 1);
            survey(sec >= 1 && sec <= 600 ? sec * 1000 : SURVEY_DWELL_MS);
        }
        fflush(stdout);
    }
}
