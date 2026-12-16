"""The one fake Eneo, and a stand-in for the module backend in front of it. Dev and test only; never shipped.

    python3 tests/e2e/stub-server.py [port]   # default 8401 (UPSTREAM_PORT, UPSTREAM_HOST)

It plays two roles in one process, told apart by path prefix, over one set of data (every flow, run and file exists once):

  the BFF (the module backend) for the accessibility gate's dev profile: /api/auth/*, /api/branding*, /api/healthz,
      /api/eneo/*, /api/live/*, every screen of the app without Eneo and without a backend;
  Eneo for the real backend (python -m app.serve) and for the production-shaped tests: /api/v1/*, the module-login
      handshake, signed files with Range, the live ticket and an eneo-live.v1 socket, and a sink for uploads.

The Eneo role (MODULE_KEY and ENEO_API_KEY, the backend's own variables, say which module and key it knows):
  GET  /module-login?module_key&redirect_uri&state        sends the browser back with a one-time ticket and the state
  POST /api/v1/module-auth/token/                         the ticket, once, for a token (the service key)
  GET  /api/v1/module-auth/<key>/session/                 who the token is (both credentials)
  POST /api/v1/module-auth/<key>/token/refresh/           a new token (both credentials)
  /api/v1/<anything the BFF role serves under /api/eneo/> the same answer; the service key is required, and a bearer
                                                          token, when one is sent, must be one this stub gave
  POST /api/v1/flows/<f>/runs/<r>/{input-files,artifacts}/<file>/signed-url/   a signed URL on the stub
  GET  /api/v1/files/{audio,artifact}/<file>/download/    the file, with Range, 206, 416
  POST /api/v1/flows/<f>/steps/<s>/live-transcription-sessions/                a ticket and the socket's path
  GET  /api/v1/live-transcription                         the eneo-live.v1 socket, for a ticket the stub gave
  POST .../runtime-files/                                  an upload: drained in 64 KB reads, one record each

A refused credential gets Eneo's own body: 401 invalid_api_key for the service key, 401 authentication_error for the token.

For tests (unauthenticated, never shipped): GET /__stub/stats, POST /__stub/reset, POST /__stub/end-session and, in
upstream.py's format of deploy/acceptance/upload/ (so that measure.py runs unchanged): GET /__log, GET /__reset.
UPSTREAM_DELAY_MS pauses after each 64 KB read of an upload.

POST /__stub/end-session ends logins as Eneo does when the user's password changes: every token of the login is refused
from now on, also the ones a refresh gives. With no body, every login. With {"login": <state>}, only the login started
with that state at /module-login (the state is in the address the module sends the browser to), so tests side by side
keep theirs. With "session_route": "accepts" as well, Eneo's own session and refresh routes still take the login's
tokens and only its other routes refuse them: a refusal that is not the login's end.

Identifiers (flows, steps, runs, files) are the UUIDs of tests/fixtures/ids.json, named there as below.
Runs the page can open with ?run=<id> (runs.<name>):
  done          finished, a report, two files and a transcript with audio
  plain         finished, text only, no transcript
  failed        failed in step 2, retryable
  fieldUnreadable  failed in step 1 of flow7, which reads each of the three files of Bilagor on its own: no readable text
  fieldStopped     the same step, stopped by its time limit with two of the three files read; retryable
  running       never ends, for the progress view
  review        paused for "who is who" (flow2)
  reviewText    paused for a text step's output to be checked
  corrected     finished like done, its transcript corrected after the document
  pdf           finished, the document only its PDF, previewed from the step's text
  pdfLong       like pdf, a document long enough to fold
  inputLoss     finished like done, a file its report was to read without readable text
  long          finished like done, its transcript a meeting of about two hours (2,000 passages, three speakers)
The paused review run has a passage split off to a third speaker, and its
checkpoint keeps the naming step's own proposal (original_payload_json).
A run the page starts itself runs for two polls, then finishes like done. Its transcript's corrections are kept, and
checked as Eneo checks them (names only for the transcript's speakers and its edits', changed only once the run is
done); a fixture run's are what they are, so tests side by side see the same. A run made again from the reviewed
transcript gets its source's corrections, names too, and a document that is the transcript under the given names.
An upload whose file name starts with "langsam" is answered after 6 s; one
starting with "for-lang" is refused as longer than the flow takes. Eneo's own
faults, by the file's name, for the module's mapping of them (server-faults.spec):
"trasig" a 500, "html" a 502 with a proxy's HTML page, "avbruten" the connection
closed with no answer, "trunkerad" a 201 whose JSON is cut off.
flow3 refuses a new run as a newer published version (409); flow4 needs
republishing (409 on the contract); any unknown flow is gone (404). flow2
ends in text (Skapa text) and, labelling speakers, asks Antal talare; flows 1
and 3 ask it once Märk upp talare is on, filled from Deltagare, which their
contract names as the participants field. The live
relay on /api/live/ answers a word per four audio frames.
"""

import base64
import hashlib
import io
import itertools
import json
import math
import os
import re
import secrets
import struct
import sys
import threading
import time
import unicodedata
import wave
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlparse

PORT = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("UPSTREAM_PORT", "8401"))
HOST = os.environ.get("UPSTREAM_HOST", "127.0.0.1")
UPLOAD_DELAY = float(os.environ.get("UPSTREAM_DELAY_MS", "0")) / 1000.0  # a slow Eneo: a pause after each 64 KB read
# The Eneo role knows the module and the service key the real backend is started with, under the backend's own names.
MODULE_KEY = os.environ.get("MODULE_KEY", "speech-to-text")
SERVICE_KEY = os.environ.get("ENEO_API_KEY", "stub-service-key")
KEY_HEADER = os.environ.get("ENEO_API_KEY_HEADER_NAME", "X-API-Key")
USER = {"id": "user-1", "email": "erik.lund@sundsvall.se", "username": "Erik Lund"}
TENANT = "tenant-1"
TOKEN_SECONDS = int(os.environ.get("STUB_TOKEN_SECONDS", "900"))
SESSION_SECONDS = 8 * 60 * 60
LIVE_SUBPROTOCOL = "eneo-live.v1"
LIVE_PATH = "/api/v1/live-transcription"
# Eneo's answers to a credential it does not take, field for field (less the request id).
TOKEN_REFUSED = {"message": "Unauthenticated", "eneo_error_code": 9005, "code": "authentication_error"}


def key_refused(message):
    detail = {"code": "invalid_api_key", "message": message, "context": {"auth_layer": "identity"}}
    return {**detail, "eneo_error_code": 9005, "detail": detail}

# STUB_BRANDING is a deployment with an organisation of its own, for the gate's branding states
# (`npm run test:a11y:branding`): a long name and a green accent, with a wide logo for each colour mode ("custom") or
# without a logo, the name as text ("name"). The accent stylesheet is the backend's own (backend/app/accent.py), never
# a copy of it.
sys.path.insert(0, str(Path(__file__).resolve().parents[3] / "backend"))
from app.accent import resolve_accent, theme_css  # noqa: E402

BRANDING = os.environ.get("STUB_BRANDING")
CUSTOM_LOGO = BRANDING == "custom"
LOGOS = {name: (Path(__file__).resolve().parents[1] / "fixtures" / f"brand-wide-{name}.svg").read_bytes() for name in ("light", "dark")}


def logo_size(svg: bytes) -> dict:
    """What the backend reads from a logo at start (backend/app/config.py), for the fixtures' own viewBox."""
    width, height = re.search(rb'viewBox="0 0 (\d+) (\d+)"', svg).groups()
    return {"width": int(width), "height": int(height)}


ORGANIZATION = (
    {
        "name": "Förvaltningen för kultur, fritid och samhällsbyggnad i Västernorrlands län",
        "logo": "custom" if CUSTOM_LOGO else None,
        "dark_logo": CUSTOM_LOGO,
        "logo_sizes": {"light": logo_size(LOGOS["light"]), "dark": logo_size(LOGOS["dark"])} if CUSTOM_LOGO else None,
    }
    if BRANDING
    else {"name": "Eneo", "logo": "default", "dark_logo": False, "logo_sizes": None}
)
# STUB_ACCENT (and STUB_ACCENT_DARK) is another accent, with or without STUB_BRANDING: the nightly gate scans the module in
# accents at the edge of what the backend accepts (.github/workflows/gate.yml).
ACCENT = resolve_accent(os.environ.get("STUB_ACCENT") or ("#1C7531" if BRANDING else None), os.environ.get("STUB_ACCENT_DARK") or None)
# Which build runs, as the backend's GET /api/healthz answers it: release v0.1.0 and its commit, so the page's link to
# the commit opens a real one. A gate state that needs another build answers it in the browser (tests/e2e/screens.ts):
# on the gate's real target the backend answers, not this stub.
BUILD = {"ok": True, "revision": "c5d54608d5833737677157bde44b95b969e67bbb", "build_date": "2026-10-08T08:04:12Z", "release": "v0.1.0"}
# Every identifier the stub hands out is one of tests/fixtures/ids.json, which the gate's specs read too: the backend's live
# route takes UUIDs for the flow and the step, and Eneo's own ids are UUIDs.
IDS = json.loads((Path(__file__).resolve().parents[1] / "fixtures" / "ids.json").read_text())
F1, F2, F3, F4, F5, F6, F7 = (IDS["flows"][f"flow{n}"] for n in range(1, 8))
AUDIO_STEP_ID, REVIEW_STEP_ID, REPORT_STEP_ID = IDS["steps"]["audio"], IDS["steps"]["review"], IDS["steps"]["report"]
RUN, FILE, CHECKPOINT_ID, RESULT = IDS["runs"], IDS["files"], IDS["checkpoints"], IDS["results"]


def new_run_id(n):
    """The n-th run the page starts, a UUID of its own."""
    return f"00000000-0000-4000-9000-{n:012d}"


def new_file_id(n):
    return f"00000000-0000-4000-a000-{n:012d}"

AUDIO_STEP = {
    "step_id": AUDIO_STEP_ID,
    "step_order": 1,
    "input_format": "audio",
    "required": True,
    "max_files": 10,
    "max_file_size_bytes": 200 * 1024 * 1024,
    "accepted_mimetypes": ["audio/webm", "audio/mpeg", "audio/wav", "audio/mp4", "audio/x-m4a", "audio/ogg"],
}


def document_step(key, order, label, description, required, max_files):
    """A step that takes documents, as the run contract lists it: the author's name and help text for the person."""
    return {
        "step_id": IDS["steps"][key], "step_order": order, "label": label, "description": description,
        "input_format": "document", "required": required, "max_files": max_files, "max_file_size_bytes": 50 * 1024 * 1024,
        "accepted_mimetypes": ["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                               "text/plain"],
    }


LIVE_ON = {"live": {"available": True, "reason": None}, "speaker_labels": {"selectable": True, "required": False, "default": False},
           "max_speakers": {"form_field": None, "participants_field": "deltagare"}}


def flow(fid, name, description, version, space, fields, listed=True, **contract):
    return {
        "published": {"id": fid, "name": name, "description": description, "published_version": version},
        "space": space,
        # The flow list names the flows it shows; a flow that is not listed is only reached by its address.
        "listed": listed,
        "contract": {"flow_id": fid, "published_flow_version": version, "form_fields": fields,
                     "steps_requiring_input": [AUDIO_STEP], **contract},
    }


PARTICIPANTS = {"name": "deltagare", "label": "Deltagare", "type": "list", "required": False, "order": 1}
FLOWS = {f["published"]["id"]: f for f in [
    flow(F1, "Nämndmöte till rapport", "Transkriberar mötet och skapar en PDF-rapport med beslut och sammanfattning.",
         3, ("space-1", "Kommunledningskontoret"), [PARTICIPANTS], transcription=LIVE_ON,
         final_output={"step_id": REPORT_STEP_ID, "step_order": 2, "output_type": "pdf", "output_mode": "pass_through", "delivery": "artifact"},
         security_classification={"name": "Öppen information", "security_level": 1,
                                  "description": "Använd bara information som får lämnas ut till vem som helst."}),
    flow(F2, "Intervju till sammanfattning", "Sammanfattar en intervju med citat och teman.", 7,
         ("space-1", "Kommunledningskontoret"),
         [{"name": "intervjuperson", "label": "Intervjuperson", "type": "text", "required": True, "order": 1},
          {"name": "typ", "label": "Typ av intervju", "type": "select", "options": ["Medborgare", "Personal"], "required": False, "order": 2}],
         transcription={"live": {"available": False, "reason": "model_not_realtime"},
                        "speaker_labels": {"selectable": False, "required": True, "default": True},
                        "max_speakers": {"form_field": None, "participants_field": None}},
         final_output={"output_type": "text", "delivery": "payload"},
         steps_requiring_review=[{"step_id": REVIEW_STEP_ID, "step_order": 2, "review_mode": "edit", "output_type": "json",
                                  "output_contract": {"properties": {"speakers": {"items": {"properties": {
                                      "label": {"pattern": "^SPEAKER_\\d{2,}$"}}}}}}}]),
    # The flow asks the speaker count itself, as a number detail.
    flow(F3, "Samråd till protokoll", "Gör ett protokoll av ett samrådsmöte.", 2, ("space-2", "Socialtjänsten"),
         [PARTICIPANTS, {"name": "arende", "label": "Ärende", "type": "text", "required": True, "order": 2},
          {"name": "antal_talare", "label": "Antal talare", "type": "number", "required": False, "order": 3}],
         transcription={**LIVE_ON, "max_speakers": {"form_field": "antal_talare", "participants_field": "deltagare"}}),
    flow(F4, "Nämndmöte till strukturerat protokoll med beslut, reservationer och bilagor", "Behöver publiceras om.",
         5, ("space-2", "Socialtjänsten"), []),
    # A flow that asks a date (the lazy calendar of the details form), kept out of the list: no state of the list changes.
    flow(F5, "Nämndmöte med mötesdatum", "Frågar efter dagen mötet hölls.", 1, ("space-1", "Kommunledningskontoret"),
         [{"name": "motesdatum", "label": "Mötesdatum", "type": "date", "required": False, "order": 1}], listed=False),
    # A flow without audio, two steps that each take documents: an upload field for each, neither required. Kept out of
    # the list, as F7 is: no state of the list changes.
    flow(F6, "Utredning till sammanställning", "Sammanställer en utredning ur dess underlag.", 1, ("space-2", "Socialtjänsten"),
         [{"name": "arende", "label": "Ärende", "type": "text", "required": False, "order": 1}], listed=False,
         steps_requiring_input=[
             document_step("underlag", 1, "Underlag", "Alla typer av utredningsunderlag förutom ASI", False, 1000),
             document_step("asi", 2, "ASI", "Ladda upp ASIn (en eller flera filer)", False, 1000)],
         aggregate_max_files=2000,
         final_output={"output_type": "docx", "delivery": "artifact"}),
    # A document step before the audio step, which it requires files for: the audio step is still the one that is recorded.
    flow(F7, "Möte med bilagor till protokoll", "Skriver ett protokoll ur mötets ljud och dess bilagor.", 1,
         ("space-1", "Kommunledningskontoret"), [PARTICIPANTS], listed=False,
         # Its step reads each file on its own, so it takes few: the field says so, and what a pick past it left out.
         steps_requiring_input=[document_step("bilagor", 1, "Bilagor", "Dagordning och handlingar till mötet.", True, 3),
                                dict(AUDIO_STEP, step_order=2)],
         aggregate_max_files=15,
         final_output={"output_type": "docx", "delivery": "artifact"}),
]}


def tone(seconds, freq):
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(16000)
        w.writeframes(b"".join(struct.pack("<h", int(4000 * math.sin(2 * math.pi * freq * n / 16000)))
                               for n in range(int(seconds * 16000))))
    return buf.getvalue()


class LargeWav:
    """files.audioLarge: 256 MiB of 16-bit silence as a WAV, made as it is read and never held. It goes out in 64 KiB pieces
    with a pause after each (about 6 MB/s), so a client that leaves half-way, and a server that stops with the stream open,
    have something to interrupt."""

    PIECE, PAUSE = 64 * 1024, 0.01

    def __init__(self, size):
        data = size - 44
        self.size = size
        self.head = (b"RIFF" + struct.pack("<I", size - 8) + b"WAVEfmt " + struct.pack("<IHHIIHH", 16, 1, 1, 16000, 32000, 2, 16)
                     + b"data" + struct.pack("<I", data))

    def __len__(self):
        return self.size

    def pieces(self, start, stop):
        while start < stop:
            end = min(start + self.PIECE, stop)
            head = self.head[start:end]  # empty past the header
            yield head + bytes(end - start - len(head))
            start = end
            time.sleep(self.PAUSE)


def pieces(data, start, stop):
    """The bytes [start, stop) of a file: one piece for a file in memory, the pieces of a LargeWav as it makes them."""
    return data.pieces(start, stop) if isinstance(data, LargeWav) else [data[start:stop]]


AUDIO = {FILE["audioA"]: tone(12, 330), FILE["audioB"]: tone(8, 440), FILE["audioLarge"]: LargeWav(256 * 1024 * 1024)}
PDF = (b"%PDF-1.1\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj "
       b"3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 300 144]>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n")


def words(text, start, end):
    parts = text.split(" ")
    step = (end - start) / len(parts)
    return [{"word": w, "start": round(start + i * step, 3), "end": round(start + (i + 1) * step, 3)} for i, w in enumerate(parts)]


SEGMENTS = [
    (0, 0.0, 3.0, "SPEAKER_00", "Välkomna till kommunstyrelsens möte."),
    (0, 3.0, 6.5, "SPEAKER_01", "Första punkten gäller budgeten för nästa år."),
    (0, 6.5, 11.5, "SPEAKER_00", "Ramen höjs med två procent och förvaltningen återkommer i oktober."),
    (1, 0.0, 3.5, "SPEAKER_01", "Andra punkten är skolskjutsarna."),
    (1, 3.5, 7.5, "SPEAKER_00", "Nya turer börjar gälla efter höstlovet."),
]
SEGMENTS_HASH = hashlib.sha256(json.dumps(SEGMENTS, ensure_ascii=False).encode()).hexdigest()
# Its recording stays in Eneo whatever became of the run: the audio the step took, as Eneo lists it.
TRANSCRIBE_STEP = {
    "id": RESULT["transcribe"], "step_id": AUDIO_STEP_ID, "step_order": 1, "status": "completed",
    "started_at": "2026-09-24T09:00:00Z", "finished_at": "2026-09-24T09:01:00Z",
    "runtime_input_file_ids": [FILE["audioA"], FILE["audioB"]],
    "input_payload_json": {"transcription": {"file_ids": [FILE["audioA"], FILE["audioB"]], "segments": [
        {"file_index": f, "start": a, "end": b, "speaker": sp, "text": t, "words": words(t, a, b)} for f, a, b, sp, t in SEGMENTS],
        "segments_hash": SEGMENTS_HASH}},
    "output_payload_json": {"text": "Transkript"},
}
# A flow that times words without identifying speakers: its sentences name no one, and Eneo's forced alignment timed
# every word, one of them not found in the audio (probability 0).
TIMED_SEGMENTS = [
    (0, 0.0, 3.0, "Välkomna till kommunstyrelsens möte."),
    (0, 3.0, 6.5, "Första punkten gäller budgeten för nästa år."),
    (0, 6.5, 11.5, "Ramen höjs med två procent och förvaltningen återkommer i oktober."),
]
TIMED_STEP = dict(TRANSCRIBE_STEP, runtime_input_file_ids=[FILE["audioA"]], input_payload_json={"transcription": {
    "file_ids": [FILE["audioA"]], "alignment": "forced", "word_timing": {"status": "done"},
    "segments": [{"file_index": f, "start": a, "end": b, "speaker": None, "text": t,
                  "words": [dict(w, probability=0.0 if w["word"] == "förvaltningen" else 0.92) for w in words(t, a, b)]}
                 for f, a, b, t in TIMED_SEGMENTS],
    "segments_hash": hashlib.sha256(json.dumps(TIMED_SEGMENTS, ensure_ascii=False).encode()).hexdigest()}})
# A meeting of about two hours: 2,000 passages of three speakers, the meeting's sentences over and over, every word timed.
LONG_SEGMENTS = [(0, i * 3.6, i * 3.6 + 3.4, f"SPEAKER_0{i % 3}", SEGMENTS[i % len(SEGMENTS)][4]) for i in range(2000)]
LONG_STEP = dict(TRANSCRIBE_STEP, runtime_input_file_ids=[FILE["audioA"]], input_payload_json={"transcription": {
    "file_ids": [FILE["audioA"]],
    "segments": [{"file_index": f, "start": a, "end": b, "speaker": sp, "text": t, "words": words(t, a, b)}
                 for f, a, b, sp, t in LONG_SEGMENTS],
    "segments_hash": hashlib.sha256(json.dumps(LONG_SEGMENTS, ensure_ascii=False).encode()).hexdigest()}})
REPORT = ("## Protokoll\n\nKommunstyrelsen beslutade att **höja budgetramen** med två procent.\n\n"
          "- Förvaltningen återkommer i oktober.\n- Nya skolskjutsturer gäller efter höstlovet.")
REPORT_STEP = {"id": RESULT["report"], "step_id": REPORT_STEP_ID, "step_order": 2, "status": "completed",
               "started_at": "2026-09-24T09:01:00Z", "finished_at": "2026-09-24T09:02:00Z",
               "input_payload_json": {}, "output_payload_json": {"text": REPORT},
               "model_parameters_json": {"model_id": "model-1", "model_name": "Modell"}}
# A report with a table, as a model writes one in GitHub-flavoured Markdown: a header row, a right-aligned column, body cells.
TABLE_REPORT = ("## Beslut\n\nKommunstyrelsen fattade tre beslut.\n\n"
                "| Ärende | Beslut | Belopp, tkr |\n| --- | --- | ---: |\n"
                "| Budget 2027 | Ramen höjs | 1 200 |\n| Skolskjutsar | Nya turer | 450 |\n| Bredband | Utbyggnad norrut | 800 |\n\n"
                "Förvaltningen återkommer i oktober.")
GRAPH = {
    "nodes": [
        {"id": AUDIO_STEP_ID, "label": "Transkribera", "type": "llm", "step_order": 1, "input_source": "flow_input",
         "input_type": "audio", "output_type": "text", "output_mode": None},
        {"id": REPORT_STEP_ID, "label": "Skriv rapporten", "type": "llm", "step_order": 2, "input_source": "previous_step",
         "input_type": "text", "output_type": "pdf", "output_mode": None},
    ],
    "edges": [{"source": REPORT_STEP_ID, "target": "out", "kind": "flow_output", "label": None}],
}
# flow2 stops for the person after transcribing: its second step is the speaker review.
GRAPH_WITH_REVIEW = {**GRAPH, "nodes": [GRAPH["nodes"][0], dict(GRAPH["nodes"][1], id=REVIEW_STEP_ID, label="Talare",
                                                               output_type="json")]}
# flow7's own steps, as a run of it shows them: the documents are read, each file on its own, before the audio.
GRAPH_WITH_FIELD = {**GRAPH, "nodes": [
    {"id": IDS["steps"]["bilagor"], "label": "Läs bilagorna", "type": "llm", "step_order": 1, "input_source": "flow_input",
     "input_type": "document", "output_type": "json", "output_mode": None},
    dict(GRAPH["nodes"][0], step_order=2),
    dict(GRAPH["nodes"][1], step_order=3, label="Skriv protokollet", output_type="docx")]}
FILES = [
    {"file_id": FILE["pdf"], "name": "Protokoll kommunstyrelsen 2026-09-24.pdf", "mimetype": "application/pdf", "size": len(PDF),
     "step_id": REPORT_STEP_ID},
    {"file_id": FILE["docx"], "name": "Protokoll kommunstyrelsen 2026-09-24.docx",
     "mimetype": "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "size": 18_432, "step_id": REPORT_STEP_ID},
]
# The report step's PDF and Word file are the run's result, as Eneo projects a final step's files.
DONE = {"status": "completed", "result": {"kind": "artifact", "files": FILES}, "result_files": FILES,
        "steps": [TRANSCRIBE_STEP, REPORT_STEP], "step_status": ["completed", "completed"]}
TEXT_FILE_BODY = (REPORT + "\n\n" + ("Förvaltningen återkommer med underlag i oktober.\n" * 2048)).encode()
TEXT_FILE = {"file_id": FILE["text"], "name": "Resultat.txt", "mimetype": "text/plain", "size": len(TEXT_FILE_BODY),
             "step_id": REPORT_STEP_ID}


def named(kind, name):
    """A run's file as the backend names it (`_content_disposition` in backend/app/main.py): Eneo's name for it, as an ASCII
    fallback and in UTF-8. A phone saves a download under it, and as "content.pdf" without it."""
    fallback = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode() or "fil"
    return f"{kind}; filename=\"{fallback}\"; filename*=UTF-8''{quote(name, safe='')}"
LONG_REPORT = REPORT + "".join(
    f"\n\n### {title}\n\n{body} Ärendet bereddes av förvaltningen och föredrogs av handläggaren. "
    "Ledamöterna ställde frågor om kostnaderna och om hur invånarna berörs. Beslutet justeras vid nästa sammanträde."
    for title, body in [("Budget 2027", "Ramen höjs med två procent."), ("Skolskjutsar", "Nya turer efter höstlovet."),
                        ("Äldreomsorg", "Två nya platser öppnar i vår."), ("Bredband", "Utbyggnaden fortsätter norrut."),
                        ("Övriga frågor", "Inga övriga frågor anmäldes.")])


def only_pdf(text):
    """A document that is only its PDF (Eneo's artifact result), made from the report step's text."""
    pdf = dict(FILES[0], step_id=REPORT_STEP_ID)
    return {"status": "completed", "result": {"kind": "artifact", "files": [pdf]}, "result_files": [pdf],
            # A model wrote the report: its parameters name the model, as Eneo records them.
            "steps": [TRANSCRIBE_STEP, dict(REPORT_STEP, output_payload_json={"text": text},
                                            model_parameters_json={"model_id": "model-1", "model_name": "Modell"})],
            "step_status": ["completed", "completed"]}


def field_failed(code, message, retryable, details=None):
    """A run of flow7 that failed at its first step, the one that reads the files of Bilagor. Eneo lists every step of a
    run with the files it was started with, and closes the steps that never started along with the run."""
    never = {"status": "cancelled", "started_at": None, "finished_at": None, "input_payload_json": None, "output_payload_json": None}
    error = {"code": code, "retryable": retryable, "step_id": IDS["steps"]["bilagor"], "step_order": 1, "message": message}
    return {"status": "failed", "graph": GRAPH_WITH_FIELD, "step_status": ["failed", "cancelled", "cancelled"],
            "error": dict(error, details=details) if details else error,
            "steps": [{"id": RESULT["bilagor"], "step_id": IDS["steps"]["bilagor"], "step_order": 1, "status": "failed",
                       "started_at": "2026-09-24T09:00:00Z", "finished_at": "2026-09-24T09:15:00Z",
                       "runtime_input_file_ids": [FILE["docA"], FILE["docB"], FILE["docC"]],
                       "input_payload_json": {}, "output_payload_json": None},
                      dict(never, id=RESULT["transcribe"], step_id=AUDIO_STEP_ID, step_order=2, runtime_input_file_ids=[FILE["audioA"]]),
                      dict(never, id=RESULT["report"], step_id=REPORT_STEP_ID, step_order=3, runtime_input_file_ids=[])]}


RUNS = {
    RUN["done"]: DONE,
    RUN["fileText"]: dict(DONE, result={"kind": "file_backed_text", "preview": REPORT, "file": TEXT_FILE}, result_files=[TEXT_FILE]),
    # Finished like done, its report with a table.
    RUN["table"]: dict(DONE, steps=[TRANSCRIBE_STEP, dict(REPORT_STEP, output_payload_json={"text": TABLE_REPORT})]),
    # Finished like done, though a file had no text to read: Eneo completes the run and marks the step.
    RUN["inputLoss"]: dict(DONE, steps=[TRANSCRIBE_STEP, dict(REPORT_STEP, diagnostics=[
        {"code": "runtime_input_source_text_unavailable", "message": "Step 2: source 1 has no extracted text.", "severity": "warning"}])]),
    RUN["plain"]: {"status": "completed", "result": {"kind": "inline_text", "text": "Protokollet är klart."},
                  "steps": [dict(REPORT_STEP, step_id=AUDIO_STEP_ID, input_payload_json={})], "step_status": ["completed", "completed"]},
    RUN["failed"]: {"status": "failed", "steps": [TRANSCRIBE_STEP], "step_status": ["completed", "failed"],
                   "error": {"code": "flow_step_failed", "retryable": True, "step_id": REPORT_STEP_ID, "step_order": 2,
                             "message": "Step 2 failed: the model provider returned 503 Service Unavailable."}},
    RUN["fieldUnreadable"]: field_failed("typed_io_empty_extraction", "Step 1: no text could be extracted from the input.", False),
    # Eneo says how far a step that works through its files in turn got, once the run has failed.
    RUN["fieldStopped"]: field_failed("flow_step_timeout", "Step 1 timed out after 900 seconds.", True,
                                      {"completed_items": 2, "total_items": 3}),
    RUN["running"]: {"status": "running", "steps": [], "step_status": ["completed", "running"]},
    # Still transcribing, with the speaker review ahead (flow2).
    RUN["beforeReview"]: {"status": "running", "steps": [], "step_status": ["running", None]},
    RUN["review"]: {"status": "awaiting_review", "steps": [TRANSCRIBE_STEP], "step_status": ["completed", None]},
    RUN["reviewText"]: {"status": "awaiting_review", "steps": [TRANSCRIBE_STEP], "step_status": ["completed", None]},
    # Approved, and its resume did not go through: the saved names stand and the run only has to go on.
    RUN["reviewApproved"]: {"status": "awaiting_review", "steps": [TRANSCRIBE_STEP], "step_status": ["completed", None]},
    RUN["reviewTextApproved"]: {"status": "awaiting_review", "steps": [TRANSCRIBE_STEP], "step_status": ["completed", None]},
    RUN["corrected"]: DONE,
    RUN["timed"]: dict(DONE, steps=[TIMED_STEP, REPORT_STEP]),
    RUN["long"]: dict(DONE, steps=[LONG_STEP, REPORT_STEP]),
    RUN["pdf"]: only_pdf(REPORT),
    RUN["pdfLong"]: only_pdf(LONG_REPORT),
}
SPLIT = "Ramen höjs med två procent"
CORRECTIONS = {
    # The reviewer gave the start of a passage to a speaker of its own, who then needs a name.
    RUN["review"]: {"speaker_edits": [{"segment_index": 2, "char_start": 0, "char_end": len(SPLIT), "original": SPLIT,
                                      "original_speaker": "SPEAKER_00", "speaker": "SPEAKER_02", "decision": "confirmed"}]},
    # Saved after the document (finished 09:02), so the result offers to make it again.
    RUN["corrected"]: {"occurrences": [{"segment_index": 4, "char_start": 0, "char_end": 3, "original": "Nya", "corrected": "Fler"}]},
}


# Corrections saved by the page for a run it started, by run id (see corrections, save_corrections).
SAVED = {}
SAVING = threading.Lock()
# A run made again from a reviewed transcript, by its id: the run as it is once done.
REGENERATED = {}
RAW_LABELS = {speaker for *_, speaker, _ in SEGMENTS}
SPEAKER_LABEL = re.compile(r"^SPEAKER_\d{2,}$")


def corrections(run_id):
    """The run's saved corrections as Eneo lists them: the page's own for a run it started, a fixture run's as it is."""
    if run_id in SAVED:
        return [public_corrections(run_id, SAVED[run_id])]
    if run_id not in CORRECTIONS:
        return []
    return [public_corrections(run_id, {"occurrences": [], "speaker_edits": [], "speaker_names": {}, "revision": 1,
                                        "updated_at": "2026-09-24T09:30:00Z", **CORRECTIONS[run_id]})]


def public_corrections(run_id, saved):
    return {"flow_run_id": run_id, "step_id": AUDIO_STEP_ID, "schema_version": 3, "segments_hash": SEGMENTS_HASH, "stale": False, **saved}


def one_line(name):
    """Eneo's rule for a name: no character that breaks the line or cannot be seen, at most 120 once trimmed."""
    return not any(unicodedata.category(char) in ("Cc", "Cf", "Cs", "Zl", "Zp") for char in name) and len(name.strip()) <= 120


def save_corrections(run_id, body):
    """A save of a run's corrections, checked and stored as Eneo does: (status, answer). Names are kept only for a raw
    label of the transcript or a speaker an edit of this save makes; omitted, the stored ones are kept, so pruned."""
    refused = lambda code, reason: (400, {"code": code, "message": "Refused.", "context": {"reason": reason}})  # noqa: E731
    with SAVING:
        stored = SAVED.get(run_id)
        if body.get("segments_hash") != SEGMENTS_HASH:
            return refused("flow_transcript_corrections_stale_revision", "stale_segments")
        if body.get("expected_revision") != (stored["revision"] if stored else None):
            return refused("flow_transcript_corrections_stale_revision", "stale_revision")
        edits = body.get("speaker_edits") or []
        known = RAW_LABELS | {edit.get("speaker") for edit in edits if edit.get("speaker")}
        kept = {label: name for label, name in (stored or {}).get("speaker_names", {}).items() if label in known}
        names = body.get("speaker_names")
        if names is None:
            names = kept
        elif not isinstance(names, dict) or len(names) > 100:
            return refused("flow_transcript_corrections_invalid_speaker_edit", "too_many_speaker_names")
        else:
            given = {}
            for label, name in names.items():
                if not SPEAKER_LABEL.match(label) or label not in known:
                    return refused("flow_transcript_corrections_invalid_speaker_edit", "unknown_speaker_label")
                if name is not None and (not isinstance(name, str) or not one_line(name)):
                    return refused("flow_transcript_corrections_invalid_speaker_edit", "invalid_speaker_name")
                given[label] = name.strip() or None if isinstance(name, str) else None
            names = given
        # Only a finished run's names change; what a save prunes (a split undone) is no change of them.
        if names != kept and run_state(run_id)["status"] != "completed":
            return refused("flow_transcript_corrections_invalid_speaker_edit", "run_not_completed")
        SAVED[run_id] = {"occurrences": body.get("occurrences") or [], "speaker_edits": edits, "speaker_names": names,
                         "revision": (stored["revision"] if stored else 0) + 1, "updated_at": datetime.now(timezone.utc).isoformat()}
        return 200, public_corrections(run_id, SAVED[run_id])


def regenerated(source_id, run_id):
    """A run made again from `source_id`'s reviewed transcript: its corrections copied, names too, saved before the new run
    finished (so they offer nothing), and a document laid out from the transcript as Eneo seeds it without a naming step."""
    source = next(iter(corrections(source_id)), None)
    copied = {key: source[key] for key in ("occurrences", "speaker_edits", "speaker_names")} if source else None
    if copied:
        with SAVING:
            SAVED[run_id] = {**copied, "revision": 1, "updated_at": "2026-09-24T09:01:30Z"}
    report = dict(REPORT_STEP, output_payload_json={"text": named_transcript(copied or {})}, model_parameters_json={"mode": "render_verbatim"})
    REGENERATED[run_id] = dict(DONE, steps=[TRANSCRIBE_STEP, report])


def named_transcript(saved):
    """The transcript's lines with the corrections folded in and each speaker under the name given after the run.
    ponytail: text corrections and whole-passage speaker edits only; a split passage keeps its speaker, add it when a
    spec reads one."""
    names = saved.get("speaker_names") or {}
    moved = {edit["segment_index"]: edit["speaker"] for edit in saved.get("speaker_edits", []) if edit.get("char_start") is None}
    clock = lambda seconds: "%02d:%02d:%02d" % (seconds // 3600, seconds % 3600 // 60, seconds % 60)  # noqa: E731
    lines, part = [], None
    for index, (file_index, start, end, label, text) in enumerate(SEGMENTS):
        for occurrence in sorted((o for o in saved.get("occurrences", []) if o["segment_index"] == index), key=lambda o: -o["char_start"]):
            text = text[:occurrence["char_start"]] + occurrence["corrected"] + text[occurrence["char_end"]:]
        label = moved.get(index, label)
        if file_index != part:
            lines += ([""] if lines else []) + [f"## Del {file_index + 1}", ""]
            part = file_index
        lines.append(f"[{clock(int(start))} - {clock(int(end))}] {names.get(label) or label}: {text}")
    return "\n".join(lines)
CHECKPOINT = {
    "id": CHECKPOINT_ID["review"], "flow_id": F2, "flow_run_id": RUN["review"], "step_id": REVIEW_STEP_ID, "step_order": 2,
    "attempt_no": 1, "schema_version": 1, "step_label": "Talare", "state": "awaiting_review", "revision": 1,
    "review_mode": "edit", "output_type": "json", "created_at": "2026-09-24T09:01:00Z", "updated_at": "2026-09-24T09:01:00Z",
    "expires_at": "2026-10-08T09:01:00Z",
    "current_payload_json": {
        "text": "\n".join(t for *_, t in SEGMENTS),
        "speaker_mapping": {
            "source_step_id": AUDIO_STEP_ID, "source_step_order": 1, "participants": ["Anna Berg", "Erik Lund"],
            "inventory": [{"label": "SPEAKER_00", "line_count": 3, "samples": [SEGMENTS[0][4]]},
                          {"label": "SPEAKER_01", "line_count": 2, "samples": [SEGMENTS[1][4]]}]},
        "structured": {"speakers": [
            {"label": "SPEAKER_00", "name": "Anna Berg", "confidence": "high", "evidence": "Hälsar välkommen."},
            {"label": "SPEAKER_01", "name": "Erik Lund", "confidence": "medium", "evidence": "Föredrar ärendena."}]},
    },
}
# What the naming step proposed, before anyone edited it: the naming dialog's evidence.
CHECKPOINT["original_payload_json"] = json.loads(json.dumps(CHECKPOINT["current_payload_json"]))
# A text step paused for review (runs.reviewText): its output can be edited before the flow goes on.
# Paused in December, its deadline falls in the next year.
TEXT_CHECKPOINT = {
    **{k: v for k, v in CHECKPOINT.items() if k not in ("current_payload_json", "original_payload_json")},
    "created_at": "2026-12-20T08:01:00Z", "updated_at": "2026-12-20T08:01:00Z", "expires_at": "2027-01-03T08:01:00Z",
    "id": CHECKPOINT_ID["reviewText"], "flow_id": F1, "flow_run_id": RUN["reviewText"], "step_id": REPORT_STEP_ID, "step_label": "Sammanfattning",
    "output_type": "text", "current_payload_json": {"text": "Kommunstyrelsen beslutade att höja budgetramen med två procent."},
}
APPROVED_CHECKPOINT = dict(CHECKPOINT, flow_run_id=RUN["reviewApproved"], state="approved", revision=3,
                          approved_at="2026-09-24T09:05:00Z")
APPROVED_TEXT_CHECKPOINT = dict(TEXT_CHECKPOINT, flow_run_id=RUN["reviewTextApproved"], state="approved", revision=3,
                               approved_at="2026-12-20T08:05:00Z")
PAUSES = {RUN["review"]: CHECKPOINT, RUN["reviewText"]: TEXT_CHECKPOINT, RUN["reviewApproved"]: APPROVED_CHECKPOINT,
          RUN["reviewTextApproved"]: APPROVED_TEXT_CHECKPOINT}
# Runs started through the page: id -> status reads so far.
STARTED = {}
NEW_RUN = itertools.count(1)
# As Eneo's relay: from the client's stop, how long the session may take to store its transcript.
FINISH_WITHIN_SECONDS = 75
# The live transcripts the relay stored, by id, and what a started run with streamed audio did with its own: Eneo uses
# a transcript it can bind, and otherwise transcribes the files and says why.
LIVE_TRANSCRIPTS = set()
NEW_TRANSCRIPT = itertools.count(1)
TRANSCRIBED = {}
LIVE_WORDS = ("Välkomna till kommunstyrelsens möte. Första punkten gäller budgeten för nästa år. "
              "Ramen höjs med två procent och förvaltningen återkommer med en plan i oktober.").split(" ")


class State:
    """What the Eneo role remembers: tickets, tokens, signed URLs, and what the tests read back from /__stub/stats."""

    def __init__(self):
        self.lock = threading.Lock()
        self.reset()
        self.login_tickets = {}  # ticket -> its deadline and its login (the state it was asked with), until the token is asked for
        self.tokens = {}  # token -> its login; a refresh's token is its predecessor's login's
        self.ended = {}  # login -> what Eneo's session route says of its tokens since the login ended: "refuses" or "accepts"
        self.signatures = set()
        self.live_tickets = {}  # ticket -> the recording the page named when it asked, until the socket is opened

    def reset(self):
        with self.lock:
            self.log = []  # upstream.py's records, one per upload
            self.incoming_uploads = {}
            self.stats = {"file_streams_open": 0, "live_sockets_open": 0, "live_frames": 0, "live_bytes": 0, "live_tickets": 0,
                          "live_sessions": {}, "uploads": 0, "last_upload_bytes": 0}  # live_sessions: per recording, so specs can run side by side

    def count(self, name, by=1):
        with self.lock:
            self.stats[name] += by

    def new_token(self, login):
        token = secrets.token_urlsafe(24)
        with self.lock:
            self.tokens[token] = login
        ceiling = datetime.now(timezone.utc) + timedelta(seconds=SESSION_SECONDS)
        return {"access_token": token, "token_type": "bearer", "expires_in": TOKEN_SECONDS, "session_expires_at": ceiling.isoformat(),
                "module_key": MODULE_KEY, "tenant_id": TENANT, "user": USER}


STATE = State()


def run_state(run_id, poll=False):
    """A started run counts its status polls: running for two, then done (one made again as REGENERATED has it). Its
    transcription step says where its text came from when the audio was streamed."""
    if run_id in STARTED:
        STARTED[run_id] += poll
        state = RUNS[RUN["running"]] if STARTED[run_id] <= 2 else REGENERATED.get(run_id, DONE)
        if run_id in TRANSCRIBED:
            # Its transcription is done while the report is written: the step says so from then on.
            first, *rest = state["steps"] or [TRANSCRIBE_STEP]
            state = dict(state, steps=[dict(first, **TRANSCRIBED[run_id]), *rest])
        return state
    return RUNS.get(run_id)


def transcribed(live_transcript_id):
    """A streamed recording's transcription step as Eneo gives it: how its audio was sent, and where its text came from."""
    sent = {"runtime_input_streamed": True, "runtime_input_live_transcript_id": live_transcript_id}
    if live_transcript_id in LIVE_TRANSCRIPTS:
        return {**sent, "transcript_origin": "live", "live_fallback_reason": None, "transcript_model_name": "Strömmande modell"}
    return {**sent, "transcript_origin": "batch", "live_fallback_reason": "not_found" if live_transcript_id else "not_received",
            "transcript_model_name": "KB Whisper"}


def ws_send(wfile, opcode, payload):
    n = len(payload)
    head = bytes([0x80 | opcode]) + (bytes([n]) if n < 126 else bytes([126]) + struct.pack(">H", n))
    wfile.write(head + payload)
    wfile.flush()


def ws_recv(rfile):
    head = rfile.read(2)
    if len(head) < 2:
        return None, None
    n = head[1] & 0x7F
    if n == 126:
        n = struct.unpack(">H", rfile.read(2))[0]
    elif n == 127:
        n = struct.unpack(">Q", rfile.read(8))[0]
    mask = rfile.read(4) if head[1] & 0x80 else b"\0\0\0\0"
    data = bytearray(rfile.read(n))
    for i in range(n):
        data[i] ^= mask[i % 4]
    return head[0] & 0x0F, bytes(data)


def is_upload(segments):
    """flows/<f>/steps/<s>/runtime-files, under /api/eneo or /api/v1."""
    rest = segments[4:]
    return (segments[:2] in (["api", "eneo"], ["api", "v1"]) and segments[2:3] == ["flows"] and len(segments) >= 5
            and len(rest) == 3 and rest[0] == "steps" and rest[2] == "runtime-files")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def send(self, status, body, ctype="application/json", extra=None):
        data = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            # File preflights deliberately close the response after its headers.
            self.close_connection = True

    def ranged(self, data, ctype, extra=None):
        """A file with Range semantics: 200 whole, 206 and Content-Range for a satisfiable range, 416 for one that is not.
        A Range that cannot be read is ignored, as the RFC says."""
        size, start, end, status = len(data), 0, len(data) - 1, 200
        wanted = self.headers.get("Range", "")
        if wanted.startswith("bytes=") and "," not in wanted:
            first, _, last = wanted[6:].partition("-")
            try:
                if first == "" and last != "":  # the last n bytes
                    start, end, status = max(size - int(last), 0), size - 1, 206
                elif first != "":
                    start, end, status = int(first), min(int(last), size - 1) if last else size - 1, 206
            except ValueError:
                start, end, status = 0, size - 1, 200
            if status == 206 and (start >= size or start > end or size == 0):
                self.send_response(416)
                self.send_header("Content-Range", f"bytes */{size}")
                self.send_header("Content-Type", "application/json")
                body = json.dumps({"detail": "Range not satisfiable"}).encode()
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Accept-Ranges", "bytes")
        self.send_header("Content-Length", str(end - start + 1))
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        if status == 206:
            self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
        self.end_headers()
        STATE.count("file_streams_open")
        try:
            for piece in pieces(data, start, end + 1):
                self.wfile.write(piece)
        except OSError:
            self.close_connection = True  # the client left; a stream is left half-way on purpose
        finally:
            STATE.count("file_streams_open", -1)

    def audio(self, data):
        self.ranged(data, "audio/wav")

    def live(self, subprotocol=None, recording="", handshake=None):
        """The relay: ready, a word per four audio frames, the whole text at stop. As Eneo it speaks ``subprotocol``.
        What it receives is counted in total and under ``recording``, the id the page named."""
        key = self.headers["Sec-WebSocket-Key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
        self.send_response(101)
        self.send_header("Upgrade", "websocket")
        self.send_header("Connection", "Upgrade")
        self.send_header("Sec-WebSocket-Accept", base64.b64encode(hashlib.sha1(key.encode()).digest()).decode())
        if subprotocol:
            self.send_header("Sec-WebSocket-Protocol", subprotocol)
        self.end_headers()
        self.wfile.flush()
        self.close_connection = True
        text = lambda obj: ws_send(self.wfile, 1, json.dumps(obj).encode())
        # As Eneo: a named recording keeps its text when the flow's transcription model streams it. The name comes with the
        # ticket on Eneo's own socket (the real backend's way in) and in the address on the BFF role's.
        named = bool(recording)
        text({"type": "ready", "sample_rate": 16000, "max_seconds": 18000, "keeps_transcript": named,
              "finish_within_seconds": FINISH_WITHIN_SECONDS})
        said, frames = [], 0
        with STATE.lock:
            seen = STATE.stats["live_sessions"][recording] = {"frames": 0, "bytes": 0, **(handshake or {})}
        STATE.count("live_sockets_open")
        try:
            while True:
                opcode, data = ws_recv(self.rfile)
                if opcode is None:
                    return
                if opcode == 2:
                    frames += 1
                    with STATE.lock:
                        STATE.stats["live_frames"] += 1
                        STATE.stats["live_bytes"] += len(data)
                        seen["frames"] += 1
                        seen["bytes"] += len(data)
                    if frames % 4 == 0:
                        said.append(LIVE_WORDS[len(said) % len(LIVE_WORDS)])
                        text({"type": "transcript.delta", "text": (" " if len(said) > 1 else "") + said[-1]})
                elif opcode == 1 and (message := json.loads(data)).get("type") == "stop":
                    done = {"type": "transcript.done", "text": " ".join(said)}
                    # A named session stores its text when the stop counts the audio it was made from, and names it.
                    if named and isinstance(message.get("produced_samples"), int):
                        done["transcript_id"] = f"00000000-0000-4000-b000-{next(NEW_TRANSCRIPT):012d}"
                        LIVE_TRANSCRIPTS.add(done["transcript_id"])
                    text(done)
                    ws_send(self.wfile, 8, struct.pack(">H", 1000))
                    return
                elif opcode == 9:  # a ping, as Eneo's server answers it: the backend's client closes a socket that does not pong in 20 s
                    ws_send(self.wfile, 10, data)
                elif opcode == 8:
                    ws_send(self.wfile, 8, data[:2])
                    return
        except OSError:
            return
        finally:
            STATE.count("live_sockets_open", -1)

    # ---- the Eneo role ----

    def refuse(self, body):
        if self.raw is None and self.command in ("POST", "PUT", "PATCH"):
            self.drain()  # an upload nobody took: its body must not be left for the next request on this connection
        self.send(401, body)

    def bearer(self):
        header = self.headers.get("Authorization", "")
        return header[7:] if header.startswith("Bearer ") else None

    def credentialed(self, bearer_required=False, session_route=False):
        """The service key; and a bearer token this stub gave when one is sent (always, with bearer_required), of a login
        that has not ended (on Eneo's session and refresh routes, `session_route`, one whose end said they accept it).
        Answers 401 with Eneo's body if not."""
        key = self.headers.get(KEY_HEADER, "")
        if not secrets.compare_digest(key, SERVICE_KEY):
            self.refuse(key_refused("API key is invalid." if key else "API key missing."))
            return False
        token = self.bearer()
        with STATE.lock:
            known = token in STATE.tokens
            ended = STATE.ended.get(STATE.tokens.get(token))
        if token is None and not bearer_required:
            return True
        if not known or (ended is not None and not (session_route and ended == "accepts")):
            self.refuse(TOKEN_REFUSED)
            return False
        return True

    def json_body(self):
        try:
            body = json.loads(self.raw or b"{}")
        except ValueError:
            return {}
        return body if isinstance(body, dict) else {}

    def eneo_route(self):
        """Eneo's own routes, and the control surface. Anything else under /api/v1/ is the BFF role's /api/eneo/ (one set of
        data), once the credentials are checked: the path is rewritten and False returned. True: the request is answered."""
        self.original_path = self.path
        url = urlparse(self.path)
        path, method = url.path, self.command
        # The body is read before anything is answered, so a refusal never leaves it on a connection that is kept alive;
        # an upload's is drained by upload() as it arrives.
        self.raw = None if is_upload(path.strip("/").split("/")) else self.rfile.read(int(self.headers.get("Content-Length") or 0))
        if path.startswith("/api/uploads/"):
            self.resumable_upload(path, method)
            return True
        if path in ("/__log", "/__log/"):
            with STATE.lock:
                self.send(200, STATE.log)
            return True
        if path in ("/__reset", "/__reset/", "/__stub/reset"):
            STATE.reset()
            self.send(200, {})
            return True
        if path == "/__stub/stats":
            with STATE.lock:
                self.send(200, dict(STATE.stats))
            return True
        if path == "/__stub/end-session" and method == "POST":
            body = self.json_body()
            login, session_route = body.get("login"), body.get("session_route", "refuses")
            if session_route not in ("refuses", "accepts") or (login is None and "session_route" in body):
                self.send(400, {"detail": 'session_route is "refuses" or "accepts", and goes with a login'})
                return True
            with STATE.lock:
                if login is None:
                    STATE.tokens.clear()
                else:
                    STATE.ended[login] = session_route
            self.send(200, {"ok": True})
            return True
        if path == "/module-login" and method == "GET":
            query = {key: values[0] for key, values in parse_qs(url.query).items()}
            if query.get("module_key") != MODULE_KEY or not query.get("redirect_uri") or not query.get("state"):
                self.send(400, {"detail": "module_key, redirect_uri and state are required, and the module key must be this module's"})
                return True
            ticket = secrets.token_urlsafe(24)
            STATE.login_tickets[ticket] = (time.time() + 60, query["state"])
            self.send_response(303)
            self.send_header("Location", f"{query['redirect_uri']}?{urlencode({'ticket': ticket, 'state': query['state']})}")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return True
        if not path.startswith("/api/v1/"):
            return False
        parts = path.strip("/").split("/")[2:]  # after api/v1
        if method == "GET" and path == LIVE_PATH and self.headers.get("Upgrade", "").lower() == "websocket":
            offered = [p.strip() for p in self.headers.get("Sec-WebSocket-Protocol", "").split(",")]
            ticket = next((p[len("ticket."):] for p in offered if p.startswith("ticket.")), None)
            if LIVE_SUBPROTOCOL not in offered or ticket not in STATE.live_tickets:
                self.send(403, {"detail": "no live ticket this stub gave"})
                return True
            recording = STATE.live_tickets.pop(ticket)
            self.live(subprotocol=LIVE_SUBPROTOCOL, recording=recording,
                      handshake={"subprotocols": offered, "origin": self.headers.get("Origin")})
            return True
        if method == "GET" and len(parts) == 4 and parts[0] == "files" and parts[3] == "download":
            return self.signed_file(parts[1], parts[2], parse_qs(url.query))
        if method == "POST" and path == "/api/v1/module-auth/token/":
            if not self.credentialed():
                return True
            ticket = self.json_body().get("ticket")
            deadline, login = STATE.login_tickets.pop(ticket, (0, None)) if isinstance(ticket, str) else (0, None)
            if deadline < time.time():
                self.send(400, {"detail": "The ticket is unknown, used or expired."})
            else:
                self.send(200, STATE.new_token(login))
            return True
        if method == "GET" and parts == ["module-auth", MODULE_KEY, "session"]:
            if self.credentialed(bearer_required=True, session_route=True):
                self.send(200, {"module_key": MODULE_KEY, "tenant_id": TENANT, "user": USER})
            return True
        if method == "POST" and parts == ["module-auth", MODULE_KEY, "token", "refresh"]:
            if self.credentialed(bearer_required=True, session_route=True):
                with STATE.lock:
                    login = STATE.tokens.get(self.bearer())
                self.send(200, STATE.new_token(login))
            return True
        if not self.credentialed():
            return True
        if method == "POST" and len(parts) == 7 and parts[0] == "flows" and parts[2] == "runs" and parts[4] in ("input-files", "artifacts") and parts[6] == "signed-url":
            return self.mint(parts)
        if method == "POST" and len(parts) == 5 and parts[0] == "flows" and parts[2] == "steps" and parts[4] == "live-transcription-sessions":
            return self.live_ticket(parts)
        self.path = "/api/eneo/" + self.path[len("/api/v1/"):]
        return False

    def mint(self, parts):
        """A signed URL for a run's input file or artifact: on this stub, which the backend rebases to the host it reaches it on."""
        fid, run_id, kind, file_id = parts[1], parts[3], parts[4], parts[5]
        known = (AUDIO if kind == "input-files" else {f: PDF for f in FILE.values()})
        if fid not in FLOWS or run_state(run_id) is None or file_id not in known:
            self.send(404, {"code": "flow_run_file_not_found", "detail": "File not found."})
            return True
        signature = secrets.token_urlsafe(16)
        STATE.signatures.add(signature)
        disposition = self.json_body().get("content_disposition") or "attachment"
        query = urlencode({"sig": signature, "disp": disposition})
        route = "audio" if kind == "input-files" else "artifact"
        self.send(200, {"url": f"http://{self.headers.get('Host')}/api/v1/files/{route}/{file_id}/download/?{query}", "expires_at": int(time.time()) + 900})
        return True

    def signed_file(self, route, file_id, query):
        """The file a signed URL names, with Range; the signature is the credential, so no header is asked for."""
        if query.get("sig", [""])[0] not in STATE.signatures:
            self.send(403, {"detail": "The signed URL is not valid."})
        elif route == "audio" and file_id in AUDIO:
            disposition = query.get("disp", ["inline"])[0]
            self.ranged(AUDIO[file_id], "audio/wav", {"Content-Disposition": f'{disposition}; filename="inspelning.wav"'})
        elif route == "artifact" and file_id in FILE.values():
            disposition = query.get("disp", ["inline"])[0]
            self.ranged(PDF, "application/pdf", {"Content-Disposition": f'{disposition}; filename="Protokoll kommunstyrelsen 2026-09-24.pdf"'})
        else:
            self.send(404, {"detail": "File not found."})
        return True

    def live_ticket(self, parts):
        if parts[1] not in FLOWS:
            self.send(404, {"code": "flow_not_found", "detail": "Flow not found."})
            return True
        recording = self.json_body().get("recording_id")
        ticket = secrets.token_urlsafe(16)
        STATE.live_tickets[ticket] = recording if isinstance(recording, str) else ""
        STATE.count("live_tickets")
        self.send(201, {"ticket": ticket, "websocket_path": LIVE_PATH, "subprotocol": LIVE_SUBPROTOCOL,
                        "expires_at": (datetime.now(timezone.utc) + timedelta(seconds=60)).isoformat(), "sample_rate": 16000,
                        "max_seconds": 18000, "model": {"id": "7d0c7a8e-8b4c-4c1e-9d3e-2f4b6a1c9e10", "name": "Pianissimo"}})
        return True

    def drain(self):
        """A request's body, read in 64 KB pieces and not kept but for its first 8 KB (the multipart head): (bytes, how, head)."""
        total, head = 0, b""

        def took(data):
            nonlocal total, head
            total += len(data)
            if len(head) < 8192:
                head += data[: 8192 - len(head)]
            if UPLOAD_DELAY:
                time.sleep(UPLOAD_DELAY)

        if "chunked" in (self.headers.get("Transfer-Encoding") or "").lower():
            while True:
                size = int(self.rfile.readline().split(b";")[0].strip() or b"0", 16)
                if size == 0:
                    while self.rfile.readline() not in (b"\r\n", b"\n", b""):
                        pass
                    return total, "chunked body complete", head
                left = size
                while left:
                    data = self.rfile.read(min(65536, left))
                    if not data:
                        return total, "eof inside a chunk", head
                    left -= len(data)
                    took(data)
                self.rfile.readline()
        length = self.headers.get("Content-Length")
        if length is None:
            return 0, "no body framing", head
        left = int(length)
        while left:
            data = self.rfile.read(min(65536, left))
            if not data:
                return total, "eof before Content-Length", head
            left -= len(data)
            took(data)
        return total, "Content-Length body complete", head

    def upload(self):
        """An upload: drained, and one record of it in upstream.py's format (deploy/acceptance/upload/). (bytes, head)."""
        started = time.time()
        received, how, head = self.drain()
        finished = time.time()
        record = {
            "request_line": f"{self.command} {self.original_path} {self.request_version}",
            "content_length": self.headers.get("Content-Length"),
            "transfer_encoding": self.headers.get("Transfer-Encoding"),
            "expect": self.headers.get("Expect"),
            "content_type": (self.headers.get("Content-Type") or "")[:60],
            "connection": self.headers.get("Connection"),
            "bytes_received": received,
            "how": how,
            "seconds": round(time.time() - started, 2),
            "started_at": started,
            "finished_at": finished,
        }
        with STATE.lock:
            STATE.log.append(record)
            STATE.stats["uploads"] += 1
            STATE.stats["last_upload_bytes"] = received
        return received, head

    # ---- the BFF role ----

    def resumable_upload(self, path, method):
        parts = path.strip("/").split("/")
        key = "/".join(parts[:5])
        with STATE.lock:
            upload = STATE.incoming_uploads.get(key)
            if method == "PUT" and upload is None:
                metadata = self.json_body()
                upload = {"metadata": metadata, "offset": 0, "chunk_size": 4 * 1024 * 1024,
                          "state": "receiving", "file_id": None, "failure": None}
                STATE.incoming_uploads[key] = upload
            if upload is None:
                return self.send(404, {"detail": "Upload not found"})
            if method == "PATCH":
                if int(self.headers.get("Upload-Offset", "-1")) != upload["offset"]:
                    return self.send(409, {"detail": "Upload offset differs"})
                if len(self.raw) > min(upload["chunk_size"], upload["metadata"]["size"] - upload["offset"]):
                    return self.send(413, {"detail": "Part too large"})
                upload["offset"] += len(self.raw)
            if method == "POST" and parts[5:] == ["complete"] and upload["state"] == "receiving":
                if upload["offset"] != upload["metadata"]["size"]:
                    return self.send(409, {"detail": "Upload is incomplete"})
                upload.update(state="complete", file_id=new_file_id(upload["offset"]))
                STATE.stats["uploads"] += 1
                STATE.stats["last_upload_bytes"] = upload["offset"]
            if method == "DELETE":
                del STATE.incoming_uploads[key]
                return self.send(204, b"")
            return self.send(200, {k: v for k, v in upload.items() if k != "metadata"})

    def do_PUT(self):
        if not self.eneo_route():
            self.send(404, {"detail": "stub: " + self.path})

    def do_DELETE(self):
        if not self.eneo_route():
            self.send(404, {"detail": "stub: " + self.path})

    def do_GET(self):
        if self.eneo_route():
            return
        url = urlparse(self.path)
        path = url.path.rstrip("/") + "/"
        if path.startswith("/api/live/") and self.headers.get("Upgrade", "").lower() == "websocket":
            return self.live(recording=parse_qs(url.query).get("recording_id", [""])[0])
        if path == "/api/auth/status/":
            return self.send(200, {"authenticated": True, "user": USER, "session_ends_in": 8 * 60 * 60, "max_upload_bytes": 1024**3})
        if path == "/api/branding/":
            return self.send(200, {"organization": ORGANIZATION})
        if path == "/api/healthz/":
            return self.send(200, BUILD)
        if path == "/api/branding/theme.css/":
            return self.send(200, theme_css(ACCENT).encode(), "text/css; charset=utf-8")
        if path in ("/api/branding/logo/light/", "/api/branding/logo/dark/") and CUSTOM_LOGO:
            return self.send(200, LOGOS[path.split("/")[-2]], "image/svg+xml")
        if path == "/api/eneo/flows/":
            listed = [f for f in FLOWS.values() if f["listed"]]
            return self.send(200, {"has_more": False, "count": len(listed), "items": [
                {**f["published"], "is_published": True, "space_id": f["space"][0], "space_name": f["space"][1],
                 "input_type": "audio", "delivery": (f["contract"].get("final_output") or {}).get("delivery")}
                for f in listed]})
        parts = path.strip("/").split("/")
        if len(parts) < 5 or parts[:3] != ["api", "eneo", "flows"]:
            return self.send(404, {"detail": "stub: " + path})
        fid, rest = parts[3], parts[4:]
        f = FLOWS.get(fid)
        if f is None:
            return self.send(404, {"code": "flow_not_found", "detail": "Flow not found."})
        if fid == F4 and rest in (["published"], ["run-contract"]):
            return self.send(409, {"code": "flow_assistant_snapshot_republish_required", "eneo_error_code": 9000,
                                   "message": "Step 1 (Transkribera ljud): Assistant snapshot is missing or uses an "
                                              "unsupported schema_version. Republish the flow before running it."})
        if rest == ["published"]:
            return self.send(200, f["published"])
        if rest == ["run-contract"]:
            return self.send(200, f["contract"])
        if rest == ["graph"]:
            graph = GRAPH_WITH_REVIEW if fid == F2 else GRAPH
            run = run_state(parse_qs(url.query).get("run_id", [""])[0])
            if run is None:
                return self.send(200, graph)
            # A fixture run of a flow with steps of its own carries their graph.
            graph = run.get("graph", graph)
            # Each step's status in the run, and why an audio step's live text is not used, once it decided.
            reasons = {step["step_id"]: step.get("live_fallback_reason") for step in run["steps"]}
            return self.send(200, {**graph, "nodes": [dict(n, run_status=s, live_fallback_reason=reasons.get(n["id"]))
                                                      for n, s in zip(graph["nodes"], run["step_status"])]})
        if rest == ["runs"]:
            # Intervju till sammanfattning has a run waiting for its review: the setup lists it first, and it is the whole list.
            earlier = {
                # Runs named and dated by their form (the meeting's name and day), and some without; one more than the
                # setup's latest runs, so the whole list is reached with Visa alla.
                F1: [{"id": RUN["done"], "flow_id": fid, "status": "completed", "created_at": "2026-09-23T09:00:00Z",
                      "run_label": "Styrelsemöte", "run_date": "2026-09-22"},
                     {"id": RUN["failed"], "flow_id": fid, "status": "failed", "created_at": "2026-09-22T14:30:00Z"},
                     {"id": RUN["pdf"], "flow_id": fid, "status": "completed", "created_at": "2026-09-19T12:15:00Z",
                      "run_label": "Avdelningsmöte", "run_date": "2026-09-19"},
                     {"id": RUN["plain"], "flow_id": fid, "status": "completed", "created_at": "2026-09-17T08:05:00Z"}],
                F2: [{"id": RUN["review"], "flow_id": fid, "status": "awaiting_review", "created_at": "2026-09-24T09:00:00Z"}],
            }.get(fid, [])
            return self.send(200, {"items": earlier, "has_more": False, "count": len(earlier)})
        if len(rest) < 2 or rest[0] != "runs":
            return self.send(404, {"detail": "stub: " + path})
        run_id, what = rest[1], rest[2:]
        if len(what) == 3 and what[0] == "input-files" and what[2] == "audio" and what[1] in AUDIO:
            return self.audio(AUDIO[what[1]])
        if len(what) == 3 and what[0] == "artifacts" and what[2] == "content":
            # As the backend answers: under the file's name, and the PDF inline only where the page asks for it.
            if what[1] == FILE["text"]:
                return self.send(200, TEXT_FILE_BODY, "text/plain;charset=utf-8", {"Content-Disposition": named("attachment", TEXT_FILE["name"])})
            inline = parse_qs(url.query).get("disposition", [""])[0] == "inline"
            pdf_name = next(f["name"] for f in FILES if f["file_id"] == FILE["pdf"])
            return self.send(200, PDF, "application/pdf", {"Content-Disposition": named("inline" if inline else "attachment", pdf_name)})
        run = run_state(run_id, poll=what == ["status"])
        if run is None:
            return self.send(404, {"code": "flow_run_not_found", "detail": "Run not found."})
        if what in ([], ["status"]):
            body = {"id": run_id, "flow_id": fid, "status": run["status"], "flow_version": f["published"]["published_version"],
                    "created_at": "2026-09-24T09:00:00Z", "revision": 1}
            if not what:
                # The details the run was started with, which the flow's page shows beside the run.
                body.update(finished_at="2026-09-24T09:02:00Z", result=run.get("result"),
                            result_files=run.get("result_files", []), error=run.get("error"),
                            input_payload_json={"deltagare": ["Anna Berg", "Erik Lund"]} if fid == F1 else {})
                if run_id in REGENERATED:
                    body["input_payload_json"]["transcript_regeneration"] = {"source": "reviewed_transcript"}
            return self.send(200, body)
        if what == ["steps"]:
            return self.send(200, run["steps"])
        if len(what) == 3 and what[0] == "steps" and what[2] == "transcript-words":
            step = next((step for step in run["steps"] if step["step_id"] == what[1]), None)
            transcript = (step or {}).get("input_payload_json", {}).get("transcription")
            if transcript is None:
                return self.send(404, {"detail": "Transcript words not found."})
            return self.send(200, {
                "flow_run_id": run_id, "step_id": what[1], "segments_hash": transcript["segments_hash"],
                "alignment": transcript.get("alignment", "fixture"), "stale": False,
                "segments": [{"segment_index": index, "words": [dict(word, probability=word.get("probability")) for word in segment["words"]]}
                             for index, segment in enumerate(transcript["segments"])],
            })
        if what == ["review-checkpoints", "active"]:
            return self.send(200, PAUSES.get(run_id))
        if what == ["transcript-corrections"]:
            return self.send(200, corrections(run_id))
        return self.send(404, {"detail": "stub: " + path})

    def do_POST(self):
        if self.eneo_route():
            return
        parts = urlparse(self.path).path.strip("/").split("/")
        if is_upload(parts):
            # An upload is drained as it arrives and never held: a gigabyte must not cost the stub a gigabyte.
            received, head = self.upload()
            if b'filename="langsam' in head:
                time.sleep(6)  # holds the sending view on screen long enough to look at it
            if b'filename="for-lang' in head:
                return self.send(400, {"code": "flow_run_audio_exceeds_limit", "eneo_error_code": 9000,
                                       "message": "Audio exceeds the longest recording"})
            if b'filename="trasig' in head:
                return self.send(500, {"detail": "Internal Server Error"})
            if b'filename="html' in head:
                return self.send(502, b"<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>",
                                 ctype="text/html")
            if b'filename="avbruten' in head:
                self.close_connection = True  # no answer at all: the connection closes under the request
                return None
            if b'filename="trunkerad' in head:
                return self.send(201, b'{"id": "00000000-0000-4000-a000-', ctype="application/json")
            return self.send(201, {"id": new_file_id(received), "filename": "upload"})
        if parts[:2] == ["api", "auth"]:
            return self.send(200, {"ok": True})
        if len(parts) >= 5 and parts[:3] == ["api", "eneo", "flows"]:
            fid, rest = parts[3], parts[4:]
            if len(rest) == 5 and rest[0] == "runs" and rest[2] == "steps" and rest[4] == "transcript-regenerations":
                run_id = new_run_id(next(NEW_RUN))
                regenerated(rest[1], run_id)
                STARTED[run_id] = 0
                return self.send(201, {"run": {"id": run_id, "flow_id": fid, "status": "queued", "revision": 1},
                                       "created": True, "source_run_id": rest[1], "correction_revision": 1,
                                       "first_regenerated_step_id": REPORT_STEP_ID})
            # Approving and resuming a pause: answered from copies, so a parallel test still sees the pause as it was.
            if len(rest) == 5 and rest[0] == "runs" and rest[2] == "review-checkpoints" and rest[4] in ("approve", "resume"):
                checkpoint = dict(PAUSES[rest[1]], state="approved")
                if rest[4] == "approve":
                    return self.send(200, checkpoint)
                run_id = new_run_id(next(NEW_RUN))
                STARTED[run_id] = 0
                return self.send(200, {"checkpoint": dict(checkpoint, state="resumed"),
                                       "run": {"id": run_id, "flow_id": fid, "status": "running", "revision": 2,
                                               "flow_version": FLOWS[fid]["published"]["published_version"]}})
            # A retry of a failed run: a child run that reuses the first step.
            if len(rest) == 3 and rest[0] == "runs" and rest[2] == "retry":
                run_id = new_run_id(next(NEW_RUN))
                STARTED[run_id] = 0
                return self.send(201, {"run": {"id": run_id, "flow_id": fid, "status": "queued",
                                               "flow_version": FLOWS[fid]["published"]["published_version"]},
                                       "created": True, "source_run_id": rest[1],
                                       "first_executed_step_order": 2, "reused_step_orders": [1]})
            if rest == ["runs"]:
                if fid == F3:
                    return self.send(409, {"code": "flow_run_stale_version", "detail": "The flow has a newer published version."})
                # As Eneo checks a step's input: a live transcript only with streamed audio, and streamed only with files.
                # The audio step's entry, whichever others the run has: a flow may take documents at steps of their own.
                audio = (self.json_body().get("step_inputs") or {}).get(AUDIO_STEP_ID, {})
                if audio.get("live_transcript_id") and not audio.get("streamed"):
                    return self.send(400, {"code": "flow_run_live_transcript_requires_streamed",
                                           "message": "A live transcript is sent only with streamed audio: set streamed."})
                if audio.get("streamed") and not audio.get("file_ids"):
                    return self.send(400, {"code": "flow_run_streamed_requires_audio_files",
                                           "message": "Only the audio files of an audio step can have been streamed."})
                run_id = new_run_id(next(NEW_RUN))
                STARTED[run_id] = 0
                if audio.get("streamed"):
                    TRANSCRIBED[run_id] = transcribed(audio.get("live_transcript_id"))
                return self.send(201, {"id": run_id, "flow_id": fid, "status": "queued",
                                       "flow_version": FLOWS[fid]["published"]["published_version"]})
        return self.send(404, {"detail": "stub: " + self.path})


    def do_PATCH(self):
        if self.eneo_route():
            return
        body = json.loads(self.raw or b"{}")
        parts = urlparse(self.path).path.strip("/").split("/")
        # Saving the transcript's corrections of a run the page started (a fixture run's stay as they are: 404).
        if len(parts) == 9 and parts[:3] == ["api", "eneo", "flows"] and parts[4] == "runs" and parts[6] == "steps" \
                and parts[8] == "transcript-corrections" and parts[5] in STARTED:
            return self.send(*save_corrections(parts[5], body))
        # Saving a pause's edit (the names): the edited value comes back as the pause's own, one revision on.
        if len(parts) == 8 and parts[:3] == ["api", "eneo", "flows"] and parts[4] == "runs" and parts[6] == "review-checkpoints":
            checkpoint = PAUSES[parts[5]]
            if checkpoint["state"] != "awaiting_review":
                return self.send(409, {"code": "flow_review_not_active", "detail": "The review is no longer active."})
            payload = dict(checkpoint["current_payload_json"])
            if isinstance(body.get("edited_value"), dict):
                payload["structured"] = body["edited_value"]
            else:
                payload["text"] = body.get("edited_value")
            return self.send(200, dict(checkpoint, revision=checkpoint["revision"] + 1, current_payload_json=payload))
        return self.send(404, {"detail": "stub: " + self.path})


ThreadingHTTPServer.request_queue_size = 64
ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()
