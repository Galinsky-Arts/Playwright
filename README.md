# Playwright

Makes **audiobooks** and **full-cast radio plays** in the style of golden-age radio drama, from a one-line request or step by step.

Pipeline (each step can be **Auto** or **Manual**; Manual pauses for you to review and edit):

1. **Understand the request**: turns your instructions into a brief (work, edits, intensity, music, effects).
2. **Find the text**: Project Gutenberg, Wikisource, Internet Archive, or your own pasted/uploaded text.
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
| Voices on your own GPU (the default once enabled): Chatterbox, Dia, Orpheus | A worker you run in Kaggle, Colab or on your machine; free and unlimited (see `workers/README.md`) | `TTS_WORKER_TOKEN`; optional `GPU_REFERENCE_PROVIDER` |
| Music (default) | Public-domain library: Freesound and Wikimedia Commons through Openverse, Wikimedia Commons directly, Internet Archive (public-domain and CC0 items, and 78rpm records published before the US cutoff) | none (optional `OPENVERSE_CLIENT_ID` + `OPENVERSE_CLIENT_SECRET` for higher search limits) |
| Music (generated) | Mozart AI (Hans 2.0; the default music source once `MOZART_API_KEY` is set), Stable Audio, Google Lyria, Mureka, ElevenLabs Music / Stable Audio via fal.ai, MiniMax Music | `STABILITY_API_KEY`, `GEMINI_API_KEY`, `MUREKA_API_KEY`, `FAL_KEY`, `MINIMAX_API_KEY`, `MOZART_API_KEY` |
| Sound effects (default) | The same public-domain library (Freesound, Wikimedia Commons) | none |
| Sound effects (generated) | Stable Audio, ElevenLabs SFX, ElevenLabs SFX / Stable Audio via fal.ai | `STABILITY_API_KEY`, `ELEVENLABS_API_KEY`, `FAL_KEY` |
| Free voices (the default when any of these keys is set: each character gets one free provider and voice for the whole play, and each allowance is used up to 90%, tracked on the Costs page) | Google Chirp 3 HD / Neural2 / WaveNet, ElevenLabs free, Hume, Cartesia, Inworld, Deepgram, Rime, Azure, Speechify, Murf, Gradium, Unreal Speech, Speechmatics, Amazon Polly | `GOOGLE_TTS_API_KEY`, `ELEVENLABS_API_KEY`, `HUME_API_KEY`, `CARTESIA_API_KEY`, `INWORLD_API_KEY`, `DEEPGRAM_API_KEY`, `RIME_API_KEY`, `AZURE_SPEECH_KEY` + `AZURE_SPEECH_REGION`, `SPEECHIFY_API_KEY`, `MURF_API_KEY`, `GRADIUM_API_KEY`, `UNREAL_SPEECH_API_KEY`, `SPEECHMATICS_API_KEY`, `AWS_ACCESS_KEY_ID` + `AWS_SECRET_ACCESS_KEY` + `AWS_REGION`, `GEMINI_FREE_API_KEY` (a key from a Google project with no billing: never the paid `GEMINI_API_KEY`), `CLOUDFLARE_API_TOKEN` + `CLOUDFLARE_ACCOUNT_ID`, `KOKORO_URL` + `KOKORO_TOKEN` (see below). Override an allowance with `FREE_LIMIT_<PROVIDER>`, its renewal with `FREE_PERIOD_<PROVIDER>` (`month` or `once`), the order with `FREE_RANK_<PROVIDER>` |
| Email | Resend or any SMTP server | `RESEND_API_KEY` + `MAIL_FROM`, or `SMTP_URL` |

Music and sound effects come from the public-domain library unless a production chooses a generator. The library keeps only public-domain and CC0 recordings (set `LIBRARY_ALLOW_ATTRIBUTION=1` to also accept CC BY and CC BY-SA, with credit) and keeps a credit line for every recording it uses. Dated 78rpm records are public domain in the United States only; set `LIBRARY_US_PUBLIC_DOMAIN=0` to leave them out for worldwide distribution. `LIBRARY_SOURCES` limits the sources (a comma-separated subset of `openverse,commons,archive`). When the library has nothing that fits a cue, the cue is left silent, unless the production (or `DEFAULT_MUSIC_FALLBACK` / `DEFAULT_SFX_FALLBACK`) names a generator to make it instead. `DEFAULT_MUSIC_PROVIDER` and `DEFAULT_SFX_PROVIDER` change the default source.

## ChatGPT as the writer (MCP)

A production can have its writing and research done by ChatGPT Business instead of Anthropic: choose "ChatGPT Business" under "Writing and research done by" on the new-production form (or set `DEFAULT_LLM_PROVIDER=chatgpt`). Its writing steps (brief, source, research, speech and dialect, adapt, cast, write) then park each request as a task and wait. A ChatGPT workspace agent connected to Playwright's MCP endpoint claims each task, does it and submits the result; the step then continues by itself. `METHODS_LLM_PROVIDER=chatgpt` does the same for building Method Archive processes. The audio steps keep their few small language-model calls on Anthropic.

- Endpoint: `https://<site>/mcp` with OAuth (needed for a workspace agent's shared connection): ChatGPT discovers the sign-in, registers itself, and you approve it once with the site password; it then renews its access by itself (refresh tokens last a year). Also `https://<site>/mcp/<MCP_SECRET>` for ChatGPT's "No Auth" option, or `Authorization: Bearer <MCP_SECRET>`; those need `MCP_SECRET` (at least 24 characters).
- Tools: `claim_next_task`, `get_task`, `submit_task_result`, `release_task` (hand a task back to Anthropic), `list_waiting_tasks`, `list_productions`; for rating playwrights, `get_rating_rubric`, `list_playwrights_to_rate`, `rate_playwright`.
- Several ChatGPT accounts can share the work. Each gives its own worker name. A claim lasts 50 minutes (`MCP_CLAIM_MINUTES`), one task per worker at a time, and only the claimant can answer it, so no work is done twice. The next task comes from the production that has waited longest, so many productions are served in turn. `MCP_WORKER_HOURLY_LIMIT` optionally caps the tasks one worker finishes in an hour.
- Answers are checked against the request's JSON schema; a rejected answer comes back with the errors to fix. "Redo" on a step asks ChatGPT afresh.

Other settings: `DATABASE_URL` (Postgres), `SITE_PASSWORD`, `SESSION_SECRET`, `PUBLIC_URL`, `DEFAULT_EMAIL`, `JOB_CONCURRENCY`.
Audio is stored in Postgres (table `blobs`) and cached on local disk, so it survives restarts on hosts without a persistent disk.

## Playwright ratings

Every playwright in the Method Archive can carry a 1–100 rating: **70% Historical Impact** (consequence 40, scale 25, contribution 25, durability 10) and **30% Commercial Success** (paid demand 50, sustained demand 30, new markets 20). Each component is a score, or a range where the evidence supports only a range; a rating with a range is provisional and ranks by its middle. The full rubric is in `src/ratings.js` (and `GET /api/methods/rubric`).

- Ratings are added by ChatGPT through the MCP tools above, or with `POST /api/methods/ratings` (one rating or an array; the methods key `METHODS_API_TOKEN` works for it). A rating applies to every method of that playwright and replaces the previous one.
- The Method Archive lists playwrights by rating, impact, commercial success or name, with search and a "top N%" / minimum-rating filter. Each playwright's page shows the factor points, raw figures, key works and the evidence behind the rating.
- The playwright filter for automatic method suggestions is saved with "Use this filter for suggestions" (Method Archive) or "save as default" (new production). On the new-production form the filter can be changed for that production, and the playwright browser shows every rating, optionally with the filter applied. A rating filter leaves out playwrights not rated yet.

## Running locally

```bash
npm ci
DATABASE_URL=postgres://... FAKE_PROVIDERS=1 npm start
```

`FAKE_PROVIDERS=1` swaps every outside service for synthetic text and tones, so the whole pipeline can be tried without keys.

## Licences

The **Licences** page lists who owns the music each generator makes and whether it can be released, from each company's own terms (`src/licences.js`). Where a company licenses its API differently from its app, or a model is reached through fal rather than its maker's own API, each gets its own row.

## Kokoro: free voices with no limit

`kokoro-server/` is a small server for the open Kokoro-82M voice model (Apache-2.0), about 28 English voices, British and American. It needs about 700 MB of memory, more than the app's Render instance has, so it runs on a free Hugging Face Space (CPU basic: 2 vCPU, 16 GB):

1. On huggingface.co, create a new Space with the **Docker** SDK and **CPU basic** hardware.
2. Upload the four files in `kokoro-server/` to it.
3. In the Space's settings, add a secret `KOKORO_TOKEN` with a long random value.
4. On the Playwright service, set `KOKORO_URL` to the Space's address (`https://<user>-<space>.hf.space`) and `KOKORO_TOKEN` to the same value.

A free Space sleeps after two days without use; the first request after that waits a minute or two while it wakes. Kokoro has no allowance, so the free pool gives it whatever parts the other providers cannot carry.
