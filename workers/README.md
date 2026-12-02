# GPU voice worker (Chatterbox, Dia, Orpheus)

Lines voiced with Chatterbox (the default), Dia or Orpheus are spoken by a worker you run
wherever a GPU is free. The app queues each line; the worker asks for work, speaks it and
sends the audio back; the production carries on by itself. Nothing has to reach the worker,
so it runs inside a Kaggle or Colab notebook as well as on your own machine.

Voices: Chatterbox and Dia speak in the voice of a reference recording. Casting designs each
character's voice once with a paid design provider (`GPU_REFERENCE_PROVIDER`, or the first of
ElevenLabs, MiniMax, ElevenLabs via fal.ai, Fish Audio that has a key) and keeps that sample as
the reference, so you pay once per character and every line after that is free. In the studio,
right-click a line, then "Perform this voice on your GPU worker", to make a Chatterbox or Dia
version of any voice that has a sample. Orpheus has eight built-in voices (tara, leah, jess,
mia, zoe; leo, dan, zac).

## 1. Turn the worker on in the app

On the Playwright service (Render, Environment), set `TTS_WORKER_TOKEN` to a long random value
(at least 24 characters; for example the output of `openssl rand -hex 24`). Keep it secret: it
lets a worker deliver audio. Chatterbox becomes the default voice for new productions unless
`DEFAULT_VOICE_PROVIDER` names another.

## 2. Run the worker on Kaggle (free GPU, about 30 hours a week)

1. Kaggle → Create → New notebook → File → Import notebook → upload `kaggle_worker.ipynb`.
2. Settings (right panel): Accelerator **GPU T4 x2** (or P100), Internet **on**. Kaggle asks for
   phone verification the first time you turn on a GPU or the internet.
3. Add-ons → Secrets: add `PLAYWRIGHT_URL` (e.g. `https://playwright-studio-bh66.onrender.com`)
   and `TTS_WORKER_TOKEN` (the same value as on Render), and attach both to the notebook.
4. To speak a whole production without keeping the browser open, use **Save Version → Save &
   Run All (Commit)**: it runs in the background for up to 12 hours. `MAX_MINUTES` in the last
   cell stops it earlier. Or run the cells interactively.

The first run installs the models (about 10 minutes); each engine loads when it is first needed.

## Colab or your own machine

Colab: open `kaggle_worker.ipynb`, set Runtime → GPU, and replace the secrets cell with
`os.environ['PLAYWRIGHT_URL'] = '...'` and `os.environ['TTS_WORKER_TOKEN'] = '...'` (or Colab's
`userdata`). Your own machine with an NVIDIA GPU (8 GB or more):

    pip install chatterbox-tts "setuptools<81"
    pip install --no-deps git+https://github.com/nari-labs/dia.git
    pip install descript-audio-codec snac faster-whisper
    pip install "protobuf>=5,<7"
    PLAYWRIGHT_URL=https://... TTS_WORKER_TOKEN=... python workers/tts_worker.py

The order matters: Dia's audio codec pulls in an old protobuf that Chatterbox cannot use, so
protobuf is upgraded last. If torchvision is installed for a different PyTorch (Kaggle's image has
one), remove it (`pip uninstall torchvision`): Chatterbox pins PyTorch 2.6 and nothing here needs it. Dia is installed without its own version pins (it runs with
Chatterbox's numpy and transformers).

## Settings

`ENGINES` (default `chatterbox,dia,orpheus`), `WORKER_NAME`, `MAX_JOBS`, `MAX_MINUTES`,
`KEEP_MODELS=1` (keep every model loaded; automatic with 24 GB or more), `ORPHEUS_MODEL`
(default `unsloth/orpheus-3b-0.1-ft`, an ungated Apache-2.0 copy of Canopy Labs' model).
A line a worker claimed but did not finish within 15 minutes (`TTS_CLAIM_MINUTES` on the
server) goes back to the queue; after three tries it fails and shows in the studio.

Studio requests and auditions are spoken before a production's bulk lines.
