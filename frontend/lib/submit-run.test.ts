import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";

import {
  ApiError,
  deriveRunIdempotencyKey,
  startRun,
  uploadStepRuntimeFile,
  type FlowRunPublic,
  type FlowRunStep,
  type Json,
  type RunContract,
} from "./api";
import { errorAdvice, INPUT_GONE } from "./errors";
import { fakeWebLocks } from "./fake-web-locks";
import { loginState } from "./login-state";
import { createOnlineStatus, type OnlineTarget } from "./online-status";
import { INCOMPLETE_ON_DEVICE, openRecordingStore, type NewRecording, type RecordingStore, type StoredRecording } from "./recording-store";
import { uploadStepOf } from "./upload";
import {
  retryFailedRun,
  startAgain,
  startAgainRequest,
  submitRecording,
  submitRun,
  withRetry,
  type RetryWait,
  type SubmitDeps,
  type SubmitParams,
} from "./submit-run";

const apiError = (status: number, code?: string) => new ApiError(status, `HTTP ${status}`, null, code);
const uploadNetworkError = () => new ApiError(0, "Nätverksfel vid uppladdning.", null, "network_error");
const fetchFailed = () => new TypeError("Failed to fetch");
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function until(condition: () => boolean) {
  for (let i = 0; i < 1_000 && !condition(); i += 1) await settle();
  assert.ok(condition(), "never happened");
}

function fakeBrowser(onLine: boolean) {
  const target = Object.assign(new EventTarget(), { navigator: { onLine } });
  return {
    target: target as OnlineTarget,
    go(online: boolean) {
      target.navigator.onLine = online;
      target.dispatchEvent(new Event(online ? "online" : "offline"));
    },
  };
}

const contract: RunContract = {
  flow_id: "flow-1",
  published_flow_version: 3,
  steps_requiring_input: [
    { step_id: "step-audio", input_format: "audio", max_files: 10, max_file_size_bytes: 1_024 },
  ],
};

const queuedRun: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "queued" };

// A send of its own unless a test names a recording's key instead.
const params = (overrides: Partial<SubmitParams> = {}): SubmitParams => ({
  flowId: "flow-1",
  contract,
  stepId: "step-audio",
  files: [],
  inputPayload: {},
  online: createOnlineStatus(fakeBrowser(true).target),
  submissionId: "send-1",
  ...overrides,
}) as SubmitParams;

test("uploads retry network failures, 408, 429 and 5xx, waiting 1 s doubling to 60 s", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // Two server errors here (a stall is the link's, not one): a fourth would end the send (see the next test).
  const failures = [
    uploadNetworkError(),
    apiError(408, "stalled"),
    apiError(429),
    apiError(504),
    apiError(502, "upstream_unreachable"),
    fetchFailed(),
    apiError(429),
    fetchFailed(),
  ];
  let calls = 0;
  const waits: number[] = [];
  const result = withRetry(
    async () => {
      const failure = failures[calls];
      calls += 1;
      if (failure) throw failure;
      return "file-1";
    },
    { online: params().online, onWait: (wait) => void (wait && waits.push(wait.retryAt! - Date.now())) },
  );

  await settle();
  t.mock.timers.tick(999);
  await settle();
  assert.equal(calls, 1, "nothing is retried before the wait is over");
  t.mock.timers.tick(1);
  for (let i = 1; i < failures.length; i += 1) {
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(waits[i]);
  }
  assert.equal(await result, "file-1");
  assert.equal(calls, failures.length + 1);
  assert.deepEqual(waits, [1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000]);
});

test("with a try limit, a server answering with errors gets that many tries and its last error ends the wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const waits: number[] = [];
  const result = withRetry(
    async () => {
      calls += 1;
      throw apiError(calls % 2 ? 503 : 408);
    },
    { online: params().online, maxServerErrorTries: 4, onWait: (wait) => void (wait && waits.push(wait.retryAt! - Date.now())) },
  );
  // The fourth try (a 408) is the error the page shows.
  const failed = assert.rejects(result, (error) => error instanceof ApiError && error.status === 408);
  for (let i = 0; i < 3; i += 1) {
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(waits[i]);
  }
  await failed;
  assert.equal(calls, 4);
});

const busy = (retryAfterMs?: number) =>
  Object.assign(new ApiError(503, "Too many heavy operations are running.", { error: "uploads_busy" }, "uploads_busy"), { retryAfterMs });

// A file larger than one part: it goes in parts, and asks the module for its place before any byte.
const inParts = () => new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "audio/webm" });
const roomFor = (bytes: number): RunContract => ({
  ...contract,
  steps_requiring_input: [{ step_id: "step-audio", input_format: "audio", max_files: 10, max_file_size_bytes: bytes }],
});
const busyAnswer = () =>
  Response.json({ error: "uploads_busy", detail: "Too many heavy operations are running." }, { status: 503, headers: { "Retry-After": "2" } });

test("a file that goes in parts asks for its place without end, after 5, 15 and then 30 s, and goes once it has one", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5); // no spread here; the next test has it
  const file = inParts();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(init.method ?? "GET");
    if (init.method === "PUT" && methods.length <= 6) return busyAnswer();
    if (init.method === "POST") return Response.json({ offset: file.size, chunk_size: 4 * 1024 * 1024, state: "complete", file_id: "file-a", failure: null });
    return Response.json({ offset: file.size, chunk_size: 4 * 1024 * 1024, state: "receiving", file_id: null, failure: null });
  });
  const waits: number[] = [];
  const since: (number | undefined)[] = [];
  const run = submitRun(
    params({
      contract: roomFor(file.size),
      files: [{ blob: file, filename: "a.webm" }],
      onWait: (wait) => {
        if (!wait) return;
        waits.push(wait.retryAt! - Date.now());
        since.push(wait.busySince);
      },
    }),
    { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
  );
  for (let i = 0; i < 6; i += 1) {
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(waits[i]);
  }
  assert.equal((await run).id, "run-1");
  assert.deepEqual(waits, [5_000, 15_000, 30_000, 30_000, 30_000, 30_000], "past four answers: the ask carries no byte of the file");
  assert.deepEqual(methods, ["PUT", "PUT", "PUT", "PUT", "PUT", "PUT", "PUT", "POST"]);
  assert.ok(since[0] !== undefined, "a wait for a place");
  assert.deepEqual(since, since.map(() => since[0]), "the time waited counts from the first answer that the module is full");
});

test("a wait for a place is never sooner than the module asks nor longer than half a minute, and is spread by about a fifth", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const firstWait = async (error: ApiError, random: number) => {
    const draw = t.mock.method(Math, "random", () => random);
    const controller = new AbortController();
    let waited = 0;
    await assert.rejects(
      withRetry(async () => { throw error; }, {
        ...params(),
        signal: controller.signal,
        onWait: (wait) => {
          if (!wait) return;
          waited = wait.retryAt! - Date.now();
          controller.abort();
        },
      }),
    );
    draw.mock.restore();
    return waited;
  };
  assert.equal(await firstWait(busy(2_000), 0.5), 5_000, "the first wait is five seconds");
  assert.equal(await firstWait(busy(), 0.5), 5_000, "no time given: the same");
  assert.equal(await firstWait(busy(2_000), 0), 4_000);
  assert.equal(await firstWait(busy(2_000), 1), 6_000);
  assert.equal(await firstWait(busy(20_000), 0.5), 20_000, "the module's longer time");
  assert.equal(await firstWait(busy(20_000), 0), 20_000, "spread, but never sooner than the module asks");
  assert.equal(await firstWait(busy(3_600_000), 0.5), 30_000, "a time past half a minute is held to it");
  assert.equal(await firstWait(busy(30_000), 1), 30_000, "the spread never takes a wait past half a minute");
});

test("a wait for a place is not ended by the network coming back or by a press, and a cancel ends it at once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const browser = fakeBrowser(true);
  const controller = new AbortController();
  const notice: { wait: RetryWait | null } = { wait: null };
  let calls = 0;
  const waiting = withRetry(
    async () => {
      calls += 1;
      throw busy(2_000);
    },
    { online: createOnlineStatus(browser.target), signal: controller.signal, onWait: (wait) => void (notice.wait = wait) },
  );
  await until(() => notice.wait !== null);
  assert.equal(notice.wait!.busySince, Date.now(), "the page shows how long it has waited");
  assert.equal(notice.wait!.retryNow, undefined, "nothing to press: the cause is not the network");
  browser.go(false);
  browser.go(true);
  await settle();
  assert.equal(calls, 1, "the network coming back sends nothing");
  controller.abort();
  await assert.rejects(waiting, (error) => error instanceof ApiError && error.code === "upload_aborted");
  assert.equal(notice.wait, null);
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(calls, 1, "nothing more after the cancel");
});

test("a cancel while a file in parts waits for its place asks nothing more, and leaves the module no upload to remove", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const file = inParts();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(init.method ?? "GET");
    return busyAnswer();
  });
  const controller = new AbortController();
  const kept: unknown[] = [];
  let waiting = false;
  let forPlace = false;
  const sending = submitRun(
    params({
      contract: roomFor(file.size),
      files: [{ blob: file, filename: "a.webm" }],
      signal: controller.signal,
      onWait: (wait) => {
        waiting = wait !== null;
        if (wait) forPlace = wait.busySince !== undefined;
      },
      onUploadHandle: async (_index, handle) => void kept.push(handle),
    }),
    { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
  );
  await until(() => waiting);
  assert.equal(forPlace, true, "the wait is one for a place, not for the network");
  controller.abort();
  await assert.rejects(sending, { code: "upload_aborted" });
  t.mock.timers.tick(60_000);
  await settle();
  // The module answers a full place before it makes the upload (backend/app/main.py, create_upload): there is none.
  assert.deepEqual(methods, ["PUT"], "no try more, and nothing to delete");
  assert.deepEqual(kept, [], "no upload kept for a later send");
});

test("an upload an earlier send began is shown, without a position, as soon as its first ask has to wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const refusal of [busy(2_000), uploadNetworkError()]) {
    const events: string[] = [];
    const controller = new AbortController();
    const sending = submitRun(
      params({
        files: [{ blob: inParts(), filename: "del-1.webm", upload: { key: "k", id: "u", size: 1, completionRequested: false } }],
        contract: roomFor(5 * 1024 * 1024),
        signal: controller.signal,
        onProgress: (progress) => void events.push(`progress ${progress.loaded} ${progress.total} ${progress.percent}`),
        onWait: (wait) => void events.push(wait ? "wait" : "waited"),
      }),
      { upload: async () => { throw refusal; }, startRun: async () => queuedRun },
    );
    await until(() => events.includes("wait"));
    controller.abort();
    await assert.rejects(sending, { code: "upload_aborted" });
    assert.deepEqual(events.slice(0, 2), ["progress null null null", "wait"], `${refusal.code}: the page is told before the wait`);
  }
});

test("a wait after an upload has shown its position keeps the position", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const refusal of [busy(2_000), uploadNetworkError()]) {
    const file = new Blob([new Uint8Array(2_000)], { type: "audio/webm" });
    const positions: (number | null)[] = [];
    let wait: RetryWait | null = null;
    let calls = 0;
    const sending = submitRun(
      params({
        contract: roomFor(file.size),
        files: [{ blob: file, filename: "a.webm" }],
        onProgress: (progress) => void positions.push(progress.loaded),
        onWait: (next) => void (wait = next),
      }),
      {
        upload: (async (_flowId, _stepId, blob, _filename, opts = {}) => {
          calls += 1;
          opts.onProgress?.({ loaded: blob.size / 2, total: blob.size, percent: 50 });
          if (calls === 1) throw refusal;
          opts.onProgress?.({ loaded: blob.size, total: blob.size, percent: 100 });
          return { id: "file-a" };
        }) as SubmitDeps["upload"],
        startRun: async () => queuedRun,
      },
    );
    await until(() => wait !== null);
    t.mock.timers.tick(wait!.retryAt! - Date.now());
    assert.equal((await sending).id, "run-1");
    assert.deepEqual(positions, [0, 1_000, 1_000, 2_000], `${refusal.code}: once shown, the position stays through the wait`);
  }
});

test("a cancel while a short recording waits for a place sends nothing more, and the recording stays on the device", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  const controller = new AbortController();
  let uploads = 0;
  let forPlace = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ signal: controller.signal, onWait: (wait) => void (forPlace ||= wait?.busySince !== undefined) }),
    {
      upload: async () => {
        uploads += 1;
        throw busy(2_000);
      },
      startRun: async () => queuedRun,
    },
  );
  await until(() => forPlace);
  controller.abort();
  await assert.rejects(sending, { code: "upload_aborted" });
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(uploads, 1, "one send, and nothing after the cancel");
  const kept = await store.get(recording.id);
  assert.ok(kept, "the recording is still on the device");
  assert.deepEqual(kept.parts.map((part) => part.fileId), [null]);
  assert.equal((await store.listUnsent("user-1")).length, 1, "and among those not yet sent");
});

test("a small file is sent four times at most while the module is full, after 5, 15 and 30 s, and then the page says so", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.mock.method(Math, "random", () => 0.5);
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  FakeXhr.made = [];
  const waits: number[] = [];
  const sending = submitRun(
    params({
      files: [{ blob: new Blob(["a"]), filename: "a.webm" }],
      onWait: (wait) => void (wait && waits.push(wait.retryAt! - Date.now())),
    }),
    { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
  );
  let settled = false;
  const failed = sending.catch((error: unknown) => error).finally(() => (settled = true));
  for (let i = 0; i < 4; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    FakeXhr.made[i].responseHeaders = { "retry-after": "2" };
    FakeXhr.made[i].answer(503, { error: "uploads_busy", detail: "Too many heavy operations are running." });
    if (i < 3) {
      await until(() => waits.length === i + 1);
      t.mock.timers.tick(waits[i]);
    }
  }
  await until(() => settled); // a send that went on waiting would fail here, not hang
  const error = await failed;
  assert.equal(FakeXhr.made.length, 4, "each try carries the file: no more sends than for any server error");
  assert.deepEqual(waits, [5_000, 15_000, 30_000]);
  assert.ok(error instanceof ApiError && error.code === "uploads_busy");
  assert.deepEqual(errorAdvice(error), { message: "Många skickar just nu. Försök igen om en stund.", retry: true, ownerMustFix: false });
});

test("a server error between answers that the module is full keeps its own four tries where a try sends no file", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const waits: number[] = [];
  const result = withRetry(
    async () => {
      calls += 1;
      throw calls % 2 ? busy(2_000) : apiError(503);
    },
    { online: params().online, maxServerErrorTries: 4, onWait: (wait) => void (wait && waits.push(wait.retryAt! - Date.now())) },
  );
  const failed = assert.rejects(result, (error) => error instanceof ApiError && error.status === 503 && error.code === undefined);
  for (let i = 0; i < 7; i += 1) {
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(waits[i]);
  }
  await failed;
  assert.equal(calls, 8, "four answers that the module is full, and the fourth server error ends it");
});

test("a server error between answers that the module is full shares the four tries of a try that carries the file", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let calls = 0;
  const waits: number[] = [];
  const result = withRetry(
    async () => {
      calls += 1;
      throw calls % 2 ? busy(2_000) : apiError(503);
    },
    {
      online: params().online,
      maxServerErrorTries: 4,
      fileInEachTry: true,
      onWait: (wait) => void (wait && waits.push(wait.retryAt! - Date.now())),
    },
  );
  const failed = assert.rejects(result, (error) => error instanceof ApiError && error.status === 503 && error.code === undefined);
  for (let i = 0; i < 3; i += 1) {
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(waits[i]);
  }
  await failed;
  assert.equal(calls, 4);
});

test("any other 4xx stops at once with its typed error, and so does a cancelled upload", async () => {
  const failures = [
    apiError(400, "flow_run_file_not_accessible"),
    apiError(401),
    apiError(403, "insufficient_scope"),
    apiError(404),
    apiError(409, "flow_run_idempotency_conflict"),
    apiError(413),
    apiError(415),
    apiError(422),
    new ApiError(0, "Uppladdningen avbröts.", null, "upload_aborted"),
  ];
  for (const failure of failures) {
    let calls = 0;
    // A wrong retry would wait; cancelling it makes the test fail at once instead of hanging.
    const controller = new AbortController();
    await assert.rejects(
      withRetry(
        async () => {
          calls += 1;
          throw failure;
        },
        { ...params(), signal: controller.signal, onWait: (wait) => wait && controller.abort() },
      ),
      (error) => error === failure,
    );
    assert.equal(calls, 1, `${failure.status} ${failure.code ?? ""}`);
  }
});

test("offline, a send waits for the connection and continues by itself when it returns", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const browser = fakeBrowser(false);
  const online = createOnlineStatus(browser.target);
  const waits: RetryWait[] = [];
  let calls = 0;
  const result = withRetry(
    async () => {
      calls += 1;
      if (!browser.target.navigator.onLine) throw uploadNetworkError();
      return "file-1";
    },
    { online, onWait: (wait) => void (wait && waits.push(wait)) },
  );

  await until(() => waits.length === 1);
  assert.equal(online.online, false);
  browser.go(true);
  await until(() => calls === 2);
  assert.equal(await result, "file-1", "sent as soon as the connection is back, before the backoff ends");
});

test("'Försök nu' retries at once, and cancelling ends the wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const notice: { wait: RetryWait | null } = { wait: null };
  const onWait = (wait: RetryWait | null) => void (notice.wait = wait);
  let calls = 0;
  const result = withRetry(
    async () => {
      calls += 1;
      if (calls === 1) throw apiError(503);
      return "file-1";
    },
    { ...params(), onWait },
  );
  await until(() => notice.wait !== null);
  notice.wait!.retryNow!();
  assert.equal(await result, "file-1");
  assert.equal(calls, 2);
  assert.equal(notice.wait, null, "the retry notice goes away when the wait ends");

  const controller = new AbortController();
  const cancelled = withRetry(
    async () => {
      throw apiError(503);
    },
    { ...params(), signal: controller.signal, onWait },
  );
  await until(() => notice.wait !== null);
  controller.abort();
  await assert.rejects(cancelled, (error: ApiError) => error.code === "upload_aborted");
  assert.equal(notice.wait, null);

  const alreadyCancelled = new AbortController();
  alreadyCancelled.abort();
  calls = 0;
  await assert.rejects(
    withRetry(
      async () => {
        calls += 1;
        throw uploadNetworkError();
      },
      { ...params(), signal: alreadyCancelled.signal },
    ),
  );
  assert.equal(calls, 0, "a cancelled send sends nothing");
});

test("an upload a server keeps failing stops after four tries and starts no run; a run request keeps waiting", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let uploads = 0;
  let starts = 0;
  const failing = submitRun(params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }] }), {
    upload: async () => {
      uploads += 1;
      throw apiError(502, "upstream_unreachable");
    },
    startRun: async () => {
      starts += 1;
      return queuedRun;
    },
  });
  const failed = assert.rejects(failing, (error) => error instanceof ApiError && error.status === 502);
  for (let i = 1; i < 4; i += 1) {
    await until(() => uploads === i);
    t.mock.timers.tick(60_000);
  }
  await failed;
  assert.equal(uploads, 4, "each try sends the whole file again");
  assert.equal(starts, 0);

  // Giving up on a run request could leave a run Eneo made without the page knowing: it keeps waiting.
  const keys: string[] = [];
  const run = submitRun(params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }] }), {
    upload: async () => ({ id: "file-1" }),
    startRun: async (_flowId, _body, key) => {
      keys.push(key);
      if (keys.length < 7) throw apiError(503);
      return queuedRun;
    },
  });
  for (let i = 1; i < 7; i += 1) {
    await until(() => keys.length === i);
    t.mock.timers.tick(60_000);
  }
  assert.equal((await run).id, "run-1");
  assert.equal(new Set(keys).size, 1, "one run request, repeated under its key");
});

test("an upload that stalls on a weak link waits as for the network, however often, and goes once the link carries it", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  // The upload never began, or stopped moving: the link, not the server. Progress between stalls changes nothing.
  const stalls = ["not_started", "stalled", "stalled", "not_started", "stalled"].map((code) => apiError(408, code));
  let uploads = 0;
  const waits: RetryWait[] = [];
  const sending = submitRun(
    params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }], onWait: (wait) => void (wait && waits.push(wait)) }),
    {
      upload: async () => {
        const stall = stalls[uploads];
        uploads += 1;
        if (stall) throw stall;
        return { id: "file-1" };
      },
      startRun: async () => queuedRun,
    },
  );
  for (let i = 1; i <= stalls.length; i += 1) {
    await until(() => uploads === i);
    t.mock.timers.tick(60_000);
  }
  assert.equal((await sending).id, "run-1");
  assert.equal(uploads, stalls.length + 1);
  assert.equal(waits.length, stalls.length, "a wait for each stall");
  assert.ok(waits.every((wait) => wait.retryNow), "each wait is the network's: Försök igen and Avbryt");

  // A server that took the whole file and never answered is still a server that fails: four end the upload.
  let answered = 0;
  const silent = submitRun(params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }] }), {
    upload: async () => {
      answered += 1;
      throw apiError(408, "server_not_responding");
    },
    startRun: async () => queuedRun,
  });
  const failed = assert.rejects(silent, { code: "server_not_responding" });
  for (let i = 1; i < 4; i += 1) {
    await until(() => answered === i);
    t.mock.timers.tick(60_000);
  }
  await failed;
  assert.equal(answered, 4);
});

// The module's own answers when no byte of an upload arrived for its quiet time, and when its receipt ran out of time.
const quiet = { error: "upload_receive_idle", detail: "No bytes of the upload arrived within the idle timeout." };
const pastDeadline = { error: "upload_receive_timeout", detail: "The upload body did not arrive before its deadline." };

test("a whole file the module hears nothing of for its quiet time waits as for the network; one past the receipt's deadline counts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  const send = (waits: RetryWait[]) => submitRun(
    params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }], onWait: (wait) => void (wait && waits.push(wait)) }),
    { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
  );

  FakeXhr.made = [];
  const waits: RetryWait[] = [];
  const sending = send(waits);
  for (let i = 0; i < 5; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    FakeXhr.made[i].answer(408, quiet);
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(60_000);
  }
  await until(() => FakeXhr.made.length === 6);
  FakeXhr.made[5].answer(201, { id: "file-1" });
  assert.equal((await sending).id, "run-1", "five quiet answers, more than the four a failing server gets, and the flow starts");
  assert.ok(waits.every((wait) => wait.retryNow), "each wait is the network's");

  FakeXhr.made = [];
  const counted: RetryWait[] = [];
  const failed = assert.rejects(send(counted), { status: 408, code: "upload_receive_timeout" });
  for (let i = 0; i < 4; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    FakeXhr.made[i].answer(408, pastDeadline);
    if (i < 3) {
      await until(() => counted.length === i + 1);
      t.mock.timers.tick(60_000);
    }
  }
  await failed;
  assert.equal(FakeXhr.made.length, 4, "the fourth answer past the deadline ends the send");
});

test("a file in parts whose part the module hears nothing of waits as for the network; a part past the upload's deadline counts", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  const size = inParts().size;
  const status = (offset: number, state = "receiving", fileId: string | null = null) =>
    ({ offset, chunk_size: 4 * 1024 * 1024, state, file_id: fileId, failure: null });
  // The module makes the upload at its start, and hands the whole file to Eneo when asked; the parts go by XHR.
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) =>
    Response.json(init.method === "POST" ? status(size, "complete", "file-a") : status(0)));
  const taken = (xhr: FakeXhr) => xhr.answer(200, status(Number(xhr.headers["Upload-Offset"]) + (xhr.body as Blob).size));
  const send = (waits: RetryWait[]) => submitRun(
    params({ contract: roomFor(size), files: [{ blob: inParts(), filename: "a.webm" }], onWait: (wait) => void (wait && waits.push(wait)) }),
    { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
  );

  FakeXhr.made = [];
  const waits: RetryWait[] = [];
  const sending = send(waits);
  for (let i = 0; i < 5; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    assert.equal(FakeXhr.made[i].method, "PATCH");
    FakeXhr.made[i].answer(408, quiet);
    await until(() => waits.length === i + 1);
    t.mock.timers.tick(60_000);
  }
  for (let i = 5; i < 7; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    taken(FakeXhr.made[i]);
  }
  assert.equal((await sending).id, "run-1", "five quiet answers to its first part, and the flow starts");

  FakeXhr.made = [];
  const counted: RetryWait[] = [];
  const failed = assert.rejects(send(counted), (error) => error instanceof ApiError && error.status === 408 && error.code === undefined);
  for (let i = 0; i < 4; i += 1) {
    await until(() => FakeXhr.made.length === i + 1);
    FakeXhr.made[i].answer(408, { detail: "The upload part timed out" });
    if (i < 3) {
      await until(() => counted.length === i + 1);
      t.mock.timers.tick(60_000);
    }
  }
  await failed;
  assert.equal(FakeXhr.made.length, 4, "the fourth part past the deadline ends the send");
});

test("a run request Eneo keeps refusing is retried by itself ten times, then waits for the person, under the same key", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const keys: string[] = [];
  const waits: Array<RetryWait | null> = [];
  let accepting = false;
  const run = submitRun(
    params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }], onWait: (wait) => void waits.push(wait) }),
    {
      upload: async () => ({ id: "file-1" }),
      startRun: async (_flowId, _body, key) => {
        keys.push(key);
        if (!accepting) throw apiError(503);
        return queuedRun;
      },
    },
  );
  for (let i = 1; i <= 9; i += 1) {
    await until(() => keys.length === i && waits.at(-1) !== null);
    assert.equal(typeof waits.at(-1)?.retryAt, "number", `the wait after try ${i} is a countdown`);
    t.mock.timers.tick(60_000);
  }
  // The tenth refusal: no countdown, no more tries by themselves, and nothing given up.
  await until(() => keys.length === 10 && waits.at(-1) !== null);
  assert.equal(waits.at(-1)?.retryAt, null, "it waits for the person");
  t.mock.timers.tick(3_600_000);
  await settle();
  assert.equal(keys.length, 10, "an hour later it has not tried again");

  accepting = true;
  waits.at(-1)!.retryNow!();
  assert.equal((await run).id, "run-1");
  assert.equal(keys.length, 11);
  assert.equal(new Set(keys).size, 1, "the person's try is the same request, under the same key");
});

test("run creation retries network failures with the same idempotency key", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const keys: string[] = [];
  const bodies: Json[] = [];
  const deps: SubmitDeps = {
    upload: async () => ({ id: "file-1" }),
    startRun: async (_flowId, body, key) => {
      keys.push(key);
      bodies.push(body);
      if (keys.length < 3) throw fetchFailed();
      return queuedRun;
    },
  };
  const run = submitRun(
    params({
      files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }],
      inputPayload: { motesnamn: "KS" },
    }),
    deps,
  );
  await until(() => keys.length === 1);
  t.mock.timers.tick(1_000);
  await until(() => keys.length === 2);
  t.mock.timers.tick(2_000);

  assert.equal((await run).id, "run-1");
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  assert.deepEqual(bodies[0], {
    expected_flow_version: 3,
    step_inputs: { "step-audio": { file_ids: ["file-1"] } },
    input_payload_json: { motesnamn: "KS" },
  });
  assert.equal(keys[0], await deriveRunIdempotencyKey({ flowId: "flow-1", expectedFlowVersion: 3, body: bodies[0], submissionId: "send-1" }));
});

/** The browser's XMLHttpRequest where it matters here: abort() fires "abort" before it returns. */
class FakeXhr {
  static made: FakeXhr[] = [];
  upload: { onprogress: ((event: ProgressEvent) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  withCredentials = false;
  headers: Record<string, string> = {};
  status = 0;
  responseText = "";
  method = "";
  path = "";
  body?: FormData | Blob;
  constructor() {
    FakeXhr.made.push(this);
  }
  open(method: string, path: string) { this.method = method; this.path = path; }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  send(body: FormData | Blob) { this.body = body; }
  responseHeaders: Record<string, string> = {};
  getResponseHeader(name: string) {
    return name.toLowerCase() === "content-type" ? "application/json" : (this.responseHeaders[name.toLowerCase()] ?? null);
  }
  abort() {
    this.onabort?.();
  }
  answer(status: number, body: unknown) {
    this.status = status;
    this.responseText = JSON.stringify(body);
    this.onload?.();
  }
}

test("the time the module asks to wait comes with its error, from a request and from an upload alike", async (t) => {
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  FakeXhr.made = [];
  const end = loginState.begin({ id: "upload-user", email: "upload@example.test" });
  t.after(end);
  const full = JSON.stringify({ error: "uploads_busy", detail: "Too many heavy operations are running." });
  t.mock.method(globalThis, "fetch", async () =>
    new Response(full, { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "7" } }));
  await assert.rejects(startRun("flow-1", {}, "key"), (error) =>
    error instanceof ApiError && error.code === "uploads_busy" && error.retryAfterMs === 7_000);

  const upload = uploadStepRuntimeFile("flow-1", "step-audio", new Blob(["a"]), "a.webm");
  await until(() => FakeXhr.made.length === 1);
  FakeXhr.made[0].responseHeaders = { "retry-after": "5" };
  FakeXhr.made[0].answer(503, JSON.parse(full));
  await assert.rejects(upload, (error) => error instanceof ApiError && error.code === "uploads_busy" && error.retryAfterMs === 5_000);
});

test("large uploads resume after lost part and completion acknowledgements without sending bytes twice", async (t) => {
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  FakeXhr.made = [];
  const end = loginState.begin({ id: "upload-user", email: "upload@example.test" });
  t.after(end);
  const partSize = 4 * 1024 * 1024;
  const file = new Blob([new Uint8Array(partSize + 16)], { type: "audio/webm" });
  const status = { offset: 0, chunk_size: partSize, state: "receiving", file_id: null as string | null, failure: null };
  const paths: string[] = [];
  let completes = 0;
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("X-Expected-User"), "upload-user");
    paths.push(url.replace(/\/complete$/, ""));
    if (init.method === "POST") {
      completes += 1;
      status.state = "complete";
      status.file_id = "file-confirmed";
      throw fetchFailed(); // Eneo finished, but the browser lost the acknowledgement.
    }
    return Response.json(status);
  });
  const first = uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm");
  const failed = assert.rejects(first, { code: "network_error" });
  await until(() => FakeXhr.made.length === 1);
  const chunk = FakeXhr.made[0];
  assert.equal(chunk.method, "PATCH");
  assert.equal(chunk.headers["X-Expected-User"], "upload-user");
  assert.equal(chunk.headers["Upload-Offset"], "0");
  assert.equal((chunk.body as Blob).size, partSize);
  status.offset = partSize;
  chunk.onerror?.();
  await failed;
  const resumed = uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm");
  const lostComplete = assert.rejects(resumed, TypeError);
  await until(() => FakeXhr.made.length === 2);
  assert.equal(FakeXhr.made[1].headers["Upload-Offset"], String(partSize));
  assert.equal((FakeXhr.made[1].body as Blob).size, 16);
  status.offset = file.size;
  FakeXhr.made[1].answer(200, status);
  await lostComplete;
  assert.deepEqual(await uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm"), { id: "file-confirmed" });
  assert.equal(new Set(paths).size, 1, "the same Blob keeps its resource across retries");
  assert.equal(FakeXhr.made.length, 2);
  assert.equal(completes, 1);
});

test("a lost completion receipt never silently starts another upload", async (t) => {
  const file = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "audio/webm" });
  const methods: string[] = [];
  let finished = false;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    methods.push(init.method ?? "GET");
    if (init.method === "POST") { finished = true; throw fetchFailed(); }
    if (finished) return Response.json({ detail: "Receipt expired" }, { status: 404 });
    return Response.json({ offset: file.size, chunk_size: 4 * 1024 * 1024, state: "receiving", file_id: null, failure: null });
  });
  await assert.rejects(uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm"), TypeError);
  await assert.rejects(uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm"), { code: "upload_forward_failed" });
  assert.deepEqual(methods, ["PUT", "POST", "GET"]);
});

test("a forward that ended the session asks for the login, and its receipt, read after the new login, asks for the file again", async (t) => {
  // The module ends the session when Eneo confirms that the login is over while the file is forwarded: its receipt keeps
  // the failure as its own (401, no code), and the status read that meets the ended session is answered for the session.
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  FakeXhr.made = [];
  const user = { id: "upload-user", email: "upload@example.test" };
  t.after(loginState.begin(user));
  const partSize = 4 * 1024 * 1024;
  const file = new Blob([new Uint8Array(partSize + 16)], { type: "audio/webm" });
  const status = { offset: 0, chunk_size: partSize, state: "receiving", file_id: null, failure: null as unknown };
  const asked: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    asked.push(`${init.method ?? "GET"} ${url.endsWith("/complete") ? "complete" : "upload"}`);
    if (init.method === "POST") status.state = "forwarding";
    else if (!init.method && asked.filter((call) => call === "GET upload").length === 1) {
      status.state = "failed";
      status.failure = { status: 401, detail: "Not authenticated", code: null };
      return Response.json({ detail: "Not authenticated" }, { status: 401, headers: { "X-Auth-Required": "session" } });
    }
    return Response.json(status);
  });
  const kept: unknown[] = [];
  const sending = uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm", { onHandle: async (handle) => void kept.push(handle) });
  await until(() => FakeXhr.made.length === 1);
  status.offset = partSize;
  FakeXhr.made[0].answer(200, status);
  await until(() => FakeXhr.made.length === 2);
  status.offset = file.size;
  FakeXhr.made[1].answer(200, status);
  // The receipt is read again a second after the completion.
  for (let i = 0; i < 60 && !loginState.signedOut; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(loginState.signedOut, true, "the page is covered");
  assert.deepEqual(asked, ["PUT upload", "POST complete", "GET upload"], "the read met the ended session");
  loginState.observe({ authenticated: true, user, session_ends_in: 3600 }); // the same person signed in again
  const refusal = await sending.catch((error: unknown) => error);
  assert.deepEqual(asked.slice(3), ["GET upload"], "the read went again, once, and nothing was sent again");
  assert.ok(refusal instanceof ApiError);
  assert.deepEqual([refusal.status, refusal.code], [401, undefined]);
  assert.equal(errorAdvice(refusal).message, "Inloggningen hade gått ut och det här skickades inte. Försök igen.");
  assert.equal(kept.at(-1), null, "the next send makes a new upload");
});

test("an upload cancelled while the completion's answer is read is a cancel, and the next send reads the receipt instead of uploading again", async (t) => {
  const file = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "audio/webm" });
  const methods: string[] = [];
  let state = "receiving";
  let answering: AbortSignal | undefined;
  const status = () => ({ offset: file.size, chunk_size: 4 * 1024 * 1024, state, file_id: state === "complete" ? "file-stored" : null, failure: null });
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    methods.push(method);
    // The module's own rule (backend/app/main.py, cancel_upload): a forward that has begun keeps its receipt.
    if (method === "DELETE") return Response.json({ detail: "Forwarding has already started" }, { status: 409 });
    if (method !== "POST") return Response.json(status());
    // Eneo is given the file, and the answer's headers come; its body is still on its way when the person cancels.
    state = "forwarding";
    const signal = (answering = init.signal as AbortSignal);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"offset":'));
        signal.addEventListener("abort", () => controller.error(signal.reason));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
  });
  const cancel = new AbortController();
  const sending = uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm", { signal: cancel.signal });
  const outcome = sending.then(() => "uploaded", (error: unknown) => error);
  await until(() => answering !== undefined);
  cancel.abort();
  await settle();
  assert.equal(answering!.aborted, true, "the completion's read ends with the cancel");
  const error = await outcome;
  assert.ok(!(error instanceof ApiError), `a cancel, not an error to show: ${String(error)}`);
  await until(() => methods.includes("DELETE"));

  state = "complete";
  assert.deepEqual(await uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm"), { id: "file-stored" });
  assert.deepEqual(methods, ["PUT", "POST", "DELETE", "GET"], "the receipt names the file: nothing is uploaded or completed again");
});

test("a definitive completion rejection releases the handle for a fresh contract check", async (t) => {
  for (const status of [413, 422]) {
    const file = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "audio/webm" });
    const methods: string[] = [];
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      methods.push(init.method ?? "GET");
      if (init.method === "POST") return Response.json({ detail: "Contract rejects file" }, { status });
      return Response.json({ offset: file.size, chunk_size: 4 * 1024 * 1024, state: "receiving", file_id: null, failure: null });
    });
    const kept: unknown[] = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await assert.rejects(uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm", { onHandle: async (handle) => void kept.push(handle) }), { status });
      assert.equal(kept.at(-1), null, "the kept handle goes with it");
    }
    assert.deepEqual(methods, ["PUT", "POST", "PUT", "POST"]);
  }
});

test("an uncertain Eneo upload result requires an explicit new send, not an automatic duplicate", async () => {
  let attempts = 0;
  await assert.rejects(withRetry(async () => {
    attempts += 1;
    throw apiError(504, "upload_forward_failed");
  }, { online: createOnlineStatus(fakeBrowser(true).target) }), { code: "upload_forward_failed" });
  assert.equal(attempts, 1);
});

test("cancelling a large upload stops the part and releases its resource after rollback", async (t) => {
  const originalXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => { globalThis.XMLHttpRequest = originalXhr; });
  FakeXhr.made = [];
  const file = new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "audio/webm" });
  let removed = 0;
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    if (init.method === "DELETE") {
      removed += 1;
      return removed === 1 ? Response.json({ detail: "Part rolling back" }, { status: 503 }) : new Response(null, { status: 204 });
    }
    return Response.json({ offset: 0, chunk_size: 4 * 1024 * 1024, state: "receiving", file_id: null, failure: null });
  });
  const controller = new AbortController();
  const sending = uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm", { signal: controller.signal });
  const stopped = assert.rejects(sending, { code: "upload_aborted" });
  await until(() => FakeXhr.made.length === 1);
  controller.abort();
  await stopped;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(removed, 2);
  assert.equal(FakeXhr.made.length, 1);
  await assert.rejects(uploadStepRuntimeFile("flow-1", "step-audio", file, "inspelning.webm", { signal: controller.signal }), { code: "upload_aborted" });
  assert.equal(FakeXhr.made.length, 1, "an already cancelled send creates no request");
});

test("a refused upload names the code the module's proxy gave it, as any other request does", async () => {
  const browserXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  FakeXhr.made = [];
  try {
    const sending = uploadStepRuntimeFile("flow-1", "step-audio", new Blob(["audio"]), "inspelning.webm");
    await until(() => FakeXhr.made.length === 1);
    FakeXhr.made[0].answer(502, { error: "upstream_unreachable", detail: "Eneo could not be reached." });
    await assert.rejects(sending, { status: 502, code: "upstream_unreachable" });
  } finally {
    globalThis.XMLHttpRequest = browserXhr;
  }
});

test("an upload the server never answers times out, and the timeout is retried", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const browserXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  FakeXhr.made = [];
  try {
    const policy = { min_timeout_seconds: 5, seconds_per_mebibyte: 1, max_timeout_seconds: 60, idle_timeout_seconds: 5 };
    const run = submitRun(
      params({
        contract: { ...contract, runtime_upload_policy: policy },
        files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }],
      }),
      { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
    );
    await until(() => FakeXhr.made.length === 1);
    t.mock.timers.tick(5_000); // "not_started": the server never took the upload
    await settle();
    t.mock.timers.tick(1_000);
    await until(() => FakeXhr.made.length === 2);
    FakeXhr.made[1].answer(201, { id: "file-1" });
    assert.equal((await run).id, "run-1");
  } finally {
    globalThis.XMLHttpRequest = browserXhr;
  }
});

test("once every byte is sent, the upload waits Eneo's published response time, past the idle wait", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const browserXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  FakeXhr.made = [];
  try {
    const policy = {
      min_timeout_seconds: 5,
      seconds_per_mebibyte: 1,
      max_timeout_seconds: 60,
      idle_timeout_seconds: 5,
      response_timeout_seconds: 600,
    };
    const run = submitRun(
      params({
        contract: { ...contract, runtime_upload_policy: policy },
        files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }],
      }),
      { upload: uploadStepRuntimeFile, startRun: async () => queuedRun },
    );
    await until(() => FakeXhr.made.length === 1);
    // The module's proxy waits for Eneo's answer as long as the page does.
    assert.equal(FakeXhr.made[0].headers["X-Upload-Timeout-Seconds"], "600");
    // Every byte sent: Eneo measures the audio before it answers.
    FakeXhr.made[0].upload.onprogress?.({ loaded: 5, total: 5, lengthComputable: true } as ProgressEvent);
    t.mock.timers.tick(300_000);
    await settle();
    FakeXhr.made[0].answer(201, { id: "file-1" });
    assert.equal((await run).id, "run-1");
    assert.equal(FakeXhr.made.length, 1, "no timeout, so no second upload");
  } finally {
    globalThis.XMLHttpRequest = browserXhr;
  }
});

test("a send cancelled as its upload finishes starts no run, and cancelling stops a run request in flight", async () => {
  const cancel = new AbortController();
  let runs = 0;
  await assert.rejects(
    submitRun(params({ files: [{ blob: new Blob(["audio"]), filename: "inspelning.webm" }], signal: cancel.signal }), {
      upload: async () => {
        cancel.abort(); // "Avbryt" as the last byte goes up
        return { id: "file-1" };
      },
      startRun: async () => {
        runs += 1;
        return queuedRun;
      },
    }),
  );
  assert.equal(runs, 0);

  const later = new AbortController();
  let asked: AbortSignal | undefined;
  const sending = submitRun(params({ signal: later.signal }), {
    upload: async () => ({ id: "file-1" }),
    startRun: (_flowId, _body, _key, signal) =>
      new Promise((_resolve, reject) => {
        asked = signal;
        signal?.addEventListener("abort", () => reject(new DOMException("The request was aborted.", "AbortError")));
      }),
  });
  await until(() => asked !== undefined);
  later.abort();
  await assert.rejects(sending, { name: "AbortError" });

  // The real request ends when the page's signal does: fetch is given a signal that follows it.
  const browserFetch = globalThis.fetch;
  let fetched: AbortSignal | null | undefined;
  globalThis.fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      fetched = init?.signal;
      init?.signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")));
    });
  try {
    const own = new AbortController();
    const sent = startRun("flow-1", { expected_flow_version: 3 }, "flow-run:recording:r1", own.signal);
    await until(() => fetched !== undefined);
    assert.equal(fetched?.aborted, false);
    own.abort();
    await assert.rejects(sent, { name: "AbortError" });
    assert.equal(fetched?.aborted, true, "the request in flight is stopped");
  } finally {
    globalThis.fetch = browserFetch;
  }
});

test("files are uploaded one at a time as the ordered files of one run, skipping those already uploaded", async () => {
  const events: string[] = [];
  const reported: Array<[number, string]> = [];
  let body: Json | null = null;
  const deps: SubmitDeps = {
    upload: async (_flowId, stepId, _blob, filename) => {
      assert.equal(stepId, "step-audio");
      events.push(`start ${filename}`);
      await settle();
      events.push(`end ${filename}`);
      return { id: `id-${filename}` };
    },
    startRun: async (_flowId, runBody) => {
      body = runBody;
      return queuedRun;
    },
  };
  await submitRun(
    params({
      files: [
        { blob: new Blob(["1"]), filename: "del-1.webm", fileId: "file-a" },
        { blob: new Blob(["2"]), filename: "del-2.webm" },
        { blob: new Blob(["3"]), filename: "del-3.webm" },
      ],
      onUploaded: (index, fileId) => void reported.push([index, fileId]),
    }),
    deps,
  );
  assert.deepEqual(events, ["start del-2.webm", "end del-2.webm", "start del-3.webm", "end del-3.webm"]);
  assert.deepEqual(reported, [
    [1, "id-del-2.webm"],
    [2, "id-del-3.webm"],
  ]);
  assert.deepEqual(body, {
    expected_flow_version: 3,
    step_inputs: { "step-audio": { file_ids: ["file-a", "id-del-2.webm", "id-del-3.webm"] } },
  });
});

test("the progress shown never goes past the file: the request's own bytes (the form around it) are not the file's", async () => {
  const shown: Array<[number | null, number | null, number | null]> = [];
  const deps: SubmitDeps = {
    upload: async (_flowId, _stepId, _blob, _filename, options) => {
      // The browser counts the form's boundary and headers with the file: 100 bytes of file, 160 sent.
      options?.onProgress?.({ loaded: 80, total: 160, percent: 50 });
      options?.onProgress?.({ loaded: 160, total: 160, percent: 100 });
      return { id: "file" };
    },
    startRun: async () => queuedRun,
  };
  await submitRun(
    params({
      files: [{ blob: new Blob(["x".repeat(100)]), filename: "mote.webm" }],
      onProgress: ({ loaded, total, percent }) => void shown.push([loaded, total, percent]),
    }),
    deps,
  );
  assert.deepEqual(shown, [
    [0, 100, 0],
    [80, 100, 80],
    [100, 100, 100],
  ]);
});

/** A flow with a document step before its audio step: the recording is the audio step's, the documents an upload field's. */
const withAttachments: RunContract = {
  ...contract,
  aggregate_max_files: 15,
  steps_requiring_input: [
    { step_id: "step-bilagor", step_order: 1, input_format: "document", label: "Bilagor", max_files: 5, max_file_size_bytes: 1_024 },
    { step_id: "step-audio", step_order: 2, input_format: "audio", max_files: 10, max_file_size_bytes: 1_024 },
  ],
  transcription: {
    live: { available: true, reason: null },
    speaker_labels: { selectable: true, required: false, default: true },
    single_recording: true,
  },
};

/** The reported flow: two steps that each take documents, and no audio. */
const twoDocumentSteps: RunContract = {
  ...contract,
  aggregate_max_files: 2000,
  steps_requiring_input: [
    { step_id: "step-underlag", step_order: 1, input_format: "document", label: "Underlag", required: false, max_files: 1000 },
    { step_id: "step-asi", step_order: 2, input_format: "document", label: "ASI", required: false, max_files: 1000 },
  ],
};

const document = (filename: string, fileId?: string) => ({ blob: new Blob([filename]), filename, fileId });

test("each upload field's files go to its own step, after the audio, and the run names every step's files; what a recording says stays on the audio step", async () => {
  const uploads: Array<[string, string]> = [];
  const reported: Array<[string, number, string]> = [];
  let body: Json | null = null;
  const deps: SubmitDeps = {
    upload: async (_flowId, stepId, _blob, filename) => {
      uploads.push([stepId, filename]);
      return { id: `id-${filename}` };
    },
    startRun: async (_flowId, runBody) => {
      body = runBody;
      return queuedRun;
    },
  };
  await submitRun(
    params({
      contract: withAttachments,
      files: [document("del-1.webm"), document("del-2.webm")],
      streamed: true,
      liveTranscriptId: "transcript-1",
      singleRecording: true,
      stepFiles: [
        { stepId: "step-bilagor", files: [document("kallelse.pdf", "file-kept"), document("budget.pdf")] },
        { stepId: "step-tomt", files: [] },
      ],
      onStepFileUploaded: (stepId, index, fileId) => void reported.push([stepId, index, fileId]),
    }),
    deps,
  );
  assert.deepEqual(uploads, [
    ["step-audio", "del-1.webm"],
    ["step-audio", "del-2.webm"],
    ["step-bilagor", "budget.pdf"],
  ]);
  assert.deepEqual(reported, [["step-bilagor", 1, "id-budget.pdf"]], "a file an earlier send uploaded is not uploaded or reported again");
  assert.deepEqual(body, {
    expected_flow_version: 3,
    step_inputs: {
      "step-audio": { file_ids: ["id-del-1.webm", "id-del-2.webm"], streamed: true, live_transcript_id: "transcript-1", single_recording: true },
      "step-bilagor": { file_ids: ["file-kept", "id-budget.pdf"] },
    },
  });
});

test("a flow without audio sends each field's files as that step's, and its key is every step's files", async () => {
  const sent: Array<{ body: Json; key: string | undefined }> = [];
  const deps: SubmitDeps = {
    upload: async (_flowId, stepId, _blob, filename) => ({ id: `${stepId}:${filename}` }),
    startRun: async (_flowId, body, key) => {
      sent.push({ body, key });
      return queuedRun;
    },
  };
  const send = (asi: string) =>
    submitRun(
      params({
        contract: twoDocumentSteps,
        stepId: "step-underlag",
        stepFiles: [
          { stepId: "step-underlag", files: [document("utredning.pdf"), document("samtal.pdf")] },
          { stepId: "step-asi", files: [document(asi)] },
        ],
      }),
      deps,
    );
  await send("asi.pdf");
  assert.deepEqual(sent[0].body, {
    expected_flow_version: 3,
    step_inputs: {
      "step-underlag": { file_ids: ["step-underlag:utredning.pdf", "step-underlag:samtal.pdf"] },
      "step-asi": { file_ids: ["step-asi:asi.pdf"] },
    },
  });
  await send("asi.pdf");
  await send("asi-ny.pdf");
  assert.equal(sent[1].key, sent[0].key, "the same send of the same files is the same run");
  assert.notEqual(sent[2].key, sent[0].key, "another file in the second field is another request");

  // Only the form: a flow whose fields are all optional and empty names no step.
  await submitRun(params({ contract: twoDocumentSteps, stepId: "step-underlag", stepFiles: [], inputPayload: { arende: "A-1" } }), deps);
  assert.deepEqual(sent[3].body, { expected_flow_version: 3, input_payload_json: { arende: "A-1" } });
});

test("the progress counts every step's files as one send", async () => {
  const shown: Array<[string, number | null, number | null, number | null]> = [];
  const deps: SubmitDeps = {
    upload: async (_flowId, _stepId, blob, _filename, options) => {
      options?.onProgress?.({ loaded: blob.size, total: blob.size, percent: 100 });
      return { id: "file" };
    },
    startRun: async () => queuedRun,
  };
  const sized = (filename: string, bytes: number, fileId?: string) => ({ blob: new Blob(["x".repeat(bytes)]), filename, fileId });
  await submitRun(
    params({
      contract: withAttachments,
      files: [sized("mote.webm", 100)],
      stepFiles: [{ stepId: "step-bilagor", files: [sized("kallelse.pdf", 60), sized("redan.pdf", 500, "file-kept"), sized("budget.pdf", 40)] }],
      onProgress: ({ filename, loaded, total, percent }) => void shown.push([filename, loaded, total, percent]),
    }),
    deps,
  );
  assert.deepEqual(shown, [
    ["mote.webm", 0, 200, 0],
    ["mote.webm", 100, 200, 50],
    ["kallelse.pdf", 100, 200, 50],
    ["kallelse.pdf", 160, 200, 80],
    ["budget.pdf", 160, 200, 80],
    ["budget.pdf", 200, 200, 100],
  ]);
});

test("an upload field's file that is refused says which step it was for, and starts no run; the audio step's says none", async () => {
  let runs = 0;
  const refusing = (refused: string): SubmitDeps => ({
    upload: async (_flowId, stepId) => {
      if (stepId === refused) throw apiError(413, "file_too_large");
      return { id: "file" };
    },
    startRun: async () => {
      runs += 1;
      return queuedRun;
    },
  });
  const sending = () =>
    params({
      contract: withAttachments,
      files: [document("mote.webm")],
      stepFiles: [{ stepId: "step-bilagor", files: [document("kallelse.pdf")] }],
    });
  const fields = await submitRun(sending(), refusing("step-bilagor")).catch((error: unknown) => error);
  assert.ok(fields instanceof ApiError && fields.code === "file_too_large");
  assert.equal(uploadStepOf(fields), "step-bilagor", "its limits are that step's, not the audio step's");
  const audio = await submitRun(sending(), refusing("step-audio")).catch((error: unknown) => error);
  assert.ok(audio instanceof ApiError);
  assert.equal(uploadStepOf(audio), null);
  assert.equal(runs, 0);
});

test("a recording is sent with the upload fields' files, each to its own step, and leaves the device once Eneo has the run", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a1"], ["b1"]]);
  const uploads: string[] = [];
  const bodies: Json[] = [];
  const deps: SubmitDeps = {
    upload: async (_flowId, stepId) => {
      uploads.push(stepId);
      return { id: `file-${uploads.length}` };
    },
    startRun: async (_flowId, body) => {
      bodies.push(body);
      return queuedRun;
    },
  };
  const sending = params({ contract: withAttachments, stepFiles: [{ stepId: "step-bilagor", files: [document("kallelse.pdf")] }] });
  assert.equal((await submitRecording(store, recording.id, sending, deps)).id, "run-1");
  assert.deepEqual(uploads, ["step-audio", "step-audio", "step-bilagor"]);
  assert.deepEqual(bodies[0].step_inputs, {
    // The flow keeps a recording's parts together; the field's files are files and nothing more.
    "step-audio": { file_ids: ["file-1", "file-2"], single_recording: true },
    "step-bilagor": { file_ids: ["file-3"] },
  });
  assert.equal(await store.get(recording.id), null);
});

test("files the step cannot take stop the send before anything is uploaded", async () => {
  let uploads = 0;
  const deps: SubmitDeps = {
    upload: async () => {
      uploads += 1;
      return { id: "file" };
    },
    startRun: async () => queuedRun,
  };
  await assert.rejects(
    submitRun(params({ files: [{ blob: new Blob(["x".repeat(2_048)]), filename: "stor.webm" }] }), deps),
    { message: "Filen är för stor (2\u00a0kB). Max: 1\u00a0kB." },
  );
  const twoFiles: RunContract = {
    ...contract,
    steps_requiring_input: [{ step_id: "step-audio", input_format: "audio", max_files: 2 }],
  };
  const threeParts = ["1", "2", "3"].map((n) => ({ blob: new Blob([n]), filename: `del-${n}.webm` }));
  await assert.rejects(submitRun(params({ contract: twoFiles, files: threeParts }), deps), /3 delar.*2 filer/);
  assert.equal(uploads, 0);
});

const meeting: NewRecording = {
  ownerId: "user-1",
  flowId: "flow-1",
  flowName: "Nämndmöte till rapport",
  stepId: "step-audio",
  inputMode: "record",
  mimeType: "audio/webm;codecs=opus",
};

/** The same meeting, streamed with Strömma as it was recorded. */
const streamedMeeting: NewRecording = { ...meeting, inputMode: "stream" };

/** A recording made and stopped in a tab, whose lease has ended. */
async function stoppedRecording(store: RecordingStore, parts: string[][], made: NewRecording = meeting) {
  const recording = await store.create(made);
  for (const chunks of parts) {
    const index = await store.startPart(recording.id);
    for (const chunk of chunks) await store.append(recording.id, index, new Blob([chunk]), 1_000);
  }
  await store.setState(recording.id, "stopped");
  store.release(recording.id);
  await settle();
  return recording;
}

test("a recording whose stored chunks are gone is not sent and not deleted, and what survived stays for Spara ljudfil", async () => {
  let underneath = new IDBFactory();
  const connections: IDBDatabase[] = [];
  const factory = {
    open(name: string, version?: number) {
      const request = underneath.open(name, version);
      request.addEventListener("success", () => connections.push(request.result));
      return request;
    },
  } as unknown as IDBFactory;
  const store = await openRecordingStore({ indexedDB: factory, keyRange: IDBKeyRange });
  const recording = await store.create(meeting);
  const index = await store.startPart(recording.id);
  await store.append(recording.id, index, new Blob(["a"]), 1_000);
  await store.append(recording.id, index, new Blob(["b"]), 2_000);
  const put = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore["put"]>) {
    if (this.name === "chunks") throw new DOMException("Disk full", "QuotaExceededError");
    return put.apply(this, args);
  };
  try {
    await store.append(recording.id, index, new Blob(["c"]), 3_000);
    await store.append(recording.id, index, new Blob(["d"]), 4_000);
  } finally {
    IDBObjectStore.prototype.put = put;
  }
  await store.setState(recording.id, "stopped");
  store.release(recording.id);
  await settle();
  // The browser closes the connection and gives back an empty database: "ab" is gone, "cd" is all this tab has.
  connections.splice(0).forEach((connection) => connection.close());
  underneath = new IDBFactory();

  let uploads = 0;
  const deps: SubmitDeps = {
    upload: async () => {
      uploads += 1;
      return { id: "file-1" };
    },
    startRun: async () => queuedRun,
  };
  await assert.rejects(submitRecording(store, recording.id, params(), deps), { message: INCOMPLETE_ON_DEVICE });
  assert.equal(uploads, 0, "nothing goes to Eneo");
  const kept = await store.get(recording.id);
  assert.equal(kept?.state, "stopped", "the recording is not sealed, and not deleted");
  const files = await store.readParts(recording.id);
  assert.deepEqual(await Promise.all(files.map((file) => file.blob.text())), ["cd"], "what survived is there to save");
});

test("sending a recording uploads its parts and deletes the local copy only once Eneo accepted the run", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a1", "a2"], ["b1"]]);
  const contents: string[] = [];
  const statesSeen: string[] = [];
  const deps: SubmitDeps = {
    upload: async (_flowId, _stepId, blob) => {
      contents.push(await blob.text());
      statesSeen.push((await store.get(recording.id))?.state ?? "gone");
      return { id: `file-${contents.length}` };
    },
    startRun: async (_flowId, body) => {
      statesSeen.push((await store.get(recording.id))?.state ?? "gone");
      assert.deepEqual(body.step_inputs, { "step-audio": { file_ids: ["file-1", "file-2"] } });
      return queuedRun;
    },
  };

  const run = await submitRecording(store, recording.id, params(), deps);
  assert.equal(run.id, "run-1");
  assert.deepEqual(contents, ["a1a2", "b1"]);
  assert.deepEqual(statesSeen, ["uploading", "uploading", "uploaded"]);
  assert.equal(await store.get(recording.id), null);
  assert.deepEqual(await store.listUnsent("user-1"), []);

  // Eneo has the run even if the device cannot tidy up afterwards.
  const another = await stoppedRecording(store, [["c"]]);
  store.accept = async () => {
    throw new DOMException("Connection to Indexed Database server lost", "UnknownError");
  };
  assert.equal((await submitRecording(store, another.id, params(), { ...deps, startRun: async () => queuedRun })).id, "run-1");
});

test("a run request Eneo may already have answered goes again as it was, even with a part past the time limit", async () => {
  const store = await openRecordingStore({});
  const recording = await store.create(meeting);
  await store.startPart(recording.id);
  await store.append(recording.id, 0, new Blob(["a"]), 91 * 60_000);
  const request = { body: { expected_flow_version: 3 }, idempotencyKey: `flow-run:recording:${recording.id}` };
  await store.startSubmission(recording.id, request);
  store.release(recording.id);
  await settle();
  const timed: RunContract = { ...contract, steps_requiring_input: [{ ...contract.steps_requiring_input![0], max_duration_seconds: 90 * 60 }] };
  const asked: string[] = [];
  const run = await submitRecording(store, recording.id, params({ contract: timed }), {
    upload: async () => assert.fail("nothing is uploaded again"),
    startRun: async (_flowId, _body, key) => {
      asked.push(key!);
      return queuedRun;
    },
  });
  assert.equal(run.id, "run-1", "the run its first send may have made");
  assert.deepEqual(asked, [request.idempotencyKey]);
});

test("a send that stops keeps the recording and its uploaded parts; the next send uploads only the rest", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"], ["b"]]);
  const stops: SubmitDeps = {
    upload: async (_flowId, _stepId, blob) => {
      if ((await blob.text()) === "b") throw apiError(413);
      return { id: "file-a" };
    },
    startRun: async () => queuedRun,
  };
  await assert.rejects(submitRecording(store, recording.id, params(), stops), (error: ApiError) => error.status === 413);
  const kept = await store.get(recording.id);
  // Sealed from its first send: never "stopped", so never continued, whatever the send's end.
  assert.deepEqual([kept?.state, kept?.parts.map((p) => p.fileId)], ["uploading", ["file-a", null]]);
  assert.equal((await store.listUnsent("user-1")).length, 1);

  const uploaded: string[] = [];
  let stepInputs: unknown = null;
  await submitRecording(store, recording.id, params(), {
    upload: async (_flowId, _stepId, blob) => {
      uploaded.push(await blob.text());
      return { id: "file-b" };
    },
    startRun: async (_flowId, body) => {
      stepInputs = body.step_inputs;
      return queuedRun;
    },
  });
  assert.deepEqual(uploaded, ["b"]);
  assert.deepEqual(stepInputs, { "step-audio": { file_ids: ["file-a", "file-b"] } });
  assert.equal(await store.get(recording.id), null);
});

test("a run Eneo refuses forgets the uploaded parts, so the next send uploads them again", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  await assert.rejects(
    submitRecording(store, recording.id, params(), {
      upload: async () => ({ id: "file-a" }),
      startRun: async () => {
        throw apiError(400, "flow_run_file_not_accessible");
      },
    }),
  );
  const kept = await store.get(recording.id);
  assert.deepEqual([kept?.state, kept?.parts[0].fileId], ["uploading", null]);
  assert.equal((await store.listUnsent("user-1")).length, 1);

  // Refused means no run: the next send asks anew, with the details as they are then.
  let asked: Json | null = null;
  await submitRecording(store, recording.id, params({ inputPayload: { motesnamn: "KS" } }), {
    upload: async () => ({ id: "file-b" }),
    startRun: async (_flowId, body) => {
      asked = body;
      return queuedRun;
    },
  });
  assert.deepEqual(asked, {
    expected_flow_version: 3,
    step_inputs: { "step-audio": { file_ids: ["file-b"] } },
    input_payload_json: { motesnamn: "KS" },
  });
});

test("parts Eneo uploaded before it measured audio go up once more by themselves, and the run is asked again", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  const uploads: string[] = [];
  const asked: Json[] = [];
  const run = await submitRecording(store, recording.id, params(), {
    upload: async () => {
      const id = `file-${uploads.length + 1}`;
      uploads.push(id);
      return { id };
    },
    startRun: async (_flowId, body) => {
      asked.push(body);
      if (asked.length === 1) throw apiError(400, "flow_run_audio_length_unknown");
      return queuedRun;
    },
  });
  assert.equal(run.id, "run-1");
  assert.deepEqual(uploads, ["file-1", "file-2"]);
  assert.deepEqual(
    asked.map((body) => (body.step_inputs as Record<string, { file_ids: string[] }>)["step-audio"].file_ids),
    [["file-1"], ["file-2"]],
  );
});

test("the parts go up once more even when an earlier answer to the run request was lost", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  const uploads: string[] = [];
  const asked: Json[] = [];
  const answers = [fetchFailed(), apiError(400, "flow_run_audio_length_unknown")];
  const run = await submitRecording(store, recording.id, params(), {
    upload: async () => {
      const id = `file-${uploads.length + 1}`;
      uploads.push(id);
      return { id };
    },
    startRun: async (_flowId, body) => {
      asked.push(body);
      const answer = answers.shift();
      if (answer) throw answer;
      return queuedRun;
    },
  });
  assert.equal(run.id, "run-1");
  // Eneo checks the key before the audio: this refusal says it made no run, so the uploads go again.
  assert.deepEqual(uploads, ["file-1", "file-2"]);
  assert.deepEqual(
    (asked.at(-1)?.step_inputs as Record<string, { file_ids: string[] }>)["step-audio"].file_ids,
    ["file-2"],
  );
});

test("a second refusal of the parts' length is the user's to see, not another upload", async () => {
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  let uploads = 0;
  await assert.rejects(
    submitRecording(store, recording.id, params(), {
      upload: async () => ({ id: `file-${++uploads}` }),
      startRun: async () => {
        throw apiError(400, "flow_run_audio_length_unknown");
      },
    }),
  );
  assert.equal(uploads, 2);
});

test("a run request whose answer never came is kept through a cancel and repeated exactly on the next send", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  const eneo = fakeEneo();
  let uploads = 0;
  const upload: SubmitDeps["upload"] = async () => ({ id: `file-${++uploads}` });
  const cancel = new AbortController();
  let waiting = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ inputPayload: { motesnamn: "KS" }, signal: cancel.signal, onWait: (wait) => (waiting = wait !== null) }),
    {
      upload,
      startRun: async (flowId, body, key) => {
        await eneo.startRun(flowId, body, key); // Eneo makes the run,
        throw fetchFailed(); // and its answer is lost
      },
    },
  );
  await until(() => waiting);
  cancel.abort(); // "Avbryt" while the send waits to ask again
  await assert.rejects(sending);
  const kept = await store.get(recording.id);
  assert.deepEqual([kept?.state, kept?.parts[0].fileId], ["uploaded", "file-1"], "the run may exist: not back to stopped");

  // After a reload the details start over; the send repeats the stored request and gets that run.
  const run = await submitRecording(store, recording.id, params({ inputPayload: {} }), { upload, startRun: eneo.startRun });
  assert.equal(run.id, "run-1");
  assert.equal(uploads, 1, "nothing uploaded again");
  assert.equal(eneo.runs.size, 1);
  assert.equal(await store.get(recording.id), null);
});

/** A send whose run Eneo made, but whose answer was lost and which was then cancelled: the request stays unresolved. */
async function unresolvedSend(t: TestContext, store: RecordingStore, eneo: ReturnType<typeof fakeEneo>, upload: SubmitDeps["upload"]) {
  const recording = await stoppedRecording(store, [["a"]]);
  const cancel = new AbortController();
  let waiting = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ signal: cancel.signal, onWait: (wait) => (waiting = wait !== null) }),
    {
      upload,
      startRun: async (flowId, body, key) => {
        await eneo.startRun(flowId, body, key);
        throw fetchFailed();
      },
    },
  );
  await until(() => waiting);
  cancel.abort();
  await assert.rejects(sending);
  t.mock.timers.reset();
  return recording;
}

test("an unresolved request stays through a 401 or 403 on its repeat, and after logging in the repeat gets the run", async (t) => {
  for (const refusal of [apiError(401), apiError(403, "insufficient_scope")]) {
    t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const store = await openRecordingStore({});
    const eneo = fakeEneo();
    let uploads = 0;
    const upload: SubmitDeps["upload"] = async () => ({ id: `file-${++uploads}` });
    const recording = await unresolvedSend(t, store, eneo, upload);

    await assert.rejects(
      submitRecording(store, recording.id, params(), {
        upload,
        startRun: async () => {
          throw refusal; // the session ran out, or the key lacks the scope
        },
      }),
    );
    const kept = await store.get(recording.id);
    assert.deepEqual([kept?.state, kept?.parts[0].fileId, !!kept?.submission], ["uploaded", "file-1", true], String(refusal));

    const run = await submitRecording(store, recording.id, params(), { upload, startRun: eneo.startRun });
    assert.equal(run.id, "run-1", String(refusal));
    assert.equal(uploads, 1, "nothing uploaded again");
  }

  // The same within one send: the first attempt made the run unanswered, the next was refused.
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const eneo = fakeEneo();
  const recording = await stoppedRecording(store, [["a"]]);
  let attempts = 0;
  const sending = submitRecording(store, recording.id, params(), {
    upload: async () => ({ id: "file-1" }),
    startRun: async (flowId, body, key) => {
      attempts += 1;
      if (attempts > 1) throw apiError(401);
      await eneo.startRun(flowId, body, key);
      throw fetchFailed();
    },
  });
  await until(() => attempts === 1);
  await settle();
  t.mock.timers.tick(1_000);
  await assert.rejects(sending);
  assert.equal((await store.get(recording.id))?.state, "uploaded", "the run may exist");
  t.mock.timers.reset();
});

test("a request refused as stale is dropped for one from the refreshed form, under the same key and with the same uploads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const eneo = fakeEneo();
  let uploads = 0;
  const upload: SubmitDeps["upload"] = async () => ({ id: `file-${++uploads}` });
  const published = { version: 3 };
  const startRun: SubmitDeps["startRun"] = async (flowId, body, key) => {
    // Eneo refuses an old version before it looks at the key.
    if (body.expected_flow_version !== published.version) throw apiError(409, "flow_run_stale_version");
    return eneo.startRun(flowId, body, key);
  };
  const recording = await unresolvedSend(t, store, eneo, upload); // Eneo made the run; its answer was lost

  published.version = 4; // the flow is published again
  await assert.rejects(submitRecording(store, recording.id, params(), { upload, startRun }), {
    code: "flow_run_stale_version",
  });
  const kept = await store.get(recording.id);
  assert.deepEqual([kept?.state, kept?.submission ?? null, kept?.parts[0].fileId], ["uploading", null, "file-1"], "sealed, with its uploads");

  // Sent again from the refreshed form: the run Eneo made answers as a conflict.
  const current = { ...contract, published_flow_version: 4 };
  await assert.rejects(submitRecording(store, recording.id, params({ contract: current }), { upload, startRun }), {
    message: "Inspelningen har redan skickats. Körningen finns under Tidigare körningar.",
  });
  assert.equal(uploads, 1);
  assert.equal(eneo.runs.size, 1, "no second run");
  assert.equal((await store.get(recording.id))?.state, "uploaded", "still sealed");

  // Without a run behind it, the same key at the current version makes one.
  const other = await stoppedRecording(store, [["b"]]);
  published.version = 5;
  await assert.rejects(submitRecording(store, other.id, params({ contract: current }), { upload, startRun }), {
    code: "flow_run_stale_version",
  });
  const run = await submitRecording(store, other.id, params({ contract: { ...contract, published_flow_version: 5 } }), { upload, startRun });
  assert.equal(run.id, "run-2");
  assert.equal(uploads, 2, "one upload for each recording");
});

test("a recording being sent from one tab cannot be sent or deleted from another", async () => {
  const env = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange, locks: fakeWebLocks() };
  const sendingTab = await openRecordingStore(env);
  const otherTab = await openRecordingStore(env);
  const recording = await stoppedRecording(sendingTab, [["a"]]);
  const upload: { finish?: () => void } = {};
  const sending = submitRecording(sendingTab, recording.id, params(), {
    upload: () =>
      new Promise((resolve) => {
        upload.finish = () => resolve({ id: "file-a" });
      }),
    startRun: async () => queuedRun,
  });
  await until(() => upload.finish !== undefined);

  const inUse = { message: "Inspelningen används i en annan flik." };
  await assert.rejects(
    submitRecording(otherTab, recording.id, params(), {
      upload: async () => ({ id: "file-b" }),
      startRun: async () => queuedRun,
    }),
    inUse,
  );
  await assert.rejects(otherTab.remove(recording.id), inUse);
  assert.deepEqual(await otherTab.listUnsent("user-1"), []);

  upload.finish?.();
  assert.equal((await sending).id, "run-1");
  assert.equal(await otherTab.get(recording.id), null);
});

/** Eneo's run creation as it treats idempotency keys: a replay returns the run, another request is refused. */
function fakeEneo() {
  const runs = new Map<string, { request: string; run: FlowRunPublic }>();
  const startRun: SubmitDeps["startRun"] = async (_flowId, body, key) => {
    const request = JSON.stringify(body);
    const existing = runs.get(key);
    if (existing) {
      if (existing.request !== request) {
        throw new ApiError(400, "Idempotency key was already used with a different run request payload.", null, "flow_run_idempotency_conflict");
      }
      return existing.run;
    }
    const run = { id: `run-${runs.size + 1}`, flow_id: "flow-1", status: "queued" };
    runs.set(key, { request, run });
    return run;
  };
  return { runs, startRun };
}

test("the same form sent twice is two runs, and a press again after a lost answer is the same run", async () => {
  const eneo = fakeEneo();
  const deps: SubmitDeps = { upload: async () => ({ id: "file-a" }), startRun: eneo.startRun };
  const form = { stepId: null, inputPayload: { motesnamn: "KS" } };
  await submitRun(params({ ...form, submissionId: "send-1" }), deps);
  await submitRun(params({ ...form, submissionId: "send-2" }), deps);
  assert.equal(eneo.runs.size, 2, "a second send of the same form is a run of its own");

  let lose = true;
  const leave = new AbortController();
  const lostAnswer: SubmitDeps = {
    ...deps,
    startRun: async (...args) => {
      const run = await eneo.startRun(...args);
      if (!lose) return run;
      leave.abort(); // Eneo made the run; its answer never came, and the person left the wait
      throw fetchFailed();
    },
  };
  await assert.rejects(submitRun(params({ ...form, submissionId: "send-3", signal: leave.signal }), lostAnswer));
  lose = false;
  const again = await submitRun(params({ ...form, submissionId: "send-3" }), lostAnswer);
  assert.equal(eneo.runs.size, 3, "the press again gets the run Eneo made");
  assert.equal(again.id, "run-3");

  // Changed details after a failed send are a new request, not a conflict at Eneo.
  await submitRun(params({ ...form, inputPayload: { motesnamn: "Nämnden" }, submissionId: "send-3" }), deps);
  assert.equal(eneo.runs.size, 4);
});

test("a recording's own key is the run's key, with no send of its own", async () => {
  const keys: string[] = [];
  const deps: SubmitDeps = { upload: async () => ({ id: "file-a" }), startRun: async (_f, _b, key) => (keys.push(key), queuedRun) };
  const file = { blob: new Blob(["a"]), filename: "a.webm" };
  await submitRun(params({ files: [file], idempotencyKey: "flow-run:recording:r1", submissionId: undefined }), deps);
  assert.deepEqual(keys, ["flow-run:recording:r1"]);
});

test("a send that died after Eneo made the run gets that run back, not a second one", async () => {
  const device = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange, locks: fakeWebLocks() };
  const tabThatDies = await openRecordingStore(device);
  const recording = await stoppedRecording(tabThatDies, [["a"]]);
  const eneo = fakeEneo();
  const lostResponse: SubmitDeps = {
    upload: async () => ({ id: "file-a" }),
    startRun: async (flowId, body, key) => {
      await eneo.startRun(flowId, body, key);
      return new Promise<FlowRunPublic>(() => {}); // the tab dies before the answer arrives
    },
  };
  void submitRecording(tabThatDies, recording.id, params(), lostResponse);
  await until(() => eneo.runs.size === 1);
  tabThatDies.release(recording.id); // the browser ends a dead tab's lock

  const afterReload = await openRecordingStore(device);
  const run = await submitRecording(afterReload, recording.id, params(), {
    upload: async () => ({ id: "file-b" }),
    startRun: eneo.startRun,
  });
  assert.equal(run.id, "run-1");
  assert.equal(eneo.runs.size, 1);
  assert.equal(await afterReload.get(recording.id), null);
});

const PART = 4 * 1024 * 1024;

/** The flow takes files as large as a long recording's part. */
const roomy: RunContract = {
  ...contract,
  steps_requiring_input: [{ ...contract.steps_requiring_input![0], max_file_size_bytes: 100 * PART }],
};

/**
 * The module's upload resources (backend/app/resumable.py) behind fetch (PUT, GET, POST …/complete) and the fake
 * XMLHttpRequest (PATCH), for the pages of a signed-in user whose timers run only when a test moves them. The resources
 * outlive a page, as the module's do: a part is committed when the test answers it (`commit`); with `diesOnComplete`
 * Eneo stores the file, but the page is gone before the answer reaches it; with `refuses` Eneo does not take the file,
 * and answers that status; `notMade` holds what the next PUTs are answered instead of a resource, in turn (503: the
 * module is full; 404: an id the module keeps for someone else).
 */
function moduleUploads(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(loginState.begin({ id: "user-1", email: "erik.lund@sundsvall.se" }));
  const browserXhr = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = FakeXhr as unknown as typeof XMLHttpRequest;
  t.after(() => {
    globalThis.XMLHttpRequest = browserXhr;
  });
  FakeXhr.made = [];
  type Resource = { offset: number; state: string; file_id: string | null; failure: unknown };
  const resources = new Map<string, Resource>();
  const status = (r: Resource) => ({ offset: r.offset, chunk_size: PART, state: r.state, file_id: r.file_id, failure: r.failure });
  const idOf = (path: string) => path.split("/")[5];
  const module = {
    resources,
    /** The page's requests other than parts, as "METHOD id". */
    asked: [] as string[],
    /** The resources whose file Eneo stored. */
    stored: [] as string[],
    diesOnComplete: false,
    refuses: null as number | null,
    notMade: [] as (503 | 404)[],
    commit(xhr: FakeXhr) {
      const resource = resources.get(idOf(xhr.path))!;
      assert.equal(xhr.headers["Upload-Offset"], String(resource.offset));
      resource.offset += (xhr.body as Blob).size;
      xhr.answer(200, status(resource));
    },
  };
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? "GET";
    const id = idOf(url);
    module.asked.push(`${method} ${id}`);
    const refusal = method === "PUT" ? module.notMade.shift() : undefined;
    if (refusal === 503) return busyAnswer();
    if (refusal === 404) return Response.json({ detail: "Upload not found or expired" }, { status: 404 });
    let resource = resources.get(id);
    if (method === "PUT" && !resource) resources.set(id, (resource = { offset: 0, state: "receiving", file_id: null, failure: null }));
    if (!resource) return Response.json({ detail: "Upload not found or expired" }, { status: 404 });
    if (method === "POST" && resource.state === "receiving") {
      if (module.refuses) {
        Object.assign(resource, { state: "failed", failure: { status: module.refuses, detail: "Eneo did not take the file.", code: null } });
      } else {
        module.stored.push(id);
        Object.assign(resource, { state: "complete", file_id: `file-${module.stored.length}` });
        if (module.diesOnComplete) return new Promise<Response>(() => {});
      }
    }
    return Response.json(status(resource));
  });
  return module;
}

/** A device whose tabs share its database and locks, with a stopped recording whose one part goes up in two pieces… */
async function largeRecordingOnDevice() {
  const device = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange, locks: fakeWebLocks() };
  const tab = await openRecordingStore(device);
  const recording = await stoppedRecording(tab, [["x".repeat(PART + 16)]]);
  return { device, tab, recording };
}

/** …sent from `tab` until its first piece is committed and the second is on its way. */
async function firstPartSent(tab: RecordingStore, id: string, module: ReturnType<typeof moduleUploads>) {
  void submitRecording(tab, id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun });
  await until(() => FakeXhr.made.length === 1);
  module.commit(FakeXhr.made[0]);
  await until(() => FakeXhr.made.length === 2);
}

test("a part's upload in parts is kept from the moment the module made it, and goes on after a reload where the module has it", async (t) => {
  const module = moduleUploads(t);
  const { device, tab, recording } = await largeRecordingOnDevice();
  void submitRecording(tab, recording.id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun });
  await until(() => FakeXhr.made.length === 1);
  const id = module.asked[0].split(" ")[1];
  const [{ filename }] = await tab.readParts(recording.id);
  assert.deepEqual(
    (await tab.get(recording.id))?.parts[0].upload,
    { key: JSON.stringify(["user-1", "flow-1", "step-audio", filename]), id, size: PART + 16, completionRequested: false },
    "kept before the first part goes",
  );
  module.commit(FakeXhr.made[0]);
  await until(() => FakeXhr.made.length === 2);
  tab.release(recording.id); // the tab is reloaded with the second part on its way; the browser ends its lock

  const afterReload = await openRecordingStore(device);
  const shown: (number | null)[] = [];
  let atStart: unknown;
  const run = submitRecording(afterReload, recording.id, params({ contract: roomy, onProgress: ({ loaded }) => void shown.push(loaded) }), {
    upload: uploadStepRuntimeFile,
    startRun: async (_flowId, body) => {
      atStart = [body.step_inputs, (await afterReload.get(recording.id))?.parts[0]];
      return queuedRun;
    },
  });
  await until(() => FakeXhr.made.length === 3);
  assert.equal(FakeXhr.made[2].path, `/api/uploads/flow-1/step-audio/${id}`);
  assert.equal((FakeXhr.made[2].body as Blob).size, 16, "only what the module does not have");
  module.commit(FakeXhr.made[2]);
  assert.equal((await run).id, "run-1");
  assert.equal(shown[0], PART, "the progress shown starts where the module has it");
  assert.deepEqual(module.asked, [`PUT ${id}`, `PUT ${id}`, `POST ${id}`]);
  const [stepInputs, part] = atStart as [unknown, { fileId: string; upload?: unknown }];
  assert.deepEqual(stepInputs, { "step-audio": { file_ids: ["file-1"] } });
  assert.deepEqual([part.fileId, part.upload ?? null], ["file-1", null], "the part's file id ends its upload");
});

test("a part Eneo stored before the page heard of it is not uploaded again after a reload: the module's receipt names it", async (t) => {
  const module = moduleUploads(t);
  const { device, tab, recording } = await largeRecordingOnDevice();
  module.diesOnComplete = true;
  await firstPartSent(tab, recording.id, module);
  module.commit(FakeXhr.made[1]);
  await until(() => module.stored.length === 1);
  tab.release(recording.id);
  assert.equal((await tab.get(recording.id))?.parts[0].upload?.completionRequested, true, "kept before the completion was asked");

  const asked: unknown[] = [];
  const afterReload = await openRecordingStore(device);
  const run = await submitRecording(afterReload, recording.id, params({ contract: roomy }), {
    upload: uploadStepRuntimeFile,
    startRun: async (_flowId, body) => {
      asked.push(body.step_inputs);
      return queuedRun;
    },
  });
  assert.equal(run.id, "run-1");
  const [id] = module.stored;
  assert.deepEqual(module.asked, [`PUT ${id}`, `POST ${id}`, `GET ${id}`], "read, never made again");
  assert.equal(FakeXhr.made.length, 2, "no byte goes twice");
  assert.deepEqual(asked, [{ "step-audio": { file_ids: ["file-1"] } }]);
});

test("a part the module no longer has goes up anew from its first byte; once its completion was asked, only on the person's new send", async (t) => {
  const module = moduleUploads(t);
  const { device, tab, recording } = await largeRecordingOnDevice();
  await firstPartSent(tab, recording.id, module);
  tab.release(recording.id);
  module.resources.clear(); // the module restarted, or the upload expired

  const afterReload = await openRecordingStore(device);
  const shown: (number | null)[] = [];
  const run = submitRecording(afterReload, recording.id, params({ contract: roomy, onProgress: ({ loaded }) => void shown.push(loaded) }), {
    upload: uploadStepRuntimeFile,
    startRun: async () => queuedRun,
  });
  await until(() => FakeXhr.made.length === 3);
  module.commit(FakeXhr.made[2]); // from the first byte: commit checks the offset
  await until(() => FakeXhr.made.length === 4);
  module.commit(FakeXhr.made[3]);
  assert.equal((await run).id, "run-1");
  assert.equal(shown[0], 0);

  // Asked to complete, and then the module restarted: Eneo may hold the file, so nothing goes up by itself.
  const second = await largeRecordingOnDevice();
  module.diesOnComplete = true;
  FakeXhr.made = [];
  await firstPartSent(second.tab, second.recording.id, module);
  module.commit(FakeXhr.made[1]);
  await until(() => module.stored.length === 2);
  second.tab.release(second.recording.id);
  module.resources.clear();
  module.diesOnComplete = false;

  const reloaded = await openRecordingStore(second.device);
  const deps = { upload: uploadStepRuntimeFile, startRun: async () => queuedRun };
  let refusal: ApiError | undefined;
  void submitRecording(reloaded, second.recording.id, params({ contract: roomy }), deps).catch((error) => (refusal = error));
  await until(() => refusal !== undefined || FakeXhr.made.length > 2);
  assert.equal(FakeXhr.made.length, 2, "nothing went up by itself");
  assert.equal(refusal?.code, "upload_forward_failed");
  assert.equal((await reloaded.get(second.recording.id))?.parts[0].upload ?? null, null, "the receipt is gone, and so is the upload kept");
  const sending = submitRecording(reloaded, second.recording.id, params({ contract: roomy }), deps);
  await until(() => FakeXhr.made.length === 3);
  const fresh = module.asked.at(-1)!.split(" ")[1];
  assert.notEqual(fresh, module.stored[1], "a new upload");
  module.commit(FakeXhr.made[2]);
  await until(() => FakeXhr.made.length === 4);
  module.commit(FakeXhr.made[3]);
  assert.equal((await sending).id, "run-1");
});

test("a part Eneo did not take forgets its kept upload: the next send, the person's or the wait's own, makes a new one", async (t) => {
  const module = moduleUploads(t);
  const { tab, recording } = await largeRecordingOnDevice();
  const deps = { upload: uploadStepRuntimeFile, startRun: async () => queuedRun };
  const ids = () => new Set(module.asked.map((request) => request.split(" ")[1]));
  /** Sends both pieces of the part as the module asks for them, from piece `first` on. */
  const sent = async (first: number) => {
    await until(() => FakeXhr.made.length === first + 1);
    module.commit(FakeXhr.made[first]);
    await until(() => FakeXhr.made.length === first + 2);
    module.commit(FakeXhr.made[first + 1]);
  };
  module.refuses = 502;
  const sending = submitRecording(tab, recording.id, params({ contract: roomy }), deps);
  await sent(0);
  await assert.rejects(sending, { code: "upload_forward_failed" });
  assert.equal((await tab.get(recording.id))?.parts[0].upload ?? null, null);

  module.refuses = null;
  const again = submitRecording(tab, recording.id, params({ contract: roomy }), deps);
  await sent(2);
  assert.equal((await again).id, "run-1");
  assert.equal(ids().size, 2, "the refused upload is not asked again");

  // After a reload, too many requests for Eneo just then: the send waits, and its next try is a new upload, not the
  // refused one's receipt again.
  const later = await largeRecordingOnDevice();
  FakeXhr.made = [];
  await firstPartSent(later.tab, later.recording.id, module);
  later.tab.release(later.recording.id);
  module.refuses = 429;
  let waiting = false;
  const afterReload = await openRecordingStore(later.device);
  const waits = submitRecording(afterReload, later.recording.id, params({ contract: roomy, onWait: (wait) => (waiting = wait !== null) }), deps);
  await until(() => FakeXhr.made.length === 3);
  module.commit(FakeXhr.made[2]);
  await until(() => waiting);
  module.refuses = null;
  t.mock.timers.tick(1_000);
  await sent(3);
  assert.equal((await waits).id, "run-1");
  assert.equal(ids().size, 4);
});

const lost = { detail: "Upload not found or expired" };

test("a part whose upload the module let go of between two requests goes up anew by itself, and the flow starts", async (t) => {
  const module = moduleUploads(t);
  const { tab, recording } = await largeRecordingOnDevice();
  const run = submitRecording(tab, recording.id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun });
  await until(() => FakeXhr.made.length === 1);
  module.resources.clear(); // its idle window ran out between the PUT and the part
  FakeXhr.made[0].answer(404, lost);
  await until(() => FakeXhr.made.length === 2);
  module.commit(FakeXhr.made[1]); // from the first byte: commit checks the offset
  await until(() => FakeXhr.made.length === 3);
  module.commit(FakeXhr.made[2]);
  assert.equal((await run).id, "run-1");
  const [id] = module.stored;
  assert.deepEqual(module.asked, [`PUT ${id}`, `PUT ${id}`, `POST ${id}`], "the same upload made again, and completed once");
});

test("a first completion the module answers 404 forgets that it was asked, and the upload goes up anew by itself, through a wait for a place", async (t) => {
  const module = moduleUploads(t);
  const { tab, recording } = await largeRecordingOnDevice();
  let waiting = false;
  const run = submitRecording(tab, recording.id, params({ contract: roomy, onWait: (wait) => (waiting = wait !== null) }), {
    upload: uploadStepRuntimeFile,
    startRun: async () => queuedRun,
  });
  await until(() => FakeXhr.made.length === 1);
  module.commit(FakeXhr.made[0]);
  await until(() => FakeXhr.made.length === 2);
  module.commit(FakeXhr.made[1]);
  module.resources.clear(); // every byte arrived; the receipt went before the completion reached the module
  module.notMade.push(503); // and the module is full when the page makes the upload again
  await until(() => waiting);
  const id = module.asked[0].split(" ")[1];
  assert.deepEqual(module.asked, [`PUT ${id}`, `POST ${id}`, `PUT ${id}`]);
  assert.equal((await tab.get(recording.id))?.parts[0].upload?.completionRequested, false, "kept as not asked, through a reload too");
  t.mock.timers.tick(30_000);
  await until(() => FakeXhr.made.length === 3);
  module.commit(FakeXhr.made[2]);
  await until(() => FakeXhr.made.length === 4);
  module.commit(FakeXhr.made[3]);
  assert.equal((await run).id, "run-1");
  assert.deepEqual(module.asked, [`PUT ${id}`, `POST ${id}`, `PUT ${id}`, `PUT ${id}`, `POST ${id}`]);
  assert.equal(module.stored.length, 1, "Eneo got the file once");
});

test("a status read after a refused part that finds the upload gone makes it again by itself", async (t) => {
  const module = moduleUploads(t);
  const { tab, recording } = await largeRecordingOnDevice();
  const run = submitRecording(tab, recording.id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun });
  await until(() => FakeXhr.made.length === 1);
  module.resources.clear();
  FakeXhr.made[0].answer(409, { detail: "Upload offset or state differs; read its status" });
  await until(() => FakeXhr.made.length === 2);
  module.commit(FakeXhr.made[1]);
  await until(() => FakeXhr.made.length === 3);
  module.commit(FakeXhr.made[2]);
  assert.equal((await run).id, "run-1");
  const [id] = module.stored;
  assert.deepEqual(module.asked, [`PUT ${id}`, `GET ${id}`, `PUT ${id}`, `POST ${id}`]);
});

test("an upload asked to complete before this try is never made again by itself, also when its receipt goes after it was read", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const file = inParts();
  const methods: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    methods.push(method);
    if (method === "POST" && !methods.includes("GET")) return Response.json({ detail: "Heavy operation capacity reached" }, { status: 503 });
    if (method === "POST") return Response.json(lost, { status: 404 });
    return Response.json({ offset: file.size, chunk_size: PART, state: "receiving", file_id: null, failure: null });
  });
  const outcome = submitRun(params({ contract: roomFor(file.size), files: [{ blob: file, filename: "a.webm" }] }), {
    upload: uploadStepRuntimeFile,
    startRun: async () => queuedRun,
  }).then(() => "started", (error: unknown) => error);
  for (let i = 0; i < 20 && methods.length < 4; i += 1) {
    t.mock.timers.tick(1_000);
    await settle();
  }
  const error = await outcome;
  assert.ok(error instanceof ApiError && error.code === "upload_forward_failed", String(error));
  assert.deepEqual(methods, ["PUT", "POST", "GET", "POST"], "the next try reads the receipt, and asks again only to complete it");
});

test("a completion whose answer may have reached Eneo, or a receipt lost once the forward began, never makes the upload again by itself", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  for (const answer of ["504", "no answer", "forwarding"] as const) {
    const file = inParts();
    const methods: string[] = [];
    let gone = false;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      const method = init.method ?? "GET";
      methods.push(method);
      if (gone) return Response.json(lost, { status: 404 });
      if (method !== "POST") return Response.json({ offset: file.size, chunk_size: PART, state: "receiving", file_id: null, failure: null });
      gone = true; // the receipt goes once the completion has reached the module
      if (answer === "504") return Response.json({ detail: "Gateway Timeout" }, { status: 504 });
      if (answer === "forwarding") return Response.json({ offset: file.size, chunk_size: PART, state: "forwarding", file_id: null, failure: null });
      const signal = init.signal as AbortSignal; // no answer: the page's own time limit ends the wait
      return new Promise<Response>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    });
    const outcome = submitRun(params({ contract: roomFor(file.size), files: [{ blob: file, filename: "a.webm" }] }), {
      upload: uploadStepRuntimeFile,
      startRun: async () => queuedRun,
    }).then(() => "started", (error: unknown) => error);
    // Time goes on until the receipt is read again: after the next try's wait, or as the forward is followed.
    for (let i = 0; i < 200 && methods.length < 3; i += 1) {
      t.mock.timers.tick(1_000);
      await settle();
    }
    const error = await outcome;
    assert.ok(error instanceof ApiError && error.code === "upload_forward_failed", `${answer}: ${String(error)}`);
    assert.deepEqual(methods, ["PUT", "POST", "GET"], `${answer}: read, never made again`);
  }
});

test("an upload is made again once in a try: a 404 on that PUT, or the receipt lost again, ends the send with Försök igen", async (t) => {
  const module = moduleUploads(t);
  for (const again of ["its PUT", "its part"] as const) {
    FakeXhr.made = [];
    module.asked.length = 0;
    const { tab, recording } = await largeRecordingOnDevice();
    const outcome = submitRecording(tab, recording.id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun })
      .then(() => "started", (error: unknown) => error);
    await until(() => FakeXhr.made.length === 1);
    module.resources.clear();
    if (again === "its PUT") module.notMade.push(404);
    FakeXhr.made[0].answer(404, lost);
    if (again === "its part") {
      await until(() => FakeXhr.made.length === 2);
      module.resources.clear();
      FakeXhr.made[1].answer(404, lost);
    }
    const error = await outcome;
    assert.ok(error instanceof ApiError && error.code === "upload_forward_failed", `${again}: ${String(error)}`);
    assert.equal(errorAdvice(error).retry, true, "Försök igen");
    const id = module.asked[0].split(" ")[1];
    assert.deepEqual(module.asked, [`PUT ${id}`, `PUT ${id}`], `${again}: made again once, never a third time`);
    assert.equal(FakeXhr.made.length, again === "its part" ? 2 : 1);
    assert.equal((await tab.get(recording.id))?.parts[0].upload ?? null, null, "the next send makes a new upload");
  }
  assert.equal(module.stored.length, 0);
});

test("an upload kept for another size or another step is not continued: the part goes up anew, and the other gets no byte", async (t) => {
  const module = moduleUploads(t);
  for (const other of [{ size: PART + 17 }, { step: "step-old" }]) {
    FakeXhr.made = [];
    module.asked.length = 0;
    const { tab, recording } = await largeRecordingOnDevice();
    const [{ filename }] = await tab.readParts(recording.id);
    module.resources.set("kept", { offset: 0, state: "receiving", file_id: null, failure: null });
    await tab.setPartUpload(recording.id, 0, {
      key: JSON.stringify(["user-1", "flow-1", other.step ?? "step-audio", filename]),
      id: "kept",
      size: other.size ?? PART + 16,
      completionRequested: false,
    });
    const sending = submitRecording(tab, recording.id, params({ contract: roomy }), { upload: uploadStepRuntimeFile, startRun: async () => queuedRun });
    await until(() => FakeXhr.made.length === 1);
    module.commit(FakeXhr.made[0]);
    await until(() => FakeXhr.made.length === 2);
    module.commit(FakeXhr.made[1]);
    assert.equal((await sending).id, "run-1");
    assert.equal(module.asked.some((request) => request.endsWith(" kept")), false, JSON.stringify(other));
    assert.equal(module.resources.get("kept")?.offset, 0);
  }
});

test("the run body carries speaker_labels only when the page passes the choice", async () => {
  const bodies: Json[] = [];
  const deps: SubmitDeps = {
    upload: async () => ({ id: "file-1" }),
    startRun: async (_flowId, body) => {
      bodies.push(body);
      return queuedRun;
    },
  };
  await submitRun(params({ speakerLabels: false }), deps);
  await submitRun(params(), deps);
  assert.equal(bodies[0].speaker_labels, false);
  assert.equal("speaker_labels" in bodies[1], false);
});

test("the run body carries max_speakers only when the page passes a count, and a file's key covers it", async () => {
  const asked: Array<{ body: Json; key: string }> = [];
  const deps: SubmitDeps = {
    upload: async () => ({ id: "file-1" }),
    startRun: async (_flowId, body, key) => {
      asked.push({ body, key: key! });
      return queuedRun;
    },
  };
  const files = [{ blob: new Blob(["a"]), filename: "mote.webm" }];
  await submitRun(params({ files, maxSpeakers: 3 }), deps);
  await submitRun(params({ files, maxSpeakers: 3 }), deps);
  await submitRun(params({ files }), deps);
  assert.equal(asked[0].body.max_speakers, 3);
  assert.equal("max_speakers" in asked[2].body, false, "no count: automatic, or the flow's own field");
  assert.equal(asked[1].key, asked[0].key, "the same request is the same run");
  assert.notEqual(asked[2].key, asked[0].key, "another count is another run");
});

test("a recording's count is kept in its stored request, and the repeat after a reload sends it exactly", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]]);
  const eneo = fakeEneo();
  const cancel = new AbortController();
  let waiting = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ maxSpeakers: 3, signal: cancel.signal, onWait: (wait) => (waiting = wait !== null) }),
    {
      upload: async () => ({ id: "file-1" }),
      startRun: async (flowId, body, key) => {
        await eneo.startRun(flowId, body, key); // Eneo makes the run,
        throw fetchFailed(); // and its answer is lost
      },
    },
  );
  await until(() => waiting);
  cancel.abort();
  await assert.rejects(sending);
  assert.equal((await store.get(recording.id))?.submission?.body.max_speakers, 3, "stored as it was asked");

  // After a reload the field starts empty: the stored request goes again under the recording's key, count and all.
  const run = await submitRecording(store, recording.id, params(), {
    upload: async () => assert.fail("nothing is uploaded again"),
    startRun: eneo.startRun,
  });
  assert.equal(run.id, "run-1", "Eneo's run for it, not an idempotency conflict");
  assert.equal(eneo.runs.size, 1);
});

test("a live transcript goes beside a streamed recording's files, in the request a lost answer repeats", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"]], streamedMeeting);
  await store.keepLiveTranscript(recording.id, "transcript-1", 1);
  const eneo = fakeEneo();
  const bodies: Json[] = [];
  const upload: SubmitDeps["upload"] = async () => ({ id: "file-1" });
  const cancel = new AbortController();
  let waiting = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ signal: cancel.signal, onWait: (wait) => (waiting = wait !== null) }),
    {
      upload,
      startRun: async (flowId, body, key) => {
        bodies.push(body);
        await eneo.startRun(flowId, body, key); // Eneo makes the run,
        throw fetchFailed(); // and its answer is lost
      },
    },
  );
  await until(() => waiting);
  cancel.abort();
  await assert.rejects(sending);
  t.mock.timers.reset();
  assert.deepEqual(bodies[0].step_inputs, { "step-audio": { file_ids: ["file-1"], streamed: true, live_transcript_id: "transcript-1" } });

  const run = await submitRecording(store, recording.id, params(), {
    upload,
    startRun: async (flowId, body, key) => {
      bodies.push(body);
      return eneo.startRun(flowId, body, key);
    },
  });
  assert.equal(run.id, "run-1", "the run the first request made");
  assert.deepEqual(bodies[1], bodies[0]);
});

test("a live transcript of a recording in parts goes beside every part, in recording order, as one recording", async () => {
  const offering: RunContract = {
    ...contract,
    transcription: {
      live: { available: true, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      single_recording: true,
    },
  };
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"], ["b"], ["c"]], streamedMeeting);
  await store.keepLiveTranscript(recording.id, "transcript-1", 3);
  let body: Json = {};
  await submitRecording(store, recording.id, params({ contract: offering }), {
    upload: async (_flowId, _stepId, blob) => ({ id: `file-${await blob.text()}` }),
    startRun: async (_flowId, asked) => {
      body = asked;
      return queuedRun;
    },
  });
  assert.deepEqual(body.step_inputs, {
    "step-audio": { file_ids: ["file-a", "file-b", "file-c"], streamed: true, live_transcript_id: "transcript-1", single_recording: true },
  });
});

test("a streamed recording goes as streamed whatever became of its live text, also after a reload; a recorded one and a chosen file never do", async () => {
  const device = { indexedDB: new IDBFactory(), keyRange: IDBKeyRange, locks: fakeWebLocks() };
  const tab = await openRecordingStore(device);
  const inputsOf = async (send: (startRun: SubmitDeps["startRun"]) => Promise<unknown>) => {
    let body: Json = {};
    await send(async (_flowId, asked) => {
      body = asked;
      return queuedRun;
    });
    return body.step_inputs;
  };
  const upload: SubmitDeps["upload"] = async () => ({ id: "file-1" });
  const send = (store: RecordingStore, id: string) => (startRun: SubmitDeps["startRun"]) => submitRecording(store, id, params(), { upload, startRun });

  // No transcript with it: the live session never started, its text did not come in time, or keeping it failed.
  const withoutText = await stoppedRecording(tab, [["a"]], streamedMeeting);
  assert.deepEqual(await inputsOf(send(tab, withoutText.id)), { "step-audio": { file_ids: ["file-1"], streamed: true } });
  // Left on the device, and sent after a reload from the unsent list.
  const left = await stoppedRecording(tab, [["a"]], streamedMeeting);
  const afterReload = await openRecordingStore(device);
  assert.deepEqual(await inputsOf(send(afterReload, left.id)), { "step-audio": { file_ids: ["file-1"], streamed: true } });
  // Spela in, and Ladda upp.
  const recorded = await stoppedRecording(afterReload, [["a"]]);
  assert.deepEqual(await inputsOf(send(afterReload, recorded.id)), { "step-audio": { file_ids: ["file-1"] } });
  const chosen = await inputsOf((startRun) => submitRun(params({ files: [{ blob: new Blob(["a"]), filename: "mote.webm" }] }), { upload, startRun }));
  assert.deepEqual(chosen, { "step-audio": { file_ids: ["file-1"] } });
});

test("Eneo's refusal of a streamed recording's run is the send's answer: nothing is asked again, with or without its transcript", async () => {
  const refusals = [
    apiError(404, "flow_run_live_transcript_not_found"),
    apiError(409, "flow_run_live_transcript_already_bound"),
    apiError(400, "flow_run_live_transcript_files_mismatch"),
    apiError(400, "flow_run_live_transcript_requires_streamed"),
    apiError(400, "flow_run_streamed_requires_audio_files"),
    apiError(422),
  ];
  for (const refusal of refusals) {
    const store = await openRecordingStore({});
    const recording = await stoppedRecording(store, [["a"]], streamedMeeting);
    await store.keepLiveTranscript(recording.id, "transcript-1", 1);
    const asked: Json[] = [];
    await assert.rejects(
      submitRecording(store, recording.id, params(), {
        upload: async () => ({ id: "file-1" }),
        startRun: async (_flowId, body) => {
          asked.push(body);
          throw refusal;
        },
      }),
      (error) => error === refusal,
    );
    const what = `${refusal.status} ${refusal.code ?? ""}`;
    assert.deepEqual(
      asked.map((body) => body.step_inputs),
      [{ "step-audio": { file_ids: ["file-1"], streamed: true, live_transcript_id: "transcript-1" } }],
      `${what}: asked once`,
    );
    assert.equal((await store.get(recording.id))?.liveTranscriptId, "transcript-1", `${what}: the transcript stays with the recording`);
  }
});

test("a new run with the failed run's audio and details has a key of its own, apart from Eneo's retry", async () => {
  const failed: FlowRunPublic = {
    id: "run-1",
    flow_id: "flow-1",
    status: "failed",
    input_payload_json: { deltagare: "Anna Berg, Erik Lund" },
  };
  const steps: FlowRunStep[] = [
    { id: "result-2", step_id: "step-summary", step_order: 2, status: "failed" },
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a", "file-b"] },
  ];

  const request = startAgainRequest(failed, steps, contract);
  assert.ok(request && "body" in request);

  assert.deepEqual(request.body, {
    expected_flow_version: 3,
    step_inputs: { "step-audio": { file_ids: ["file-a", "file-b"] } },
    input_payload_json: { deltagare: "Anna Berg, Erik Lund" },
  });
  // The failed run was keyed on this same body, so its key would replay it; Eneo's retry has its own.
  const replay = await deriveRunIdempotencyKey({ flowId: "flow-1", expectedFlowVersion: 3, body: request!.body, submissionId: "send-1" });
  assert.equal(request!.idempotencyKey, "flow-run-again:run-1");
  assert.notEqual(request!.idempotencyKey, replay);
  // Without the recording there is nothing to start again with.
  assert.equal(startAgainRequest(failed, [steps[0]], contract), null);
});

test("a new run keeps the failed run's speaker choices where the flow still offers them, and drops them where it does not", () => {
  const steps: FlowRunStep[] = [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a"] },
  ];
  const selectable = { selectable: true, required: false, default: false };
  const offering = (
    speaker_labels: NonNullable<RunContract["transcription"]>["speaker_labels"],
    max_speakers: NonNullable<RunContract["transcription"]>["max_speakers"],
  ): RunContract => ({ ...contract, transcription: { live: { available: false, reason: null }, speaker_labels, max_speakers } });
  const body = (choices: Pick<FlowRunPublic, "speaker_labels" | "max_speakers">, now: RunContract) => {
    const request = startAgainRequest({ id: "run-1", ...choices }, steps, now);
    assert.ok(request && "body" in request);
    return request.body;
  };
  const said = (sent: Json) => [sent.speaker_labels, sent.max_speakers];

  // Eneo settles the run's labels at admission, so its public value is its own even where it took a default.
  assert.deepEqual(
    said(body({ speaker_labels: true, max_speakers: 3 }, offering(selectable, { form_field: null }))),
    [true, 3],
    "both come through: the run's settled true beats the flow's default, now off, and keeps its bound",
  );
  assert.deepEqual(said(body({ speaker_labels: false, max_speakers: null }, offering(selectable, { form_field: null }))), [false, undefined], "labels off");
  assert.deepEqual(
    said(body({ speaker_labels: false, max_speakers: 3 }, offering(selectable, { form_field: null }))),
    [false, undefined],
    "a run that labels no speakers takes no bound (Eneo refuses one)",
  );
  assert.deepEqual(said(body({ speaker_labels: true, max_speakers: 3 }, { ...contract, transcription: null })), [undefined, undefined], "not offered now: dropped");
  assert.deepEqual(
    said(body({ speaker_labels: true, max_speakers: 3 }, offering(selectable, { form_field: "antal" }))),
    [true, undefined],
    "the flow's own count field travels in the details",
  );
  assert.deepEqual(
    said(body({ speaker_labels: null, max_speakers: 3 }, offering({ selectable: false, required: true, default: true }, { form_field: null }))),
    [undefined, 3],
    "labels the flow requires are not the run's to choose; the bound is kept",
  );
  assert.deepEqual(
    said(body({ speaker_labels: true, max_speakers: 3 }, offering({ selectable: false, required: true, default: true }, { form_field: null }))),
    [undefined, 3],
    "a required-labels run reads true, yet sends none (Eneo refuses a choice the flow does not offer)",
  );
  assert.deepEqual(said(body({ speaker_labels: null, max_speakers: null }, offering(selectable, { form_field: null }))), [undefined, undefined], "the defaults: nothing to say");
});

test("Starta en ny körning is asked against the flow as published now, and a changed input asks for a new one instead", async () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed", input_payload_json: { motesnamn: "KS" } };
  const steps: FlowRunStep[] = [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a", "file-b"] },
  ];
  const republished: RunContract = { ...contract, published_flow_version: 4 };
  const bodies: Json[] = [];
  const outcome = await startAgain("flow-1", failed, steps, { online: createOnlineStatus() }, {
    getContract: async () => republished,
    startRun: async (_flowId, body) => {
      bodies.push(body);
      return queuedRun;
    },
  });
  assert.equal(outcome?.kind, "started");
  assert.equal(outcome?.contract, republished, "the page shows the flow as it is now");
  assert.deepEqual(bodies, [
    {
      expected_flow_version: 4,
      step_inputs: { "step-audio": { file_ids: ["file-a", "file-b"] } },
      input_payload_json: { motesnamn: "KS" },
    },
  ]);

  const step = contract.steps_requiring_input![0];
  const changed: Array<[string, RunContract]> = [
    ["another input step", { ...republished, steps_requiring_input: [{ ...step, step_id: "step-upload" }] }],
    ["fewer files", { ...republished, steps_requiring_input: [{ ...step, max_files: 1 }] }],
    ["a new required detail", { ...republished, form_fields: [{ name: "datum", label: "Datum", type: "text", required: true }] }],
  ];
  for (const [what, current] of changed) {
    let posts = 0;
    const review = await startAgain("flow-1", failed, steps, { online: createOnlineStatus() }, {
      getContract: async () => current,
      startRun: async () => {
        posts += 1;
        return queuedRun;
      },
    });
    assert.equal(review?.kind, "review", what);
    assert.match(review?.kind === "review" ? review.message : "", /Flödet har ändrats sedan körningen/, what);
    assert.equal(posts, 0, `${what}: nothing is sent`);
  }
});

test("a new run carries every step's files, with what a recording said only on the audio step, wherever that step stands", () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed", input_payload_json: { motesnamn: "KS" } };
  const audio: FlowRunStep = {
    id: "result-2",
    step_id: "step-audio",
    step_order: 2,
    status: "completed",
    runtime_input_file_ids: ["part-1", "part-2"],
    runtime_input_single_recording: true,
    runtime_input_streamed: true,
    runtime_input_live_transcript_id: "transcript-1",
  };
  const attachments: FlowRunStep = {
    id: "result-1",
    step_id: "step-bilagor",
    step_order: 1,
    status: "completed",
    runtime_input_file_ids: ["doc-1", "doc-2"],
    // Never a field's to say, whatever a run's step carries.
    runtime_input_single_recording: true,
    runtime_input_streamed: true,
  };
  const summary: FlowRunStep = { id: "result-3", step_id: "step-summary", step_order: 3, status: "failed" };
  const request = startAgainRequest(failed, [summary, audio, attachments], withAttachments);
  assert.ok(request && "body" in request);
  assert.deepEqual(request.body, {
    expected_flow_version: 3,
    step_inputs: {
      "step-bilagor": { file_ids: ["doc-1", "doc-2"] },
      "step-audio": { file_ids: ["part-1", "part-2"], single_recording: true, streamed: true, live_transcript_id: "transcript-1" },
    },
    input_payload_json: { motesnamn: "KS" },
  });

  const review = (steps: FlowRunStep[], now: RunContract) => {
    const outcome = startAgainRequest(failed, steps, now);
    return outcome !== null && "review" in outcome;
  };
  const [documents, sound] = withAttachments.steps_requiring_input!;
  const now = (...steps: NonNullable<RunContract["steps_requiring_input"]>): RunContract => ({ ...withAttachments, steps_requiring_input: steps });
  assert.equal(review([audio, attachments], withAttachments), false);
  assert.equal(review([audio, attachments], now(sound)), true, "a step the run gave files to is gone: its files have nowhere to go");
  assert.equal(review([audio, attachments], now({ ...documents, max_files: 1 }, sound)), true, "a step that now takes fewer files");
  assert.equal(review([audio, attachments], { ...now(documents, sound), aggregate_max_files: 3 }), true, "more files than the run takes in all");
  assert.equal(review([audio], withAttachments), true, "a step that requires files the run never gave");
  assert.equal(review([audio], now({ ...documents, required: false }, sound)), false, "an optional step the run left empty stays empty");
  assert.equal(review([attachments], now(documents, { ...sound, required: false })), false, "only the documents, where the audio is optional");
});

test("Starta en ny körning whose audio Eneo no longer keeps goes back to a new recording or file, not the same button", async () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed", input_payload_json: { motesnamn: "KS" } };
  const steps: FlowRunStep[] = [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a"] },
  ];
  const outcome = await startAgain("flow-1", failed, steps, { online: createOnlineStatus() }, {
    getContract: async () => contract,
    startRun: async () => {
      // What Eneo's start answers when a file went after the page read the run.
      throw new ApiError(400, "Missing or not accessible", null, "flow_run_file_not_accessible");
    },
  });
  assert.equal(outcome?.kind, "review");
  assert.equal(outcome?.kind === "review" ? outcome.message : "", INPUT_GONE);
  // Any other refusal is the page's to show on the failed run, as before.
  await assert.rejects(
    startAgain("flow-1", failed, steps, { online: createOnlineStatus() }, {
      getContract: async () => contract,
      startRun: async () => {
        throw new ApiError(409, "Conflict", null, "flow_run_stale_version");
      },
    }),
    { code: "flow_run_stale_version" },
  );
});

test("a run whose files Eneo has removed is never started again with what is left of them", () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed", input_payload_json: { motesnamn: "KS" } };
  const [documents, sound] = withAttachments.steps_requiring_input!;
  const optional: RunContract = { ...withAttachments, steps_requiring_input: [{ ...documents, required: false }, { ...sound, required: false }] };
  const audio = { id: "result-2", step_id: "step-audio", step_order: 2, status: "completed", runtime_input_file_ids: ["part-1"] };
  const attachments = { id: "result-1", step_id: "step-bilagor", step_order: 1, status: "completed", runtime_input_file_ids: ["doc-1"] };
  const removed = { runtime_input_files_removed_at: "2026-12-15T09:00:00Z" };
  assert.ok(startAgainRequest(failed, [audio, attachments], optional));
  assert.equal(startAgainRequest(failed, [audio, { ...attachments, ...removed, runtime_input_file_ids: [] }], optional), null, "a whole step's");
  assert.equal(startAgainRequest(failed, [{ ...audio, ...removed }, attachments], optional), null, "one of a step's");
});

test("a retry that would read removed files asks for new ones, whatever else Eneo says of the run", async () => {
  const step: FlowRunStep = { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_files_removed_at: "2026-12-15T09:00:00Z" };
  const refused = (code: string, steps: FlowRunStep[]) =>
    retryFailedRun("flow-1", "run-1", steps, async () => {
      throw apiError(409, code);
    });
  const newInput = { kind: "refused", message: INPUT_GONE, startAgain: false, chooseInput: true };
  // Eneo's own answer, also where the files went after the page read the steps.
  assert.deepEqual(await refused("flow_run_input_files_removed", []), newInput);
  // A refusal a new run with the same files would answer, had they been there.
  assert.deepEqual(await refused("flow_run_retry_source_version_stale", [step]), newInput);
  const denied = await refused("flow_run_access_denied", [step]);
  assert.match(denied.kind === "refused" ? denied.message : "", /Bara den som startade körningen/);
});

test("details a run left empty, as Eneo keeps them, count as missing once the flow requires them", async () => {
  const steps: FlowRunStep[] = [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a"] },
  ];
  const required = (name: string, type: string): RunContract => ({
    ...contract,
    published_flow_version: 4,
    form_fields: [{ name, label: name, type, required: true }],
  });
  const cases: Array<[string, Json, RunContract, "review" | "started"]> = [
    ["blank text", { datum: "" }, required("datum", "text"), "review"],
    ["whitespace", { datum: "  " }, required("datum", "text"), "review"],
    ["an empty list", { deltagare: [] }, required("deltagare", "list"), "review"],
    ["zero", { antal: 0 }, required("antal", "number"), "started"],
    ["a name", { deltagare: ["Anna Berg"] }, required("deltagare", "list"), "started"],
  ];
  for (const [what, payload, current, expected] of cases) {
    let posts = 0;
    const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed", input_payload_json: payload };
    const outcome = await startAgain("flow-1", failed, steps, { online: createOnlineStatus() }, {
      getContract: async () => current,
      startRun: async () => {
        posts += 1;
        return queuedRun;
      },
    });
    assert.equal(outcome?.kind, expected, what);
    assert.equal(posts, expected === "started" ? 1 : 0, what);
  }
});

test("Starta en ny körning sends nothing more once the page is gone, and gives no run to follow", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "cancelled", input_payload_json: null };
  const steps: FlowRunStep[] = [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a"] },
  ];
  // Left during the wait before asking again.
  const leftWaiting = new AbortController();
  let posts = 0;
  let waiting = false;
  const outcome = startAgain("flow-1", failed, steps, {
    online: createOnlineStatus(),
    signal: leftWaiting.signal,
    onWait: (wait) => (waiting = wait !== null),
  }, {
    getContract: async () => contract,
    startRun: async () => {
      posts += 1;
      throw fetchFailed();
    },
  });
  await until(() => waiting);
  leftWaiting.abort();
  assert.equal(await outcome, null);
  t.mock.timers.tick(120_000);
  await settle();
  assert.equal(posts, 1, "no request after the page is gone");

  // Left just as Eneo answered: the run exists, but this page follows nothing.
  const leftAnswering = new AbortController();
  const answered = await startAgain("flow-1", failed, steps, { online: createOnlineStatus(), signal: leftAnswering.signal }, {
    getContract: async () => contract,
    startRun: async () => {
      leftAnswering.abort();
      return queuedRun;
    },
  });
  assert.equal(answered, null);

  const kept = await startAgain("flow-1", failed, steps, { online: createOnlineStatus(), signal: new AbortController().signal }, {
    getContract: async () => contract,
    startRun: async () => queuedRun,
  });
  assert.equal(kept?.kind === "started" && kept.run.id, "run-1");
});

test("Försök igen asks Eneo to continue the failed run under a key that names it, and returns the child run", async () => {
  const calls: [string, string, string][] = [];
  const child: FlowRunPublic = { id: "run-2", flow_id: "flow-1", status: "queued" };
  const outcome = await retryFailedRun("flow-1", "run-1", [], async (flowId, runId, key) => {
    calls.push([flowId, runId, key]);
    return { run: child, created: true, source_run_id: runId, first_executed_step_order: 2, reused_step_orders: [1] };
  });

  assert.deepEqual(calls, [["flow-1", "run-1", "flow-run-retry:run-1"]]);
  // The page follows the child, not the failed source.
  assert.deepEqual(outcome, { kind: "started", run: child });
});

test("each refusal from Eneo's retry says why, and whether a new run with the same audio is the way on", async () => {
  const refused = async (error: unknown) =>
    retryFailedRun("flow-1", "run-1", [], async () => {
      throw error;
    });
  const cases: [ApiError | TypeError, RegExp, boolean][] = [
    [apiError(409, "flow_run_retry_source_version_stale"), /Flödet har ändrats sedan körningen/, true],
    [apiError(409, "flow_run_retry_nothing_to_reuse"), /Inget steg hann bli klart/, true],
    [apiError(409, "flow_run_retry_prefix_unsupported"), /kan inte återanvändas/, true],
    [apiError(409, "flow_run_retry_source_not_failed"), /Bara en misslyckad körning/, true],
    [apiError(403, "flow_run_access_denied"), /Bara den som startade körningen/, false],
    [apiError(429, "flow_run_concurrency_limit_reached"), /För många körningar pågår just nu/, false],
    [apiError(404, "not_found"), /Körningen finns inte längre/, false],
    // Refusals not known to be about Eneo's retry itself offer no new run with the same input.
    [apiError(400, "flow_run_invalid_idempotency_key"), /kunde inte fortsätta där den stannade/, false],
    [apiError(413, "flow_run_step_input_file_too_large"), /kunde inte fortsätta där den stannade/, false],
    [apiError(401), /kunde inte fortsätta där den stannade/, false],
    [apiError(403, "insufficient_scope"), /kunde inte fortsätta där den stannade/, false],
    [fetchFailed(), /Anslutningen avbröts/, false],
    [apiError(503, "flow_evidence_audit_logging_failed"), /Servern kunde inte nås just nu/, false],
  ];
  for (const [error, sentence, startAgain] of cases) {
    const outcome = await refused(error);
    assert.equal(outcome.kind, "refused");
    if (outcome.kind !== "refused") continue;
    assert.match(outcome.message, sentence, String(error));
    assert.equal(outcome.startAgain, startAgain, String(error));
    // Never Eneo's English message or a raw code as the sentence.
    assert.doesNotMatch(outcome.message, /HTTP|flow_run_|not_found/);
  }
});

test("the retry goes to Eneo's retry path as a POST carrying the key", async (t) => {
  const seen: { url: string; init: RequestInit }[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    const body = { run: { id: "run-2", flow_id: "flow-1", status: "queued" }, created: true, source_run_id: "run-1", first_executed_step_order: 2, reused_step_orders: [1] };
    return new Response(JSON.stringify(body), { status: 201, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  t.after(() => {
    globalThis.fetch = original;
  });

  const outcome = await retryFailedRun("flow-1", "run-1", []);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, "/api/eneo/flows/flow-1/runs/run-1/retry/");
  assert.equal(seen[0].init.method, "POST");
  assert.equal((seen[0].init.headers as Record<string, string>)["Idempotency-Key"], "flow-run-retry:run-1");
  assert.equal(outcome.kind === "started" && outcome.run.id, "run-2");
});

test("a recording's parts go as one recording where Eneo offers it, so a voice keeps one label", async () => {
  const offering: RunContract = {
    ...contract,
    transcription: {
      live: { available: false, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      single_recording: true,
    },
  };
  const sent = async (parts: string[][], now: RunContract) => {
    const store = await openRecordingStore({});
    const recording = await stoppedRecording(store, parts);
    let body: Json = {};
    let next = 0;
    await submitRecording(store, recording.id, params({ contract: now }), {
      upload: async () => ({ id: `file-${++next}` }),
      startRun: async (_flowId, asked) => {
        body = asked;
        return queuedRun;
      },
    });
    return (body.step_inputs as Record<string, Json>)["step-audio"];
  };

  assert.deepEqual(await sent([["a"], ["b"]], offering), { file_ids: ["file-1", "file-2"], single_recording: true });
  assert.deepEqual(await sent([["a"], ["b"]], contract), { file_ids: ["file-1", "file-2"] }, "an Eneo that does not offer it");
  const { single_recording: _, ...older } = offering.transcription!;
  assert.deepEqual(
    await sent([["a"], ["b"]], { ...contract, transcription: older }),
    { file_ids: ["file-1", "file-2"] },
    "an Eneo whose contract has transcription options but not this one",
  );
  assert.deepEqual(await sent([["a"]], offering), { file_ids: ["file-1"] }, "one file is one recording already");
});

test("a two-part request whose answer never came is repeated as it was, flag and key, whatever the contract says now", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const offering: RunContract = {
    ...contract,
    transcription: {
      live: { available: false, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      single_recording: true,
    },
  };
  const store = await openRecordingStore({});
  const recording = await stoppedRecording(store, [["a"], ["b"]]);
  const asked: Array<[Json, string]> = [];
  let uploads = 0;
  const upload: SubmitDeps["upload"] = async () => ({ id: `file-${++uploads}` });
  const cancel = new AbortController();
  let waiting = false;
  const sending = submitRecording(
    store,
    recording.id,
    params({ contract: offering, signal: cancel.signal, onWait: (wait) => (waiting = wait !== null) }),
    {
      upload,
      startRun: async (_flowId, body, key) => {
        asked.push([body, key!]);
        throw fetchFailed(); // Eneo may have made the run; its answer is lost
      },
    },
  );
  await until(() => waiting);
  cancel.abort();
  await assert.rejects(sending);
  t.mock.timers.reset();

  await submitRecording(store, recording.id, params({ contract }), {
    upload: async () => assert.fail("nothing is uploaded again"),
    startRun: async (_flowId, body, key) => {
      asked.push([body, key!]);
      return queuedRun;
    },
  });

  assert.deepEqual((asked[0][0].step_inputs as Record<string, Json>)["step-audio"], {
    file_ids: ["file-1", "file-2"],
    single_recording: true,
  });
  assert.deepEqual(asked.at(-1), asked[0], "the same body under the same key");
});

test("a new run keeps a recording's parts together where the step says so and the flow still offers it", () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed" };
  const parts = (single: boolean): FlowRunStep[] => [
    {
      id: "result-1",
      step_id: "step-audio",
      step_order: 1,
      status: "completed",
      runtime_input_file_ids: ["file-a", "file-b"],
      runtime_input_single_recording: single,
    },
  ];
  const offering: RunContract = {
    ...contract,
    transcription: {
      live: { available: false, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      single_recording: true,
    },
  };
  const input = (steps: FlowRunStep[], now: RunContract) => {
    const request = startAgainRequest(failed, steps, now);
    assert.ok(request && "body" in request);
    return (request.body.step_inputs as Record<string, Json>)["step-audio"];
  };

  assert.deepEqual(input(parts(true), offering), { file_ids: ["file-a", "file-b"], single_recording: true });
  assert.deepEqual(input(parts(true), contract), { file_ids: ["file-a", "file-b"] }, "not offered now: dropped");
  assert.deepEqual(input(parts(false), offering), { file_ids: ["file-a", "file-b"] }, "separate files stay separate");
});

test("a new run of streamed audio goes as streamed with the live transcript the run named; other audio goes as files alone", () => {
  const failed: FlowRunPublic = { id: "run-1", flow_id: "flow-1", status: "failed" };
  const audio = (submitted: Partial<FlowRunStep>): FlowRunStep[] => [
    { id: "result-1", step_id: "step-audio", step_order: 1, status: "completed", runtime_input_file_ids: ["file-a", "file-b"], ...submitted },
  ];
  const offering: RunContract = {
    ...contract,
    transcription: {
      live: { available: true, reason: null },
      speaker_labels: { selectable: true, required: false, default: true },
      single_recording: true,
    },
  };
  const input = (steps: FlowRunStep[]) => {
    const request = startAgainRequest(failed, steps, offering);
    assert.ok(request && "body" in request);
    return (request.body.step_inputs as Record<string, Json>)["step-audio"];
  };

  assert.deepEqual(
    input(audio({ runtime_input_single_recording: true, runtime_input_streamed: true, runtime_input_live_transcript_id: "transcript-1" })),
    { file_ids: ["file-a", "file-b"], single_recording: true, streamed: true, live_transcript_id: "transcript-1" },
  );
  assert.deepEqual(
    input(audio({ runtime_input_streamed: true, runtime_input_live_transcript_id: null })),
    { file_ids: ["file-a", "file-b"], streamed: true },
    "streamed with no live text that reached the run: streamed still",
  );
  assert.deepEqual(input(audio({ runtime_input_streamed: false })), { file_ids: ["file-a", "file-b"] }, "recorded or chosen: neither");
  assert.deepEqual(
    input(audio({ runtime_input_streamed: false, runtime_input_live_transcript_id: "transcript-1" })),
    { file_ids: ["file-a", "file-b"] },
    "a transcript only beside streamed",
  );
  assert.deepEqual(input(audio({})), { file_ids: ["file-a", "file-b"] }, "a step that says nothing of it: neither");
});

test("a recording sent as one is not sent past Eneo's longest recording, all parts together; parts sent apart are", async () => {
  const HOUR = 3_600_000;
  const store = await openRecordingStore({});
  const recording = await store.create(meeting);
  for (const hours of [3, 2.5]) {
    const index = await store.startPart(recording.id);
    // A kilobyte a minute: a recording that holds sound (soundless, lib/submit-run.ts).
    await store.append(recording.id, index, new Blob([new Uint8Array(hours * 60 * 1024)]), hours * HOUR);
  }
  await store.setState(recording.id, "stopped");
  store.release(recording.id);
  await settle();
  const step = { ...contract.steps_requiring_input![0], max_duration_seconds: 5 * 3600, max_recording_seconds: 5 * 3600, max_file_size_bytes: 1024 * 1024 };
  const together: RunContract = { ...contract, steps_requiring_input: [step], transcription: { single_recording: true } as RunContract["transcription"] };

  await assert.rejects(
    submitRecording(store, recording.id, params({ contract: together }), {
      upload: async () => assert.fail("nothing is uploaded"),
      startRun: async () => assert.fail("no run"),
    }),
    /Inspelningen är längre än flödet tar emot \(5\u00a0h\)/,
  );
  assert.equal((await store.get(recording.id))?.state, "stopped", "kept on the device, as it was");

  // Without a speaker service the parts go as separate files: each is within its own limit.
  const apart: RunContract = { ...contract, steps_requiring_input: [step] };
  let sent = 0;
  await submitRecording(store, recording.id, params({ contract: apart }), {
    upload: async () => ({ id: `file-${(sent += 1)}` }),
    startRun: async () => queuedRun,
  });
  assert.equal(sent, 2);
});
