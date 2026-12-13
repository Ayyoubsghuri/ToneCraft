# ToneCraft — Vocal Mix & Master Studio

Turn a raw phone vocal recorded over a beat into a clean, mixed and mastered song, entirely in the browser.
It is a static frontend with no backend: audio never leaves the user's device, and it deploys to Vercel (or any static host) as-is.

```bash
npm install
npm run dev       # http://localhost:5173
npm run build     # type-check + production build into dist/
```

**Deploy to Vercel:** import the repo. `vercel.json` already sets the Vite framework, `npm run build` and `dist/`.

### Finish track (one tap)

**✦ Finish track** in the top bar gives two choices:
- **Use my originals:** a 24-bit / 48 kHz WAV of the vocal and beat as recorded.
- **Enhance this track:** runs the real chain in order, then delivers a 24-bit / 48 kHz WAV ready for a distributor.
  1. Smart Assist (AI noise reduction, EQ, compression, de-essing)
  2. Optional pitch correction in the detected key
  3. Loudness-based vocal balance
  4. Mastering to −14 LUFS / −1 dBTP

It's free and runs on the device.

**Finished song mode** (Files → *Finished song*): upload a complete mix instead of separate vocal and beat.
- ToneCraft measures the song's 1/3-octave tonal balance, loudness range and mid/side stereo energy.
- It then sets the master chain automatically:
  - 4-band master EQ toward a target: your reference track if loaded, otherwise a generic average of commercial masters. It corrects ~70% of the difference, at most ±4 dB.
  - Multiband and glue compression sized to the loudness range (lighter for songs that are already loud).
  - Stereo width.
  - −14 LUFS / −1 dBTP via the LUFS optimizer.
- Output is a 24-bit / 48 kHz WAV. Every decision is listed and stays editable on the Master tab.
- Vocal-only tools (noise reduction, de-essing, tuning) are not applied to a full mix.

### Standalone desktop app (Windows / macOS / Linux)

`electron/main.cjs` wraps the same studio in Electron. The whole app is bundled inside the installer and served from a private `app://` scheme, so it **does not depend on Vercel or any server** and works fully offline.
- **No title bar:** the window has no OS title bar. ToneCraft's top bar is the header (drag it to move the window) and the native minimize, maximize and close buttons sit in its corner.
- **Releases:** pushing a tag such as `v1.1.0` (or running the workflow manually, which uses the `package.json` version) runs `.github/workflows/desktop-release.yml`. It builds on real Windows, macOS and Linux machines and publishes a GitHub Release with:
  - Windows installer and portable `.exe`
  - macOS universal `.dmg` (+ `.zip` for the updater)
  - Linux `.AppImage` / `.deb`
  - `latest*.yml` + `.blockmap` update manifests
- **Auto-updates** (`electron-updater`): the installed app checks GitHub Releases at launch and every 4 hours. This is the only network request it makes.
  - **Windows installer and Linux AppImage/deb:** download the update in the background, then offer *Restart & update*.
  - **macOS and portable `.exe`:** self-updating needs a code-signed app or an installer, so these show a notice with a download link instead.
- **Microphone:** permission is granted for audio capture only. On macOS the system asks once.

```bash
npm run desktop      # run the desktop app locally
npm run dist:win     # build installers locally (Windows builds need Windows or Wine)
npm run dist:mac
npm run dist:linux
```

### Installable web app (from the Vercel site)

ToneCraft is an installable Progressive Web App:
- **Install:** in Chrome or Edge on Windows, macOS, Linux or ChromeOS, click **⤓ Install app** in the top bar (or the install icon in the address bar). It opens in its own window with a Start-menu / Dock icon.
- **No Windows title bar:** the app uses *Window Controls Overlay*, so ToneCraft's own top bar is the window header. Drag it to move the window; the minimize, maximize and close buttons sit in its right corner.
- **Works offline:** a service worker caches the app. Since all processing is local, the installed studio runs without a connection.
- **Updates:** every Vercel deploy reaches installed apps automatically on their next launch.
- **Mobile:** on Android (Chrome) use *Install app*; on iOS use Safari → Share → *Add to Home Screen*.

## What's real, and where it runs

Every feature does actual signal processing. Nothing is simulated.

| Feature | Technology | Runs |
|---|---|---|
| Decode WAV / MP3 / M4A-AAC / FLAC / OGG / Opus | Browser codecs (`decodeAudioData`), resampled to 48 kHz | Browser |
| **AI noise reduction** | [RNNoise](https://jmvalin.ca/demo/rnnoise/), a recurrent neural network trained on speech + noise, compiled to WebAssembly (`@shiguredo/rnnoise-wasm`); latency-compensated, wet/dry amount | Web Worker |
| Clarity / harshness control | Dynamic EQ (2–5 kHz band, cuts only when it pokes out relative to the full voice) | AudioWorklet |
| EQ (low-cut, body, mud, presence, air) | Native `BiquadFilterNode`s; the curve is drawn with the Web Audio spec formulas | Web Audio |
| Compression | Native `DynamicsCompressorNode` + make-up gain | Web Audio |
| De-essing | Split-band de-esser with relative sibilance detection | AudioWorklet |
| Pitch correction (optional) | YIN pitch tracking (FFT-accelerated, octave-error repair) → scale snapping with strength & retune speed → TD-PSOLA resynthesis with waveform-locked pitch marks; only voiced notes are resynthesised, so breaths and consonants pass through untouched | Web Worker |
| Key detection | Pitch-class histogram vs. Krumhansl key profiles | Web Worker |
| Reverb / delay | Convolution reverb (synthetic room IR with frequency-dependent decay); tempo-synced delay with filtered feedback | Web Audio |
| **Auto-sync** | Weighted GCC-PHAT cross-correlation finds the beat "bleed" inside the phone recording, so alignment is sample-accurate | Web Worker |
| Tempo detection | Spectral-flux onset envelope + autocorrelation | Web Worker |
| Smart Assist | Measures the vocal's long-term spectrum, dynamics, sibilance and noise floor, then sets EQ/comp/de-ess/denoise against a reference balance | Web Worker |
| Auto-balance | Renders vocal and beat stems, measures loudness, sets the vocal fader | Offline render |
| Mastering | Tone shelves → glue compression → M/S stereo width → drive → **true-peak look-ahead limiter** (4× oversampled detection) | AudioWorklet |
| Loudness optimization | Iteratively renders the full master and measures **ITU-R BS.1770-4 / EBU R128** integrated LUFS until it is within ±0.3 LU of the target | Offline render + Worker |
| Before / After | Both paths play at the same time and you crossfade between them. A latency-compensated, loudness-matched original gives a fair comparison | Web Audio |
| **Recording** | `getUserMedia` with echo cancellation, noise suppression and AGC **off** → `recorder` AudioWorklet that captures sample-stamped blocks while the beat plays. The take is placed by subtracting the reported output + input latency, plus an optional calibration offset | AudioWorklet |
| Cut / trim / fade, loop, undo/redo | Non-destructive gain envelope (8 ms equal-power crossfades at cut edges); loop region on the ruler; parameter history with gesture coalescing | Browser |
| Project files | `.tonecraft` container: settings JSON plus the original audio files, so a session reopens anywhere | Browser |
| Noise gate | Downward expander with hysteresis and hold | AudioWorklet |
| Breath control | RNNoise's voice-activity output drives a look-ahead gain (breaths and mouth noise between words are turned down) | Web Worker |
| Saturation / doubler | 4× oversampled tanh waveshaper with dry/wet mix; two LFO-modulated short delays panned L/R | Web Audio |
| Master EQ + multiband | Shelf / bell / bell / shelf, then a 3-band compressor on Linkwitz-Riley 4th-order crossovers (phase-matched; sums flat to ±0.01 dB, true bypass when off) | Web Audio |
| Reference A/B + tonal balance | A reference song plays in sync, loudness-matched to your master (BS.1770). 1/3-octave long-term spectra of both are overlaid | Web Audio + Worker |
| Pitch graph | Detected f0 (YIN) and the corrected pitch plotted against the scale's note rows | Canvas |
| Export | Offline render through the *identical* graph → WAV 16-bit (TPDF dither) / 24-bit / 32-bit float, or MP3 via LAME (`@breezystack/lamejs`) | Worker |

The instrumental is never filtered or re-encoded on its own path. It only gets gain, pan and the shared master bus.

The preview (real-time `AudioContext`) and the export (`OfflineAudioContext`) are built by the same `buildGraph()` function and use the same AudioWorklets. What you hear is what you export.

### Verified

Verified with synthetic test material:
- Loudness meter: a −20 dBFS 997 Hz stereo sine reads −20.0 LUFS.
- Auto-sync: recovered a planted −1.300 s offset exactly.
- Pitch: a 30-cent-sharp A4 (447.6 Hz) is corrected to 440.3 Hz.
- RNNoise: attenuated pure noise by ~45 dB.
- Multiband crossover: steady tones from 40 Hz to 12 kHz pass at the same level (±0.01 dB).
- Recording (Chromium fake microphone): the take is placed with latency compensation; projects reopen with audio, offset and edits intact.
- Exports: ffmpeg's `ebur128` filter independently confirms the integrated loudness and true-peak ceiling.

## What would need external AI services

None of these are required for the studio to work. They are possible upgrades beyond what runs well on-device today:

- **Stem separation** (e.g. removing beat bleed or backing music from the vocal). Needs large models like Demucs / MDX-Net. This is GPU-class work: hosted APIs (LALAL.AI, AudioShake, Music.AI) or a self-hosted GPU server.
- **Generative speech/vocal restoration** (de-reverb of bad rooms, "studio-quality" regeneration, bandwidth extension). Examples: Adobe Podcast Enhance, Auphonic, Dolby.io-class APIs. RNNoise removes noise but cannot remove room reverb or regenerate missing frequencies.
- **Reference-track / genre-trained AI mastering** (LANDR, eMastered-style). The mastering here is deterministic DSP with measured loudness targets.
- **Formant-aware, note-editing pitch correction** (Melodyne-style). PSOLA here is good for gentle-to-hard tuning of monophonic vocals.

Adding any of these would require a backend (to hold API keys) and uploading the user's audio.

## Project layout

```
public/manifest.webmanifest, sw.js        Installable app manifest (Window Controls Overlay) + offline service worker
public/worklets/tonecraft-processors.js   AudioWorklets: dynamic-band (de-esser, harshness), true-peak limiter, gate, recorder
src/audio/params.ts                       Session parameters, defaults, presets
src/audio/graph.ts                        Shared real-time/offline processing graph
src/audio/engine.ts                       Decoding, transport, metering, offline render, loudness optimizer, export
src/audio/dsp.worker.ts                   Worker entry for heavy DSP
src/audio/dsp/                            fft, biquad, loudness (BS.1770), denoise (RNNoise), pitch (YIN+PSOLA),
                                          breath, sync (GCC-PHAT), tempo, analysis + tonal balance, encode (WAV/MP3)
src/ui/                                   Timeline, knobs, EQ display, meters, panels, studio tools, export dialog
electron/main.cjs, preload.cjs            Desktop shell: app:// scheme, frameless window, mic permission, auto-update
```

Keyboard: `Space` play/pause · `B` before/after · `R` reference · `L` loop · `X` cut the vocal in the selection · `Ctrl/⌘+Z` undo · `Ctrl/⌘+Shift+Z` redo · `Ctrl/⌘+S` save project · `Enter` / `Home` back to start. Knobs: drag (Shift = fine), mouse wheel, double-click to reset, click the value to type a number.
