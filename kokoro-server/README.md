---
title: Playwright Kokoro voices
emoji: 🎙️
colorFrom: indigo
colorTo: gray
sdk: docker
app_port: 7860
pinned: false
license: apache-2.0
---

Kokoro-82M text-to-speech server for the Playwright studio's free voice pool.
Set the Space secret `KOKORO_TOKEN`; Playwright sends it as a Bearer token.
Set `KOKORO_URL` (this Space's URL) and `KOKORO_TOKEN` on the Playwright service.
