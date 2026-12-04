#!/usr/bin/env python3
"""Playwright GPU voice worker: Chatterbox, Dia and Orpheus.

Asks the Playwright app for lines to speak, speaks them with an open voice model on this
machine's GPU (or CPU, slowly), and sends the audio back. Run it wherever a GPU is free: a
Kaggle or Colab notebook (see workers/README.md and workers/kaggle_worker.ipynb), or any
machine with an NVIDIA card. Several workers can run at once; each line is claimed by one.

Settings (environment variables):
  PLAYWRIGHT_URL     the app's address, e.g. https://playwright-studio-bh66.onrender.com
  TTS_WORKER_TOKEN   the same token as on the app's server (at least 24 characters)
  ENGINES            which engines to run (default: chatterbox,dia,orpheus)
  WORKER_NAME        a name for this worker (default: the machine's name)
  KEEP_MODELS        1 keeps every loaded model in memory; by default only the engine in use
                     stays loaded when the GPU has less than 24 GB
  MAX_JOBS / MAX_MINUTES   stop after this many lines or minutes (default: run until stopped)
"""
import gc, io, json, os, random, socket, sys, tempfile, time, traceback

import numpy as np
import requests
import soundfile as sf
import torch

URL = os.environ.get("PLAYWRIGHT_URL", "").rstrip("/")
TOKEN = os.environ.get("TTS_WORKER_TOKEN", "")
ENGINES = [e.strip() for e in os.environ.get("ENGINES", "chatterbox,dia,orpheus").split(",") if e.strip()]
NAME = os.environ.get("WORKER_NAME") or socket.gethostname()
MAX_JOBS = int(os.environ.get("MAX_JOBS", "0") or 0)
MAX_MINUTES = float(os.environ.get("MAX_MINUTES", "0") or 0)
DEVICE = "cuda" if torch.cuda.is_available() else "cpu"
GPU_GB = torch.cuda.get_device_properties(0).total_memory / 1e9 if DEVICE == "cuda" else 0
KEEP = os.environ.get("KEEP_MODELS") == "1" or GPU_GB >= 24
H = {"Authorization": f"Bearer {TOKEN}"}
TMP = tempfile.mkdtemp(prefix="pw-worker-")


def say(*a):
    print(time.strftime("%H:%M:%S"), *a, flush=True)


# ------------------------------------------------------------------ models (loaded when first needed)
models = {}


def unload_others(keep):
    if KEEP:
        return
    for k in [k for k in models if k != keep]:
        say(f"unloading {k} to free memory")
        del models[k]
    gc.collect()
    if DEVICE == "cuda":
        torch.cuda.empty_cache()
    else:
        # On a CPU, freed model memory stays with the process unless it is handed back.
        try:
            import ctypes
            ctypes.CDLL("libc.so.6").malloc_trim(0)
        except Exception:
            pass


def chatterbox():
    if "chatterbox" not in models:
        unload_others("chatterbox")
        from chatterbox.tts import ChatterboxTTS
        say("loading Chatterbox")
        models["chatterbox"] = ChatterboxTTS.from_pretrained(device=DEVICE)
    return models["chatterbox"]


def dia():
    if "dia" not in models:
        unload_others("dia")
        from dia.model import Dia
        say("loading Dia")
        models["dia"] = Dia.from_pretrained("nari-labs/Dia-1.6B-0626", compute_dtype="float16" if DEVICE == "cuda" else "float32", device=torch.device(DEVICE))
    return models["dia"]


def orpheus():
    if "orpheus" not in models:
        unload_others("orpheus")
        from transformers import AutoTokenizer, AutoModelForCausalLM
        from snac import SNAC
        say("loading Orpheus")
        repo = os.environ.get("ORPHEUS_MODEL", "unsloth/orpheus-3b-0.1-ft")
        tok = AutoTokenizer.from_pretrained(repo)
        model = AutoModelForCausalLM.from_pretrained(repo, torch_dtype=torch.float16 if DEVICE == "cuda" else torch.bfloat16, low_cpu_mem_usage=True).to(DEVICE)
        snac = SNAC.from_pretrained("hubertsiuzdak/snac_24khz").eval().to(DEVICE)
        models["orpheus"] = (tok, model, snac)
    return models["orpheus"]


whisper_model = None


def transcribe(path):
    """Dia needs the words of its reference recording; when the app does not know them, hear them."""
    global whisper_model
    if whisper_model is None:
        from faster_whisper import WhisperModel
        whisper_model = WhisperModel("base.en", device=DEVICE, compute_type="float16" if DEVICE == "cuda" else "int8")
    # Whisper gets the audio already decoded (16 kHz mono through ffmpeg): its own file reader
    # uses PyAV and fails on newer PyAV releases (Kaggle's) with "unexpected keyword argument
    # 'metadata_errors'".
    wav16 = path + ".16k.wav"
    os.system(f"ffmpeg -v error -y -i '{path}' -ac 1 -ar 16000 '{wav16}'")
    audio, _ = sf.read(wav16, dtype="float32")
    segs, _ = whisper_model.transcribe(np.asarray(audio, dtype=np.float32).reshape(-1))
    return " ".join(s.text.strip() for s in segs)


# ------------------------------------------------------------------ references (cached on disk)
refs = {}


def reference(voice):
    key = voice.get("ref")
    if not key:
        raise RuntimeError("this voice has no reference recording")
    if key not in refs:
        r = requests.get(URL + voice["ref_url"], headers=H, timeout=120)
        r.raise_for_status()
        raw = os.path.join(TMP, f"ref-{len(refs)}{os.path.splitext(key)[1] or '.mp3'}")
        with open(raw, "wb") as f:
            f.write(r.content)
        # Models take a mono WAV; the first 12 seconds are enough for the voice.
        wav = raw + ".wav"
        os.system(f"ffmpeg -v error -y -i '{raw}' -t 12 -ac 1 -ar 24000 '{wav}'")
        refs[key] = {"path": wav if os.path.exists(wav) else raw, "text": voice.get("text") or ""}
    return refs[key]


# ------------------------------------------------------------------ speaking
# Chatterbox has no text directions; its "exaggeration" carries the emotion (and a lower
# cfg_weight keeps the pace natural when it is high).
EXAGGERATION = {"angry": 0.85, "fearful": 0.8, "surprised": 0.75, "disgusted": 0.7, "sad": 0.6, "happy": 0.6, "neutral": 0.5, "": 0.5}
# Orpheus and Dia take sounds written into the text.
SOUNDS = {"laugh": ("<laugh>", "(laughs)"), "chuckle": ("<chuckle>", "(chuckles)"), "sigh": ("<sigh>", "(sighs)"), "gasp": ("<gasp>", "(gasps)"),
          "groan": ("<groan>", "(groans)"), "cough": ("<cough>", "(coughs)"), "sniff": ("<sniffle>", "(sniffs)"), "yawn": ("<yawn>", "(yawns)")}


def sound_tag(nonverbal, which):
    n = (nonverbal or "").lower()
    for k, tags in SOUNDS.items():
        if k in n:
            return tags[which] + " "
    return ""


def speak_chatterbox(voice, line):
    m = chatterbox()
    ex = EXAGGERATION.get(line.get("emotion") or "", 0.5)
    wav = m.generate(line["text"], audio_prompt_path=reference(voice)["path"], exaggeration=ex, cfg_weight=0.3 if ex > 0.6 else 0.5)
    return wav.squeeze().cpu().numpy(), m.sr


def dia_prompt(m, ref):
    """The reference, encoded once for Dia. Loaded here (44.1 kHz mono through ffmpeg and
    soundfile) rather than by Dia's torchaudio.load, which fails on some images (Kaggle's)."""
    if "dia_codes" not in ref:
        wav44 = ref["path"] + ".44k.wav"
        os.system(f"ffmpeg -v error -y -i '{ref['path']}' -ac 1 -ar 44100 '{wav44}'")
        audio, sr = sf.read(wav44, dtype="float32")
        t = torch.from_numpy(np.asarray(audio, dtype=np.float32).reshape(1, -1)).to(DEVICE)
        with torch.no_grad():
            ref["dia_codes"] = m._encode(t)
        ref["seconds"] = len(audio) / sr
    return ref["dia_codes"]


def speak_dia(voice, line):
    m = dia()
    ref = reference(voice)
    if not ref["text"]:
        ref["text"] = transcribe(ref["path"])
    codes = dia_prompt(m, ref)
    text = f"[S1] {sound_tag(line.get('nonverbal'), 1)}{line['text']}"
    # About 86 audio tokens a second. Dia's limit counts the reference recording too, so its
    # length is added to generous room for the new line (a slow delivery included).
    words = len(line["text"].split())
    ref_tokens = int(ref["seconds"] * 86) + 20
    out = m.generate(f"[S1] {ref['text']} " + text, audio_prompt=codes, use_torch_compile=False, cfg_scale=3.0, temperature=1.2, top_p=0.95,
                     cfg_filter_top_k=45, max_tokens=ref_tokens + min(3072, int(words * 0.55 * 86) + 250))
    return np.asarray(out, dtype=np.float32), 44100


def speak_orpheus(voice, line):
    tok, model, snac = orpheus()
    name = voice.get("name") or "tara"
    prompt = f"{name}: {sound_tag(line.get('nonverbal'), 0)}{line['text']}"
    ids = tok(prompt, return_tensors="pt").input_ids
    ids = torch.cat([torch.tensor([[128259]]), ids, torch.tensor([[128009, 128260]])], dim=1).to(DEVICE)
    words = len(line["text"].split())
    with torch.no_grad():
        out = model.generate(input_ids=ids, attention_mask=torch.ones_like(ids), max_new_tokens=min(4000, int(words * 0.55 * 86) + 300), do_sample=True,
                             temperature=0.6, top_p=0.95, repetition_penalty=1.1, eos_token_id=128258)
    row = out[0].cpu()
    starts = (row == 128257).nonzero()
    row = row[starts[-1].item() + 1:] if len(starts) else row
    row = row[row != 128258]
    row = row[: (len(row) // 7) * 7]
    c = [int(x) - 128266 for x in row]
    if not c:
        raise RuntimeError("Orpheus produced no audio")
    l1, l2, l3 = [], [], []
    for i in range(len(c) // 7):
        l1.append(c[7 * i]); l2.append(c[7 * i + 1] - 4096); l3.append(c[7 * i + 2] - 2 * 4096); l3.append(c[7 * i + 3] - 3 * 4096)
        l2.append(c[7 * i + 4] - 4 * 4096); l3.append(c[7 * i + 5] - 5 * 4096); l3.append(c[7 * i + 6] - 6 * 4096)
    codes = [torch.tensor(l).unsqueeze(0).to(DEVICE) for l in (l1, l2, l3)]
    with torch.no_grad():
        audio = snac.decode(codes)
    return audio.float().squeeze().cpu().numpy(), 24000


SPEAK = {"chatterbox": speak_chatterbox, "dia": speak_dia, "orpheus": speak_orpheus}


# ------------------------------------------------------------------ blending voices
# A blended voice is made from several reference recordings until no source is recognisable
# above the threshold. Recognition of a source = (similarity - DIFF) / (SAME - DIFF), clamped
# to 0..1: similarity is Chatterbox's speaker-encoder cosine between the blend and the source,
# DIFF the typical similarity of two different people in this pool (median of the source
# pairs) and SAME that of a person with their own copy (0.94 measured). Each round averages
# the sources' speaker embeddings, weighting a source less the more it is still recognised,
# speaks a passage, and speaks the next round from that passage's own sound (so the first
# source's sound does not dominate); another source is added while any is still recognisable.
SAME = 0.94


def snap(c):
    from chatterbox.tts import Conditionals
    from chatterbox.models.t3.modules.cond_enc import T3Cond
    d = lambda v: v.detach().clone() if torch.is_tensor(v) else v
    return Conditionals(T3Cond(speaker_emb=d(c.t3.speaker_emb), cond_prompt_speech_tokens=d(c.t3.cond_prompt_speech_tokens), emotion_adv=d(c.t3.emotion_adv)), {k: d(v) for k, v in c.gen.items()})


def blend(job):
    import itertools, librosa
    from chatterbox.tts import Conditionals
    from chatterbox.models.t3.modules.cond_enc import T3Cond
    m = chatterbox()
    v = job["voice"]; threshold = float(v.get("threshold") or 0.5); passage = job["line"]["text"]
    paths = [reference({"ref": s["ref"], "ref_url": s["ref_url"]})["path"] for s in v["sources"]]
    def conds(p):
        m.prepare_conditionals(p, exaggeration=0.5); return snap(m.conds)
    def ve(p):
        x, _ = librosa.load(p, sr=16000); e = np.asarray(m.ve.embeds_from_wavs([x], sample_rate=16000)).mean(0); return e / np.linalg.norm(e)
    src = [conds(p) for p in paths]; emb = [ve(p) for p in paths]
    # Other characters' blended voices in this production: the new voice must not be
    # recognisable as any of them either.
    avoid = [ve(reference({"ref": a["ref"], "ref_url": a["ref_url"]})["path"]) for a in v.get("avoid") or []]
    seed = int(v.get("seed") or 0)
    pairs = [float(a @ b) for a, b in itertools.combinations(emb, 2)]
    DIFF = float(np.median(pairs))
    rec = lambda sim: max(0.0, min(1.0, (sim - DIFF) / (SAME - DIFF)))
    n = len(src); recs = [1.0] + [0.0] * (n - 1); n_used = min(2, n); prompt_from = src[0]; rounds = []; best = None
    # How much each source already sounds like another character's blended voice: such a source
    # is given less weight, so the new blend is steered away from the voices already cast.
    for k in range(1, int(v.get("max_rounds") or (n + 4)) + 1):
        used = list(range(n_used))
        src_like_others = [max([rec(float(emb[i] @ a)) for a in avoid] or [0.0]) for i in used]
        w = torch.tensor([max(0.05, 1.0 - recs[i]) * max(0.05, 1.0 - src_like_others[j]) for j, i in enumerate(used)], dtype=torch.float32); w = w / w.sum()
        spk = sum(wi * src[i].t3.speaker_emb for wi, i in zip(w, used)); spk = spk / spk.norm(dim=-1, keepdim=True) * src[0].t3.speaker_emb.norm(dim=-1, keepdim=True)
        gen = dict(prompt_from.gen); gen["embedding"] = sum(wi * src[i].gen["embedding"] for wi, i in zip(w, used))
        m.conds = Conditionals(T3Cond(speaker_emb=spk, cond_prompt_speech_tokens=prompt_from.t3.cond_prompt_speech_tokens, emotion_adv=prompt_from.t3.emotion_adv), gen)
        torch.manual_seed(seed + k)
        wav = m.generate(passage, exaggeration=0.45, cfg_weight=0.3).squeeze().cpu().numpy()
        out = os.path.join(TMP, f"blend-{job['id']}-{k}.wav"); sf.write(out, wav, m.sr)
        e = ve(out); recs = [rec(float(e @ x)) for x in emb]; like_others = [rec(float(e @ x)) for x in avoid]
        heard = heard_score(wav, m.sr, passage)[0] if CHECK else None
        rounds.append({"round": k, "sources_mixed": n_used, "weights": [round(float(x), 3) for x in w], "recognition": [round(r, 3) for r in recs], "like_other_characters": [round(r, 3) for r in like_others], "words_heard": heard})
        say(f"blend #{job['id']} round {k}: {n_used} sources, recognition {[round(r, 2) for r in recs]}, like other characters {[round(r, 2) for r in like_others]}")
        prompt_from = conds(out)  # the next round always builds on this blend's own sound
        too_like_other = bool(like_others) and max(like_others) > threshold
        worst = max(recs + like_others)
        intelligible = heard is None or heard >= CHECK_MIN
        if intelligible and (best is None or worst < best[0]):
            best = (worst, out, k, n_used)
        if max(recs) <= threshold and not too_like_other and n_used >= 2 and intelligible:
            break
        if n_used < n:
            n_used += 1
    # The best round is kept (the last can be worse). If no round got every source and every
    # other character under the threshold, the result says so: the pool needs more voices that
    # fit this character.
    worst, out, k_best, used_best = best if best else (max(recs + like_others), out, len(rounds), n_used)
    # Recognition is checked against every candidate (used or not), so "reached" means at most the
    # threshold for each voice the blend was made from and for every other character's voice.
    return out, {"rounds": rounds, "best_round": k_best, "sources_used": used_best, "worst_recognition": round(worst, 3), "diff": round(DIFF, 3), "same": SAME, "threshold": threshold,
                 "reached": worst <= threshold}


# Each model makes about 30-40 seconds at most per request, and drifts, mumbles or leaves
# silence well before that, so a long line (a narrator's paragraph, a long verse sentence) is
# spoken in pieces of about 200 characters, joined with short pauses. A sentence longer than
# that is split at its clauses (commas, dashes), and a clause longer still at its words: a
# 600-character verse sentence sent whole gave a gap and a garbled stretch in The Defeat.
def _split_long(sent, size):
    import re
    if len(sent) <= size:
        return [sent]
    out, cur = [], ""
    for part in re.findall(r"[^,\u2014\u2013]+[,\u2014\u2013]+\s*|[^,\u2014\u2013]+$", sent) or [sent]:
        if len(part) > size:
            if cur.strip():
                out.append(cur); cur = ""
            words, w = part.split(" "), ""
            for word in words:
                if len(w) + len(word) + 1 > size and w:
                    out.append(w + " "); w = ""
                w += word + " "
            out.append(w)
            continue
        if len(cur) + len(part) > size and cur:
            out.append(cur); cur = ""
        cur += part
    if cur.strip():
        out.append(cur)
    return out


def pieces(text, size=200):
    import re
    out, cur = [], ""
    for sent in re.findall(r"[^.!?;:]+[.!?;:]+[\"')\]]*\s*|[^.!?;:]+$", text) or [text]:
        for bit in _split_long(sent, size):
            if len(cur) + len(bit) > size and cur:
                out.append(cur.strip()); cur = ""
            cur += bit
    if cur.strip():
        out.append(cur.strip())
    return [p for p in out if p] or [text]


def speak_line(engine, voice, line):
    parts, sr = [], None
    for i, p in enumerate(pieces(line["text"])):
        # Only the first piece keeps a sound such as a laugh or gasp.
        audio, sr = SPEAK[engine](voice, {**line, "text": p, "nonverbal": line.get("nonverbal") if i == 0 else ""})
        parts.append(np.asarray(audio, dtype=np.float32).reshape(-1))
    if len(parts) == 1:
        return parts[0], sr
    gap = np.zeros(int(sr * 0.18), dtype=np.float32)
    return np.concatenate([x for p in parts for x in (p, gap)][:-1]), sr


# ------------------------------------------------------------------ checking what was said
# Open models sometimes mumble, skip words or add sounds (Dia most often). Each line is heard
# back with Whisper and compared word for word with the script; a take that misses too much is
# made again (CHECK_TRIES, default 3), and the best take is kept. CHECK=0 turns this off.
import difflib, re

CHECK = os.environ.get("CHECK", "1") != "0"
CHECK_TRIES = int(os.environ.get("CHECK_TRIES", "3"))
CHECK_MIN = float(os.environ.get("CHECK_MIN", "0.67"))


def words(t):
    return re.sub(r"[^a-z0-9' ]+", " ", t.lower().replace("’", "'")).split()


def heard_score(audio, sr, text):
    path = os.path.join(TMP, "check.wav")
    sf.write(path, audio, sr)
    heard = transcribe(path)
    return difflib.SequenceMatcher(None, words(text), words(heard)).ratio(), heard


def speak_checked(engine, voice, line):
    best = None
    for attempt in range(1, (CHECK_TRIES if CHECK else 1) + 1):
        audio, sr = speak_line(engine, voice, line)
        if not CHECK:
            return audio, sr, None
        score, heard = heard_score(audio, sr, line["text"])
        if best is None or score > best[2]:
            best = (audio, sr, score, heard)
        if score >= CHECK_MIN:
            break
        say(f"take {attempt} matched {score:.0%} of the words (heard: {heard[:80]!r}); trying again")
    return best[0], best[1], best[2]


# ------------------------------------------------------------------ the loop
def post(path, **kw):
    """The app is briefly down while it deploys (a service with a disk cannot swap instances
    seamlessly), so server errors and network trouble are waited out for up to 15 minutes."""
    give_up = time.time() + 15 * 60
    wait = 3
    while True:
        try:
            for v in kw.get("files", {}).values():
                v[1].seek(0)  # an upload is sent again from the start
            r = requests.post(URL + path, headers=H, timeout=180, **kw)
            if r.status_code < 500:
                return r
            problem = f"the app answered {r.status_code}"
        except requests.RequestException as e:
            problem = f"network error: {e}"
        if time.time() > give_up:
            raise RuntimeError(f"could not reach {URL}{path} for 15 minutes ({problem})")
        say(f"{problem}; retrying in {wait}s (the app may be deploying)")
        time.sleep(wait)
        wait = min(60, wait * 2)


def main():
    if not URL or len(TOKEN) < 24:
        sys.exit("Set PLAYWRIGHT_URL and TTS_WORKER_TOKEN (the same token as on the app's server).")
    say(f"worker {NAME} on {DEVICE}{f' ({GPU_GB:.0f} GB)' if GPU_GB else ''}, engines: {', '.join(ENGINES)}, app: {URL}")
    done, started, idle = 0, time.time(), 2
    while True:
        if MAX_JOBS and done >= MAX_JOBS or MAX_MINUTES and time.time() - started > MAX_MINUTES * 60:
            say(f"stopping after {done} lines"); return
        # Ask for lines for the model already loaded first (switching models takes a minute).
        r = post("/worker/claim", json={"engines": ENGINES, "worker": NAME, "prefer": next(iter(models), ""), "protocol": 4})
        if r.status_code == 401:
            sys.exit(f"The app refused the token: {r.json().get('error')}")
        job = r.json().get("job")
        if not job:
            time.sleep(idle); idle = min(20, idle * 1.5); continue
        idle = 2
        line = job["line"]
        t = time.time()
        if job.get("kind") == "blend":
            try:
                path, result = blend(job)
                with open(path, "rb") as f:
                    res = post(f"/worker/jobs/{job['id']}/result", files={"audio": ("blend.wav", io.BytesIO(f.read()), "audio/wav")}, data={"result": json.dumps(result)})
                done += 1
                say(f"blend #{job['id']} done in {time.time() - t:.0f}s ({len(result['rounds'])} rounds, below threshold: {result['reached']})")
            except Exception as e:
                say(f"blend #{job['id']} failed: {e}"); traceback.print_exc()
                post(f"/worker/jobs/{job['id']}/fail", json={"error": str(e)[:900], "retry": True}); done += 1
            continue
        try:
            audio, sr, score = speak_checked(job["engine"], job["voice"], line)
            buf = io.BytesIO(); sf.write(buf, audio, sr, format="WAV"); buf.seek(0)
            res = post(f"/worker/jobs/{job['id']}/result", files={"audio": ("line.wav", buf, "audio/wav")})
            if res.status_code >= 400:
                say("the app did not take the audio:", res.text[:300])
            done += 1
            say(f"#{job['id']} {job['engine']} {len(audio) / sr:.1f}s in {time.time() - t:.0f}s{f', {score:.0%} of words heard' if score is not None else ''}: {line['text'][:60]}")
        except Exception as e:
            out_of_memory = "out of memory" in str(e).lower()
            say(f"#{job['id']} failed: {e}"); traceback.print_exc()
            if out_of_memory:
                models.clear(); gc.collect(); torch.cuda.empty_cache() if DEVICE == "cuda" else None
            post(f"/worker/jobs/{job['id']}/fail", json={"error": str(e)[:900], "retry": True})
            done += 1  # MAX_JOBS counts every line taken, spoken or not


if __name__ == "__main__":
    main()
