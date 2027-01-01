// Asqav Browser Capture unit tests with Chrome API fixtures

// Install Chrome fixtures before loading the worker module

const tabListeners = [];
const alarmListeners = [];
const createdAlarms = [];
const createdNotifications = [];
const onInstalledListeners = [];
const onStartupListeners = [];
const permissionsRequests = [];
global.chrome = {
  tabs: {
    onUpdated: {
      addListener: (fn) => tabListeners.push(fn),
    },
  },
  storage: {
    local: {
      _store: {},
      get: (keys) =>
        Promise.resolve(
          Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys]).map((k) => [
              k,
              global.chrome.storage.local._store[k],
            ]),
          ),
        ),
      set: (obj) => {
        Object.assign(global.chrome.storage.local._store, obj);
        return Promise.resolve();
      },
    },
    session: {
      _store: {},
      get: (keys) =>
        Promise.resolve(
          Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys]).map((k) => [
              k,
              global.chrome.storage.session._store[k],
            ]),
          ),
        ),
      set: (obj) => {
        Object.assign(global.chrome.storage.session._store, obj);
        return Promise.resolve();
      },
    },
    managed: {
      _store: {},
      get: (keys) =>
        Promise.resolve(
          Object.fromEntries(
            (Array.isArray(keys) ? keys : [keys]).map((k) => [
              k,
              global.chrome.storage.managed._store[k],
            ]),
          ),
        ),
    },
  },
  identity: {
    getProfileUserInfo: (cb) => cb({ email: "" }),
  },
  alarms: {
    create: (name, opts) => createdAlarms.push({ name, opts }),
    onAlarm: {
      addListener: (fn) => alarmListeners.push(fn),
    },
  },
  notifications: {
    create: (id, opts) => createdNotifications.push({ id, opts }),
  },
  runtime: {
    onInstalled: {
      addListener: (fn) => onInstalledListeners.push(fn),
    },
    onStartup: {
      addListener: (fn) => onStartupListeners.push(fn),
    },
  },
  permissions: {
    request: (perms, cb) => {
      permissionsRequests.push(perms);
      if (typeof cb === "function") cb(true);
    },
  },
};

// Use Node WebCrypto explicitly in the Jest environment

if (!global.crypto || !global.crypto.subtle) {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { webcrypto } = require("crypto");
  global.crypto = webcrypto;
}

const bg = require("../src/background.js");

function resetStores() {
  global.chrome.storage.local._store = {};
  global.chrome.storage.session._store = {};
  global.chrome.storage.managed._store = {};
  createdNotifications.length = 0;
  permissionsRequests.length = 0;
}

// AI domain matching

describe("isAiDomain", () => {
  test("matches chat.openai.com", () => {
    expect(bg.isAiDomain("https://chat.openai.com/c/abc123")).toBe(true);
  });

  test("matches claude.ai", () => {
    expect(bg.isAiDomain("https://claude.ai/chats/foo")).toBe(true);
  });

  test("matches github.com/copilot path-scoped", () => {
    expect(bg.isAiDomain("https://github.com/copilot")).toBe(true);
    expect(bg.isAiDomain("https://github.com/copilot/anything")).toBe(true);
  });

  test("does NOT match wikipedia.org", () => {
    expect(bg.isAiDomain("https://en.wikipedia.org/wiki/AI")).toBe(false);
  });

  test("does NOT match bare github.com without /copilot", () => {
    expect(bg.isAiDomain("https://github.com/anthropics/claude")).toBe(false);
  });

  test("does NOT match malformed URL", () => {
    expect(bg.isAiDomain("not a url")).toBe(false);
  });

  test("does NOT match names inherited from Object.prototype", () => {
    expect(bg.isAiDomain("https://constructor/copilot")).toBe(false);
    expect(bg.isAiDomain("https://hasownproperty/copilot")).toBe(false);
    expect(bg.isAiDomain("https://__proto__/copilot")).toBe(false);
  });
});

// Receipt request shape

describe("buildReceiptBody", () => {
  test("matches the cloud SignRequest field contract", async () => {
    const body = await bg.buildReceiptBody({
      domain: "chat.openai.com",
      tabSessionId: "tab:42",
      observedAt: "2026-05-24T12:00:00.000Z",
      userId: "alice@example.com",
    });
    // Required receipt fields
    expect(body).toHaveProperty("action_type", "llm:egress");
    expect(body).toHaveProperty("compliance_mode", true);
    expect(body).toHaveProperty("capture_topology", "browser_extension");
    expect(body).toHaveProperty("receipt_type", "protectmcp:observation");
    expect(body).toHaveProperty("hash");
    expect(body.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(body).toHaveProperty("payload_size");
    expect(typeof body.payload_size).toBe("number");
    expect(body.payload_size).toBeGreaterThan(0);
  });

  test("is deterministic for the same input (JCS guarantee)", async () => {
    const ctx = {
      domain: "claude.ai",
      tabSessionId: "tab:1",
      observedAt: "2026-05-24T00:00:00.000Z",
      userId: "bob@example.com",
    };
    const a = await bg.buildReceiptBody(ctx);
    const b = await bg.buildReceiptBody(ctx);
    expect(a.hash).toBe(b.hash);
    expect(a.payload_size).toBe(b.payload_size);
  });
});

// Receipt routing and skip results

describe("emitReceipt", () => {
  beforeEach(() => {
    resetStores();
    global.chrome.storage.session._store = {
      apiKey: "test-api-key",
    };
    global.chrome.storage.local._store = {
      agentId: "agent-abc",
    };
  });

  test("POSTs to the signer when URL is on the AI-domain list", async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200 });
    const res = await bg.emitReceipt(
      { url: "https://chat.openai.com/c/abc", tabId: 7 },
      { fetchImpl: fetchMock, now: () => "2026-05-24T00:00:00.000Z" },
    );
    expect(res.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.asqav.com/api/v1/agents/agent-abc/sign");
    expect(init.method).toBe("POST");
    expect(init.headers["X-API-Key"]).toBe("test-api-key");
    expect(init.headers["Content-Type"]).toBe("application/json");
    const parsed = JSON.parse(init.body);
    expect(parsed.action_type).toBe("llm:egress");
    expect(parsed.compliance_mode).toBe(true);
    expect(parsed.capture_topology).toBe("browser_extension");
    expect(parsed.receipt_type).toBe("protectmcp:observation");
    expect(parsed.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(typeof parsed.payload_size).toBe("number");
  });

  test("does NOT POST when URL is not on the AI-domain list", async () => {
    const fetchMock = jest.fn();
    const res = await bg.emitReceipt(
      { url: "https://en.wikipedia.org/wiki/AI", tabId: 9 },
      { fetchImpl: fetchMock },
    );
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe("not_ai_domain");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("does NOT POST when config is missing", async () => {
    resetStores();
    const fetchMock = jest.fn();
    const res = await bg.emitReceipt(
      { url: "https://chat.openai.com/c/abc", tabId: 1 },
      { fetchImpl: fetchMock },
    );
    expect(res.ok).toBe(false);
    expect(res.skipped).toBe("no_config");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// Navigation listener registration

describe("registerTabListener", () => {
  test("a registered listener exists from cold-start side effect", () => {
    expect(tabListeners.length).toBeGreaterThan(0);
  });
});

// Retry alarm and queue

describe("retry queue", () => {
  beforeEach(() => {
    resetStores();
    global.chrome.storage.session._store = { apiKey: "k" };
    global.chrome.storage.local._store = { agentId: "a" };
  });

  test("alarm is registered on cold start", () => {
    const names = createdAlarms.map((a) => a.name);
    expect(names).toContain(bg.RETRY_ALARM_NAME);
  });

  test("alarm listener is registered on cold start", () => {
    expect(alarmListeners.length).toBeGreaterThan(0);
  });

  test("non-2xx response queues the receipt", async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue({ ok: false, status: 503 });
    const res = await bg.emitReceipt(
      { url: "https://chat.openai.com/", tabId: 1 },
      { fetchImpl: fetchMock, nowMs: () => 1000 },
    );
    expect(res.ok).toBe(false);
    expect(res.queued).toBe(true);
    const pending = await bg.getPending();
    expect(pending.length).toBe(1);
    expect(pending[0].endpoint).toContain("/agents/a/sign");
    // Security: the queued entry must NOT carry the live API key
    expect(pending[0].apiKey).toBeUndefined();
  });

  test("retry path never writes the API key to storage.local", async () => {
    // A failed request queues its transport data without the key

    const SECRET = "test-secret-key-do-not-persist";
    global.chrome.storage.session._store = { apiKey: SECRET };
    global.chrome.storage.local._store = { agentId: "a" };
    const setSpy = jest.spyOn(global.chrome.storage.local, "set");
    const fetchMock = jest.fn().mockResolvedValue({ ok: false, status: 503 });
    const res = await bg.emitReceipt(
      { url: "https://chat.openai.com/", tabId: 1 },
      { fetchImpl: fetchMock, now: () => "2026-01-01T00:00:00.000Z" },
    );
    expect(res.queued).toBe(true);
    // The key must not appear in ANY storage.local.set payload
    expect(JSON.stringify(setSpy.mock.calls)).not.toContain(SECRET);
    // The queued entry carries transport fields only, no credential
    const pending = await bg.getPending();
    expect(pending.length).toBe(1);
    expect(pending[0].apiKey).toBeUndefined();
    expect(pending[0].endpoint).toContain("/agents/a/sign");
    expect(pending[0].body).toBeDefined();
    setSpy.mockRestore();
  });

  test("network throw also queues", async () => {
    const fetchMock = jest.fn().mockRejectedValue(new TypeError("offline"));
    const res = await bg.emitReceipt(
      { url: "https://chat.openai.com/", tabId: 2 },
      { fetchImpl: fetchMock, nowMs: () => 2000 },
    );
    expect(res.ok).toBe(false);
    expect(res.queued).toBe(true);
    const pending = await bg.getPending();
    expect(pending.length).toBe(1);
  });

  test("queue is FIFO-capped at PENDING_QUEUE_MAX and evicts to archive", async () => {
    // Silence the SOC-observability structured log during this assertion
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    // Pre-seed past the cap with synthetic entries
    const seed = [];
    for (let i = 0; i < bg.PENDING_QUEUE_MAX; i += 1) {
      seed.push({ endpoint: "x", apiKey: "k", body: { i }, enqueuedAt: "t" });
    }
    await bg.setPending(seed);
    await bg.enqueuePending({
      endpoint: "y",
      apiKey: "k",
      body: { i: "new" },
      enqueuedAt: "t",
    });
    const pending = await bg.getPending();
    expect(pending.length).toBe(bg.PENDING_QUEUE_MAX);
    // Oldest moved to archive, newest at tail
    expect(pending[0].body.i).toBe(1);
    expect(pending[pending.length - 1].body.i).toBe("new");
    // The evicted entry must not be silently lost
    const archive = await bg.getArchive();
    expect(archive.length).toBe(1);
    expect(archive[0].body.i).toBe(0);
    const metrics = await bg.getDropMetrics();
    expect(metrics.dropped).toBe(1);
    expect(metrics.archiveOverflow).toBe(0);
    errSpy.mockRestore();
  });

  test("archive overflow increments archiveOverflow counter and notifies", async () => {
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    // Fill queue to cap, then archive to cap, then enqueue once more
    const queueSeed = [];
    for (let i = 0; i < bg.PENDING_QUEUE_MAX; i += 1) {
      queueSeed.push({
        endpoint: "x",
        apiKey: "k",
        body: { i },
        enqueuedAt: "t",
      });
    }
    await bg.setPending(queueSeed);
    const archiveSeed = [];
    for (let i = 0; i < bg.PENDING_ARCHIVE_MAX; i += 1) {
      archiveSeed.push({
        endpoint: "x",
        apiKey: "k",
        body: { ai: i },
        enqueuedAt: "t",
      });
    }
    await global.chrome.storage.local.set({
      [bg.PENDING_ARCHIVE_KEY]: archiveSeed,
    });
    await bg.enqueuePending({
      endpoint: "y",
      apiKey: "k",
      body: { i: "new" },
      enqueuedAt: "t",
    });
    const metrics = await bg.getDropMetrics();
    expect(metrics.dropped).toBe(1);
    expect(metrics.archiveOverflow).toBe(1);
    expect(metrics.archiveSize).toBe(bg.PENDING_ARCHIVE_MAX);
    // A queue_overflow OR archive_overflow notification fired
    expect(createdNotifications.length).toBeGreaterThan(0);
    errSpy.mockRestore();
  });

  test("drainPending retries entries and clears on 2xx", async () => {
    await bg.setPending([
      { endpoint: "https://api.asqav.com/x", apiKey: "k", body: {} },
      { endpoint: "https://api.asqav.com/y", apiKey: "k", body: {} },
    ]);
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const result = await bg.drainPending({
      fetchImpl: fetchMock,
      nowMs: () => 3000,
    });
    expect(result.attempted).toBe(2);
    expect(result.succeeded).toBe(2);
    expect(result.remaining).toBe(0);
    expect(await bg.getPending()).toEqual([]);
  });

  test("drainPending drops queued entries with a non-https endpoint", async () => {
    await bg.setPending([
      { endpoint: "http://signer.example.com/agents", apiKey: "k", body: {} },
    ]);
    const fetchMock = jest.fn(async () => ({ ok: true, status: 200, json: async () => ({}) }));
    const result = await bg.drainPending({ fetchImpl: fetchMock });
    expect(result.succeeded).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await bg.getPending()).toEqual([]);
  });

  test("drainPending keeps failures and clears successes", async () => {
    await bg.setPending([
      { endpoint: "https://api.asqav.com/x", apiKey: "k", body: { i: 1 } },
      { endpoint: "https://api.asqav.com/y", apiKey: "k", body: { i: 2 } },
    ]);
    const fetchMock = jest
      .fn()
      .mockResolvedValueOnce({ ok: true, status: 200 })
      .mockResolvedValueOnce({ ok: false, status: 503 });
    const result = await bg.drainPending({
      fetchImpl: fetchMock,
      nowMs: () => 4000,
    });
    expect(result.attempted).toBe(2);
    expect(result.succeeded).toBe(1);
    expect(result.remaining).toBe(1);
    const remaining = await bg.getPending();
    expect(remaining.length).toBe(1);
    expect(remaining[0].body.i).toBe(2);
  });

  test("drainPending holds the queue when the session key is absent", async () => {
    // Hold the queue while session credentials are absent

    resetStores();
    global.chrome.storage.local._store = { agentId: "a" };
    await bg.setPending([
      { endpoint: "https://api.asqav.com/x", body: { i: 1 }, enqueuedAt: "t" },
    ]);
    const fetchMock = jest.fn();
    const result = await bg.drainPending({ fetchImpl: fetchMock });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.held).toBe(true);
    expect(result.remaining).toBe(1);
    const pending = await bg.getPending();
    expect(pending.length).toBe(1);
  });

  test("enqueue during an in-flight drain is not lost", async () => {
    await bg.setPending([
      { endpoint: "https://api.asqav.com/a", body: { i: "first" }, enqueuedAt: "t" },
    ]);
    let releaseFetch;
    let signalFetchStarted;
    const fetchStarted = new Promise((resolve) => {
      signalFetchStarted = resolve;
    });
    const fetchGate = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    const fetchMock = jest.fn(async () => {
      signalFetchStarted();
      await fetchGate;
      return { ok: false, status: 503 };
    });
    const drainPromise = bg.drainPending({ fetchImpl: fetchMock });
    await fetchStarted;
    const enqueuePromise = bg.enqueuePending({
      endpoint: "https://api.asqav.com/b",
      body: { i: "second" },
      enqueuedAt: "t",
    });
    releaseFetch();
    await drainPromise;
    await enqueuePromise;
    const pending = await bg.getPending();
    expect(pending.map((entry) => entry.body.i)).toEqual(["first", "second"]);
  });
});

// Notification throttling

describe("maybeNotify", () => {
  beforeEach(() => {
    resetStores();
  });

  test("fires once per error class within the throttle window", async () => {
    await bg.maybeNotify("server_5xx", "msg one", { nowMs: () => 1000 });
    await bg.maybeNotify("server_5xx", "msg two", { nowMs: () => 2000 });
    expect(createdNotifications.length).toBe(1);
  });

  test("re-fires after throttle window elapses", async () => {
    await bg.maybeNotify("server_5xx", "msg one", { nowMs: () => 1000 });
    await bg.maybeNotify("server_5xx", "msg two", {
      nowMs: () => 1000 + bg.NOTIFY_THROTTLE_MS + 1,
    });
    expect(createdNotifications.length).toBe(2);
  });

  test("different error classes do not share the throttle", async () => {
    await bg.maybeNotify("server_5xx", "a", { nowMs: () => 1000 });
    await bg.maybeNotify("network", "b", { nowMs: () => 1000 });
    expect(createdNotifications.length).toBe(2);
  });
});

// Session and local configuration

describe("loadConfig", () => {
  beforeEach(() => {
    resetStores();
  });

  test("reads apiKey from session and agentId from local", async () => {
    global.chrome.storage.session._store = { apiKey: "sess-key" };
    global.chrome.storage.local._store = { agentId: "agent-1" };
    const cfg = await bg.loadConfig();
    expect(cfg).toEqual({ apiKey: "sess-key", agentId: "agent-1" });
  });

  test("falls back to local apiKey when session has nothing", async () => {
    global.chrome.storage.local._store = {
      apiKey: "fallback-key",
      agentId: "agent-2",
    };
    const cfg = await bg.loadConfig();
    expect(cfg).toEqual({ apiKey: "fallback-key", agentId: "agent-2" });
  });

  test("returns null when agentId is missing", async () => {
    global.chrome.storage.session._store = { apiKey: "k" };
    const cfg = await bg.loadConfig();
    expect(cfg).toBeNull();
  });

  test("returns null when apiKey is missing", async () => {
    global.chrome.storage.local._store = { agentId: "agent" };
    const cfg = await bg.loadConfig();
    expect(cfg).toBeNull();
  });
});

// Error classification

describe("classifyError", () => {
  test("5xx status -> server_5xx", () => {
    expect(bg.classifyError(null, 503)).toBe("server_5xx");
  });
  test("4xx status -> client_4xx", () => {
    expect(bg.classifyError(null, 401)).toBe("client_4xx");
  });
  test("AbortError -> abort", () => {
    const err = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(bg.classifyError(err, undefined)).toBe("abort");
  });
  test("everything else -> network", () => {
    expect(bg.classifyError(new TypeError("offline"), undefined)).toBe(
      "network",
    );
  });
});

// Managed settings with Chrome API fixtures

describe("applyManagedPolicy", () => {
  beforeEach(() => {
    resetStores();
  });

  test("no-ops when mdmAutoEnable is absent", async () => {
    const result = await bg.applyManagedPolicy();
    expect(result.ran).toBe(false);
    expect(permissionsRequests.length).toBe(0);
  });

  test("no-ops when mdmAutoEnable is false", async () => {
    global.chrome.storage.managed._store = { mdmAutoEnable: false };
    const result = await bg.applyManagedPolicy();
    expect(result.ran).toBe(false);
  });

  test("seeds credentials without requesting permissions from the service worker when mdmAutoEnable is true", async () => {
    global.chrome.storage.managed._store = {
      mdmAutoEnable: true,
      mdmApiKey: "mdm-key-123",
      mdmApiEndpoint: "https://signer.private.example.com/api/v1/agents",
    };
    const result = await bg.applyManagedPolicy();
    expect(result.ran).toBe(true);
    expect(result.granted).toBe(false);
    expect(result.endpointOverridden).toBe(true);
    expect(result.hostsRequested).toBe(0);
    // Credentials seeded into session storage
    expect(global.chrome.storage.session._store.apiKey).toBe("mdm-key-123");
    // Persist the managed endpoint
    expect(global.chrome.storage.local._store.apiEndpoint).toBe(
      "https://signer.private.example.com/api/v1/agents",
    );
    // detectionEnabled flag toggled
    expect(global.chrome.storage.local._store.detectionEnabled).toBe(true);
    expect(permissionsRequests.length).toBe(0);
  });

  test("rejects a non-https mdmApiEndpoint", async () => {
    global.chrome.storage.managed._store = {
      mdmAutoEnable: true,
      mdmApiKey: "mdm-key-123",
      mdmApiEndpoint: "http://signer.private.example.com/api/v1/agents",
    };
    const result = await bg.applyManagedPolicy();
    expect(result.ran).toBe(true);
    expect(result.endpointOverridden).toBe(false);
    expect(
      global.chrome.storage.local._store.apiEndpoint,
    ).toBeUndefined();
    expect(global.chrome.storage.session._store.apiKey).toBe("mdm-key-123");
  });

  test("startup policy promise is awaited by config reads", async () => {
    expect(bg.managedPolicyReady).toBeInstanceOf(Promise);
    await expect(bg.managedPolicyReady).resolves.toBeDefined();
  });

  test("onInstalled listener returns the managed policy promise", async () => {
    global.chrome.storage.managed._store = {
      mdmAutoEnable: true,
      mdmApiKey: "listener-key",
    };
    const listener = onInstalledListeners[onInstalledListeners.length - 1];
    const pending = listener();
    expect(pending).toBeInstanceOf(Promise);
    const result = await pending;
    expect(result.ran).toBe(true);
    expect(global.chrome.storage.session._store.apiKey).toBe("listener-key");
    expect(permissionsRequests.length).toBe(0);
  });

  test("requests no hosts when managed hosts config is absent", async () => {
    global.chrome.storage.managed._store = {
      mdmAutoEnable: true,
      mdmApiKey: "k",
    };
    const result = await bg.applyManagedPolicy();
    expect(result.ran).toBe(true);
    expect(result.hostsRequested).toBe(0);
    expect(permissionsRequests.length).toBe(0);
  });

  test("runtime onInstalled and onStartup listeners are registered on cold start", () => {
    expect(onInstalledListeners.length).toBeGreaterThan(0);
    expect(onStartupListeners.length).toBeGreaterThan(0);
  });
});

// Endpoint validation and manifest permissions

describe("isHttpsEndpoint", () => {
  test("accepts absolute https URLs only", () => {
    expect(bg.isHttpsEndpoint("https://signer.example.com/agents")).toBe(true);
    expect(bg.isHttpsEndpoint("http://signer.example.com/agents")).toBe(false);
    expect(bg.isHttpsEndpoint("signer.example.com/agents")).toBe(false);
    expect(bg.isHttpsEndpoint("")).toBe(false);
    expect(bg.isHttpsEndpoint(undefined)).toBe(false);
  });
});

describe("manifest permissions", () => {
  test("declares the identity permission used by getProfileEmail", () => {
    const manifest = require("../manifest.json");
    expect(manifest.permissions).toContain("identity");
    expect(manifest.permissions).toContain("identity.email");
  });
});
