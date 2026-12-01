# Playwright

Makes **audiobooks** and **full-cast radio plays** in the style of golden-age radio drama, from a one-line request or step by step.

Pipeline (each step can be **Auto** or **Manual**; Manual pauses for you to review and edit):

1. **Understand the request**: turns your instructions into a brief (work, edits, intensity, music, effects).
2. **Find the text**: Project Gutenberg (through the Gutenberg API at gutenbergapi.com when `GUTENBERG_API_KEY` is set, otherwise Gutendex and the gutenberg.org mirrors), Wikisource, Internet Archive, or your own pasted/uploaded text.
3. **Research**: the work, period, characters and how each should sound, and period-correct music (web search).
4. **Adapt the script**: a cue list of lines with delivery notes, sound effects and music cues. Your edits are applied and logged.
5. **Cast the voices**: reuses voices from the character bank, or designs new ones and saves them.
6. **Record the performance**, 7. **Sound effects**, 8. **Music**: generated clip by clip.
9. **Mix and master**: timeline layout, music ducked under speech, loudness normalised to -16 LUFS.
10. **Deliver**: emails the MP3 (or a download link if it is too large) plus a link to the studio.

The **studio** is a multitrack timeline. Click any clip to change its words or direction and re-record it, restore earlier takes, add or remove lines, effects and music, drag clips to move them, then export and email again.

## Providers

| Purpose | Providers | Environment variable |
|---|---|---|
| Language model + research | Anthropic | `ANTHROPIC_API_KEY` (`LLM_MODEL`, `RESEARCH_MODEL`) |
| Voices (design, clone, speak) | MiniMax, Fish Audio, ElevenLabs, ElevenLabs via fal.ai | `MINIMAX_API_KEY`, `FISH_AUDIO_API_KEY`, `ELEVENLABS_API_KEY`, `FAL_KEY` |
| Music | ElevenLabs Music / Stable Audio via fal.ai, MiniMax Music; Mozart AI once its early-access API is granted (apply at mozartai.com/api) | `FAL_KEY`, `MINIMAX_API_KEY`, `MOZART_API_KEY` |
| Sound effects | ElevenLabs SFX / Stable Audio via fal.ai | `FAL_KEY` |
| Public-domain texts | Gutenberg API (gutenbergapi.com, via RapidAPI); falls back to Gutendex and the gutenberg.org mirrors without a key | `GUTENBERG_API_KEY` (`GUTENBERG_API_HOST`, `GUTENBERG_API_BASE`) |
| Email | Resend or any SMTP server | `RESEND_API_KEY` + `MAIL_FROM`, or `SMTP_URL` |

Other settings: `DATABASE_URL` (Postgres), `SITE_PASSWORD`, `SESSION_SECRET`, `PUBLIC_URL`, `DEFAULT_EMAIL`, `JOB_CONCURRENCY`.
Audio is stored in Postgres (table `blobs`) and cached on local disk, so it survives restarts on hosts without a persistent disk.

## Running locally

```bash
npm ci
DATABASE_URL=postgres://... FAKE_PROVIDERS=1 npm start
```

`FAKE_PROVIDERS=1` swaps every outside service for synthetic text and tones, so the whole pipeline can be tried without keys.

## Licences

The **Licences** page lists who owns the music each generator makes and whether it can be released, from each company's own terms (`src/licences.js`). Where a company licenses its API differently from its app, or a model is reached through fal rather than its maker's own API, each gets its own row.
