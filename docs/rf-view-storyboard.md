# RF view (V5): storyboard

Who: a technical user (RF / embedded / security research) who knows what an FFT bin, an LO and a
noise floor are, and has used SDR++, GQRX or a spectrum analyzer. Goal in this project: see
2.4 GHz activity per protocol and per channel, especially Zigbee, and judge whether a burst
is real traffic. Hardware limits that shape the UI (NOTES.md D10):

- One LO, 1950–2850 MHz, integer MHz. Up to 80 MHz shown, but only ~10–30 MHz around the LO is
  really received (the raised hump). Levels are relative dB, not dBm.
- ≤25 merged spectra/s reach the browser; the device does ~800 FFT/s but sees ~0.2 % of samples,
  so short frames are missed often. "Bursts/s" is a sampled activity index, not a packet count.
- I/Q: short bursts (≤16 k samples) on demand. No demodulation.

## Scenes

1. **Arrive.** Page opens on the whole ISM band (2440 MHz, 80 MHz span). Within a second the user
   sees a live trace, a scrolling waterfall and the channel plan under the spectrum: Wi-Fi
   1/6/11, Zigbee 11–26 and the BLE advertising channels, each in its own lane and colour.
   The toolbar answers "what am I looking at": center, span, RBW, rate, FFT size, gain,
   detector, plus a state light (streaming / no receiver / bridge offline).

2. **Declutter.** Layers panel: switch protocols on or off. Wi-Fi plan: 1/6/11 (US) or
   1/5/9/13 (EU). BLE: advertising only, or all 40 channels. Layers drive the plan lanes, the
   tint in the spectrum and the rows of the activity table at the same time.

3. **Spot.** A burst appears. Hovering anywhere gives frequency, level, offset from LO and the
   channel of every enabled protocol at that point. The activity table on the right ranks the
   same thing numerically per channel: level, noise floor, SNR, bursts/s, busy %, and a 60 s
   history strip, so a channel that is "chatty every few seconds" is visible without staring.

4. **Focus.** Click a channel in the plan or the table: it is highlighted through spectrum
   and waterfall. Double-click (or Enter on the row) tunes the LO to it, so the channel sits
   inside the real passband. Mouse wheel zooms the display around the cursor, drag pans,
   Z returns to the full span. ←/→ step the LO by 1 MHz (Shift: 10); the toolbar's digit tuner
   takes the wheel per digit.

5. **Measure.** Click puts marker 1 on the trace, Shift-click marker 2; the marker panel shows
   frequency, level and the delta. P jumps marker 1 to the peak. Peak hold and min hold
   traces show what came and went; averaging (2–16 frames) steadies the live trace. Wheel over
   the dB scale moves the reference level, Shift+wheel changes the range.

6. **Tune the receiver.** Source panel: rate/FFT profile (shows RBW), detector (peak keeps
   short bursts visible, average shows the floor), AGC or manual gain index, analog bandwidth.
   Every change is validated server-side; a refusal shows as a message, the UI re-syncs.

7. **Grab samples.** I/Q panel: capture 1 k / 4 k / 16 k samples at a chosen rate, repeat
   every 2 s if wanted. The result opens under the waterfall: I and Q envelopes, constellation,
   RMS dBFS, DC offset, clipping. Save as .cs8 for inspectrum / GNU Radio.

8. **Record.** Save the current view as PNG. The status bar keeps the evidence numbers
   (FFT/s, coverage, CPU, lost frames) and a standing reminder: raw mode is not passive, so
   it is not used for the paper's capture runs.

## Layout

```
┌ toolbar: brand │ ▶/❚❚ │ 2 4 4 0 MHz │ span  RBW  rate  FFT  gain  det │ view: full │ ● streaming ┐
├──────────────┬───────────────────────────────────────────────────┬──────────────────────────┤
│ Source       │ spectrum (trace, holds, markers, LO line)    dB  │ Channel activity          │
│ Display      │───────────────────────────────────────────── MHz │ ch MHz lvl floor SNR b/s  │
│ Layers       │ plan lanes: Wi-Fi / Zigbee / BLE                  │ busy 60s-history          │
│ Markers      │───────────────────────────────────────────────────│ grouped by protocol,      │
│ I/Q capture  │ waterfall                                   time  │ only enabled layers       │
│ Shortcuts    │───────────────────────────────────────────────────│                           │
│              │ I/Q result (after a capture)                      │                           │
├──────────────┴───────────────────────────────────────────────────┴──────────────────────────┤
│ status: device │ frames/s │ merged │ FFT/s │ coverage │ CPU │ lost │ screen │ raw mode warning │
└──────────────────────────────────────────────────────────────────────────────────────────────┘
```

## Visual rules

Instrument, not website: near-black field, flat panels separated by 1 px lines, 4 px radius,
no shadows, no blur, no animation except data. Numbers in a monospace face with tabular
figures. One UI accent (blue) for controls; protocol colours only for protocol data
(Wi-Fi sky, Zigbee orange, BLE violet); the LO line red; markers green; peak hold pink,
min hold grey. Waterfall defaults to the usual SDR ramp (black, blue, cyan, yellow, red).
