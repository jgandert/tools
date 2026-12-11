# Native WAV export

Render a trusted Motif JavaScript score through the engine's scheduler, instruments, effects and master output. This optional command uses Node.js 22 or later with the native Web Audio backend. Compositions execute as local Node JavaScript with access to the current process.

From the directory containing `motif.js`, install the optional dependency and render a six-second excerpt.

```sh
npm ci --prefix tools/render-native
node tools/render-native/render.mjs examples/chiptune_1.motif.js excerpt.wav 6
```

The arguments are the song path, a new output path, total seconds and optional sample rate. The default is 48000 Hz. Supported rates are 44100, 48000 and 96000 Hz. Duration must be positive and at most 300 seconds. Whole-frame durations keep their exact frame count; a fractional final frame rounds up. Include release, delay and reverb time in that duration. Finite arrangements stop scheduling notes at their section boundaries. Ordinary repeating Track patterns fill the specified window. An `Arrange()` score exports one pass, including when its live transport options contain `{ loop: true }`; repeat its sections explicitly to print additional passes.

The output is stereo 24-bit PCM WAV with seeded triangular dither. The command reports frame count, sample rate, pre-quantization peak, RMS and how many channel samples exceeded full scale, without normalizing the mix. Existing output paths are protected from replacement. A score, sample or processor failure exits with an error.

Local sample and manifest URLs resolve beside the song. Data and Blob URLs also work. Use `Motif.schedule()` and `Arrange()` for timed changes. The command drives the audio clock explicitly and accepts `Motif.start()` in song files. Interactive pause, stop and wall-clock timers are unsupported.

Run the optional native graph, recorder and CLI checks from the same directory.

```sh
npm test --prefix tools/render-native
```
