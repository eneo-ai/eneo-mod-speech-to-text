# Eneo-integration

## Så byggs en körning

Appen bygger körningen från Eneos publicerade flödeskontrakt:

1. `GET /api/v1/flows/{flowId}/run-contract/` hämtas innan användaren kör flödet.
2. Varje post i `steps_requiring_input` som tar emot filer får sin plats på sidan (`frontend/lib/upload.ts`). Ljudsteget är steget vars `input_format` är `audio`, var det än står i flödet: det får inspelningen, live-texten och den uppladdade ljudfilen. Varje annat filsteg blir ett uppladdningsfält i formuläret, i `step_order`, med flödesförfattarens `label` som namn och `description` som hjälptext. Ett flöde utan ljudsteg har bara uppladdningsfält, ett för varje filsteg.
3. Varje fil kontrolleras mot sitt eget stegs `max_file_size_bytes` och `accepted_mimetypes`, antalet filer i ett fält mot stegets `max_files` och körningens alla filer mot kontraktets `aggregate_max_files` (`frontend/lib/flow-session.ts`). Ett steg kräver en fil om kontraktet inte säger `required: false`. Ett obligatoriskt fält utan fil sägs i formuläret innan något laddas upp.
4. Varje fil laddas upp till sitt eget steg, ljudet först och sedan fälten i flödets ordning: `POST /api/v1/flows/{flowId}/steps/{stepId}/runtime-files/`.
5. Körningen startas först när alla filer är uppladdade, med en post för varje steg som fick filer:

```json
{
  "expected_flow_version": 3,
  "step_inputs": {
    "audio-step-id": {
      "file_ids": ["uploaded-audio-id"]
    },
    "document-step-id": {
      "file_ids": ["uploaded-file-id-1", "uploaded-file-id-2"]
    }
  }
}
```

Det som bara en inspelning säger om sina filer (`streamed`, `live_transcript_id` och `single_recording`) står i ljudstegets post och aldrig i ett uppladdningsfälts. "Starta en ny körning" skickar varje stegs filer från den tidigare körningen igen. Tar något steg inte längre emot dem, eller kräver ett steg filer som körningen aldrig fick, ber sidan om en ny inspelning eller nya filer i stället (`startAgainRequest` i `frontend/lib/submit-run.ts`).

Ett flöde kan i Eneo ha en egen tid för uppladdade filer, kortare än körningens. När tiden har gått tar Eneo bort filerna men behåller körningen och det den skapade, och stegen som fick filerna har `runtime_input_files_removed_at`. Sidan gör då så här:

- "Starta en ny körning" visas inte om någon av körningens filer är borttagen, så att en ny körning aldrig läser bara en del av underlaget.
- "Försök igen" fungerar när stegen som är kvar inte läser de borttagna filerna. Annars svarar Eneo `flow_run_input_files_removed`, och sidan ber om en ny inspelning eller nya filer.
- Transkriberingen går att läsa och rätta, men inte att lyssna på.

Ett steg kan vara inställt i Eneos flödesbyggare på att läsa varje uppladdad fil för sig, med ett modellanrop per fil. Körningskontraktet säger inte vilka steg som gör det, så modulen visar steget som vilket uppladdningsfält som helst. Fyra saker skiljer ett sådant fält för den som bygger flödet:

- Sätt `max_files` lågt. Fältet säger gränsen under sitt namn ("högst 3 filer") och tar inte emot fler; hur många filer som inte lades till står under fältet.
- Körningen tar längre tid, eftersom filerna läses en i taget. Väntevyn visar steget som pågående men inte vilken fil det läser: Eneo säger antalet först när körningen har misslyckats.
- Stegets försök är allt eller inget. Avbryts steget, till exempel av sin tidsgräns, läser "Försök igen" filerna från den första igen.
- Ett valfritt fält som lämnas tomt ger en tom lista när steget också läser tidigare steg. Är filerna stegets enda underlag misslyckas körningen i stället: gör fältet obligatoriskt.

Misslyckas en körning i ett uppladdningsfälts steg beskriver sidan felet med fältets namn och aldrig som ett fel i ljudet (`failedStepFiles` i `frontend/lib/run-result.ts` och `runErrorView` i `frontend/lib/run-failure.ts`). Kunde ingen text läsas (`typed_io_empty_extraction`) säger sidan om fältet fick en fil, flera filer eller lämnades tomt (har Eneo tagit bort någon av filerna sedan dess säger sidan inget antal), och vägen vidare är **Välj nya filer** tillbaka till formuläret; Eneo säger vilket steg det gäller men inte vilken fil. Har felet `details.completed_items` och `details.total_items`, och `total_items` är antalet filer steget fick, säger sidan hur många filer steget hann läsa. Eneo räknar även annat än filer på samma sätt, till exempel delarna av en lång text, och då säger sidan inget antal.

Uppladdning och start går genom `frontend/lib/submit-run.ts`, som provar om vid tillfälliga fel och startar körningen med samma idempotensnyckel vid varje försök: [Inspelaren](recording.md#uppladdning-och-nya-försök). En inspelning har en egen nyckel. För ett formulär eller en vald fil räknas nyckeln fram ur begäran och en identitet för sändningen (`frontend/lib/flow-session.ts`). Identiteten sparas i flikens utkast, med formulärets uppgifter och talarval, innan något skickas, och byts när Eneo har bekräftat körningen. Ett nytt tryck efter ett fel eller ett uteblivet svar ger samma körning så länge identiteten finns kvar och begäran är densamma: samma uppgifter, samma filer och samma publicerade version av flödet. Ett formulär utan fil gör det också efter en omladdning av fliken, eftersom identiteten och uppgifterna finns kvar i utkastet. Valda filer, ljudfilen och uppladdningsfältens, finns bara i fliken: de måste väljas igen efter en omladdning och får då nya fil-id, som ingår i begäran, så då blir det en ny körning. En ny sändning av samma formulär ger en ny körning.

Formulärets värden skickas som `input_payload_json`. Ett formulärfält kan i Eneos flödesbyggare få rollen `run_label` (ett textfält, "Namnge körningen efter fältet") eller `run_date` (ett datumfält). Eneo sätter då körningens `run_label` och `run_date` från fälten när körningen skapas, och dokumenten den skapar heter efter dem: `Styrelsemöte 2026-09-22.docx` i stället för flödets namn och startdagen. Listan över tidigare körningar (`GET …/runs/?mine=true`) har båda, och appen visar körningen med namn och datum utan att läsa varje körnings detaljer. Appen skickar själv ingen `run_label`.

Webbläsaren anropar alltid modulens `/api/eneo/...`; vilka rutter som släpps igenom står i [API-referens](api-referens.md) och reglerna i [Backend](backend.md#tillåtelselistan-för-eneo-anrop).

En körning kan bli klar fast ett steg saknade något det skulle läsa. Eneo markerar då steget i `diagnostics` (`GET …/runs/{runId}/steps/`). Resultatsidan visar varningen "Klar, men kontrollera resultatet" ovanför resultatet, med stegets namn, och samma besked under steget i "Hur resultatet togs fram" (`frontend/lib/input-loss.ts`). Tre koder ger varningen, samma som på Eneos egen körningssida:

| Kod | Vad som hände |
|---|---|
| `empty_flow_input` | Körningen startade utan text eller filer till steget, till exempel för att ett valfritt fält lämnades tomt. |
| `empty_prior_step_input` | Det tidigare steget gav ingen text. |
| `runtime_input_source_text_unavailable` | En uppladdad fil hade ingen läsbar text, till exempel en skannad PDF. Resultatet bygger inte på den filen. |

Övriga koder i `diagnostics` visas inte.

En körning vars resultat går till flödets mottagare (`result.kind` är `outbound_http`) kan bli klar innan mottagaren har bekräftat resultatet. Appen läser då `GET …/runs/{runId}/status/` (`result_delivery`, `frontend/lib/follow-run.ts`) så länge utskicket är `sending` eller `retry_scheduled`, och läser inte körningens detaljer igen.

Ett dokument utan egen text på sidan förhandsvisas med texten som stegets modell skrev (`fileText` i `frontend/lib/run-files.ts`). Ett Word- eller PDF-steg kan ha diagram i den texten, som kodblock märkta `chart`. Eneo ritar dem som bilder i filen. Sidan ritar inga diagram: den skriver diagrammets namn, att bilden finns i filen och samma tabell med siffror som filen har (`frontend/lib/chart-blocks.ts`). Har steget valt bort tabellen (`"table": false`) visas bara namnet.

## Granskning och talarmappning

Ett publicerat flöde kan ha steg med `review_policy` som pausar körningen i status `awaiting_review`. Appen följer körningen (`GET …/runs/{runId}/status/`, `frontend/lib/follow-run.ts`) och hämtar då den aktiva checkpointen. Talarmappning är en sådan checkpoint (`review_mode = "edit"`, stegtypen `output_mode = "speaker_mapping"`): användaren väljer en deltagare per talare i "Namnge talarna", och "Spara namnen" skickar mappningen som stegets output (`edited_value` är alltid stegets output i sig, aldrig payload-kuvertet). Sidans "Godkänn och fortsätt" anropar sedan `approve` och `resume` (med `Idempotency-Key`) och appen fortsätter följa körningen. Granskningen är ett byggalternativ och av i en publicerad image ([Drift](operations.md#miljövariabler)).

Anropen mot Eneo (alla via [tillåtelselistan](backend.md#tillåtelselistan-för-eneo-anrop)):

- `GET …/runs/{runId}/review-checkpoints/active/`, `PATCH …/review-checkpoints/{checkpointId}/` med `expected_checkpoint_revision`, och `POST …/approve/`, `…/reject/`, `…/resume/`.

### Spelaren och transkriberingen

Vyn spelar upp inspelningen med en transkribering som följer ljudet. Segmenten (talare, start och slut per replik) kommer från `GET …/runs/{runId}/steps/`, ordtiderna från `GET …/steps/{stepId}/transcript-words/` (404 betyder inga ordtider, och då markeras bara repliken). Ordtiderna kommer från flödets tjänst för ordtider och talare (Vemsa), också när flödet inte identifierar talare. Kunde tjänsten inte ta fram dem säger transkriberingens `word_timing` `{"status": "failed"}`, och vyn säger då att ett klick spelar från början av avsnittet, eftersom bara avsnittens tider finns. Ordet som sägs fylls i takt med talet, som i sångtexter, och orden före det i meningen behåller en ljusare ton; det ritas bildruta för bildruta utan att listan ritas om, och ljudet strömmas via modulens backend ([Backend](backend.md#filer-ut-ur-eneo)). Ett ord som ordtiderna anger med sannolikhet 0 kunde inte placeras i ljudet och sträcker sig över resten av sitt fönster; när ljudet spelas slutar det där nästa ord börjar, och en replik som det gjorde längre slutar med sina ord, så det tänds inte över orden efter det.

### Rättningar

Repliker kan rättas i spelaren och en replikgrupp kan byta talare. Rättningarna är icke-destruktiva: de sparas per ändring som ett komplett ersättningsset (`PATCH …/steps/{stepId}/transcript-corrections/`, schema 3, med `expected_revision` och transkriberingens hash), och Eneo viker in dem när granskningen godkänns. Originalet ändras aldrig, och en föråldrad hash, ett ogiltigt ankare eller en annan revision blir aldrig en lyckad överskrivning. Schemat och reglerna för teckenpositioner finns i `frontend/lib/transcript-corrections.ts` och dess tester. Efter en rättning av en färdig körning kan dokumentet göras om ur den granskade transkriberingen: `POST …/steps/{stepId}/transcript-regenerations/` skapar en ny körning, och källkörningen och dess filer ändras aldrig (`frontend/lib/regenerate.ts`).

När körningen är klar kan talarna namnges: "Namnge talare" i transkriberingens talarrad, eller "Byt namn på" i en repliks "Ändra talare". Namnen hör till samma rättningsset (`speaker_names`, etikett till namn) och skickas med varje sparning, bara för transkriberingens etiketter och de talare som talarbytena ger. Ett namn ersätter namnet från ett namngivningssteg, `null` tar bort det (talaren heter "Talare N" igen) och en etikett utan post behåller stegets namn. Samma regel gäller i spelaren, i texten som kopieras och laddas ner och när dokumentet görs om (`effectiveSpeakerNames` i `frontend/lib/transcript-corrections.ts`). Eneo ändrar namnen bara på en körning som är klar, och ett namn är en rad med högst 120 tecken. Namnen syns i transkriberingen direkt; dokumentet får dem när det görs om, och ett resultat som redan har skickats vidare ändras inte.

## Live-text (Strömma)

Strömma visar texten medan användaren spelar in. Flödets modell för direktinspelning skriver det strömmade ljudet, eller transkriberingsmodellen när den strömmar och flödet inte har valt någon annan. Inspelningen laddas upp och flödet körs som i Spela in, med `streamed: true` i ljudstegets indata vad som än hände med live-sessionen: också när den inte kom igång, när dess sista text inte kom i tid, när texten inte kunde sparas med inspelningen och när inspelningen skickas efter en omladdning (`frontend/lib/submit-run.ts`). Spela in och Ladda upp skickar aldrig `streamed`. Har en enda live-session hört hela inspelningen skickas också sessionens `transcript_id` som `live_transcript_id`, och körningen använder sessionens text i stället för att transkribera ljudet en gång till, också när inspelningen är uppdelad i flera filer. Kan Eneo inte använda texten transkriberar flödets transkriberingsmodell ljudfilerna, och transkriberingssteget i `GET …/runs/{runId}/steps/` säger varför (`live_fallback_reason`), med vilken modell (`transcript_model_name`) och var texten kom ifrån (`transcript_origin`, `live` eller `batch`). Resultatet visar då "Livetexten kunde inte användas" med skälet och modellen, också när körningen misslyckades eller avbröts (`liveFallbackNotice` i `frontend/lib/run-result.ts`). Medan körningen pågår har den körningslåsta grafens nod för ljudsteget samma `live_fallback_reason` så snart steget har bestämt sig. Då läses stegen en gång för modellens namn (`frontend/lib/follow-run.ts`), och vyn för körningen visar samma besked under stegen. "Starta en ny körning" med en tidigare körnings ljud skickar `streamed` och `live_transcript_id` igen från stegets `runtime_input_streamed` och `runtime_input_live_transcript_id`, på samma sätt som `single_recording` från `runtime_input_single_recording`. Eneos `ready` säger med `keeps_transcript` om sessionens text kan bli körningens, vilket den kan när sessionen namnger inspelningen; är den `false` väntar körningen inte på sessionens sista text, och inget `transcript_id` kommer. Annars väntar webbläsaren på `transcript.done` så länge som `ready` säger i `finish_within_seconds`, räknat från att den skickar `stop`, och har ingen egen tidsgräns för det. Run-kontraktets `transcription.live` säger i förväg om flödets ljudsteg kan visa live-text. Ticketen hämtas och används bara av BFF:en, och ramarna och Eneos händelser går oförändrade åt vardera håll.

```mermaid
sequenceDiagram
    accTitle: Live-text
    accDescr: Webbläsaren öppnar en WebSocket till modulens backend, som hämtar en ticket hos Eneo och öppnar Eneos WebSocket. Ljudramar går åt ena hållet och texthändelser åt det andra, oförändrade, tills webbläsaren skickar stop.
    participant B as Webbläsare
    participant M as Modulens BFF
    participant E as Eneo
    B->>M: WebSocket<br/>/api/live/FLOW/STEP<br/>recording_id
    M->>M: kontrollera Origin<br/>och session, annars<br/>stäng med 1008
    M->>E: POST live-transcription-sessions/<br/>servicenyckel<br/>och modultoken
    E-->>M: ticket och websocket_path
    M->>E: öppna Eneos WebSocket<br/>ticketen som subprotokoll
    E-->>M: ready
    M-->>B: ready
    B->>M: binära PCM-ramar
    M->>E: ramarna oförändrade
    E-->>M: transcript.delta
    M-->>B: transcript.delta<br/>oförändrad
    B->>M: stop<br/>med produced_samples
    M->>E: stop oförändrad
    E-->>M: transcript.done
    M-->>B: transcript.done<br/>oförändrad<br/>sedan stängning
```

Webbläsaren öppnar en WebSocket till `/api/live/{flowId}/{stepId}?recording_id={id}` på modulens egen origin (`frontend/lib/live-transcriber.ts`) och skickar mono PCM16 LE i 16 kHz som binära ramar och till sist `{"type":"stop","produced_samples":n}`. En inspelning i flera delar skickar också `part_start_samples`: för varje del efter den första, var i samma räkning delen började (`frontend/components/flow/live-audio.ts`). Körningen får då alla delar i ordning med `single_recording`, `streamed` och `live_transcript_id`. Nekar Eneo ticketen, till exempel 409 `flow_live_transcription_unavailable`, får webbläsaren en enda `error`-händelse med Eneos `code` och sedan en normal stängning, utom när Eneo har avslutat inloggningen: då stängs socketen med `1008 session_ended`, som vid sessionens slut; når BFF:en inte Eneo blir koden `upstream_unreachable` med `retryable: true`. Vad BFF:en själv avgör (gränser, session, användare, ticket): [Backend](backend.md#live-reläet).
