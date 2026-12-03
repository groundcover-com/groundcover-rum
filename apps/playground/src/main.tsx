import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App.tsx";
import { BrowserRouter, Routes, Route } from "react-router";

import groundcover from "@groundcover/browser";

// Named redactors selectable from the URL config (functions can't be JSON-
// serialized). `marker` overrides the `username` leaf so e2e can assert the
// per-field hook ran; every other field defers to the SDK default (undefined).
const REDACTORS: Record<string, (field: { key: string }) => unknown> = {
  marker: (field) => (field.key === "username" ? "CUSTOM_REDACTED" : undefined),
};

// Named beforeSend hooks selectable from the URL config, as REDACTORS are.
// `dropCrashes` lets e2e check that a crash beforeSend drops is never retried.
const BEFORE_SEND: Record<string, (event: { type: string; attributes?: Record<string, unknown> }) => boolean> = {
  dropCrashes: (event) => !(event.type === "exception" && event.attributes?.error_type === "PageCrash"),
};

const BASE_OPTIONS = {
  transport: { compression: false },
  debug: true,
  enabledEvents: [
    "dom", "exceptions", "logs", "pageload", "navigation", "performance", "replay", "network",
    "hangs", "crashes",
  ],
  sessionMaxDuration: 60_000,
};

// Default privacy config (used when no ?gcp= override is present). Privacy is
// ON by default (mask-sensitive); set explicitly to exercise custom extensions.
const DEFAULT_PRIVACY = {
  level: "mask-sensitive",
  sensitiveKeys: ["playground_secret"],
  maskSelectors: [".gc-mask"],
};

// Merge an override onto the base options the way the SDK itself does: nested
// option groups merge one level deep, so a partial override (e.g. only
// `transport.batchSize`) doesn't wipe sibling defaults like
// `transport.compression`. Top-level scalars/arrays replace wholesale.
const NESTED_OPTION_KEYS = ["transport", "privacy", "tracing", "replay", "errors"] as const;
function mergeOptions(
  base: Record<string, unknown>,
  override: Record<string, unknown>
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...base, ...override };
  for (const key of NESTED_OPTION_KEYS) {
    const inc = override[key];
    if (inc && typeof inc === "object" && !Array.isArray(inc)) {
      merged[key] = { ...(base[key] as object | undefined), ...(inc as object) };
    }
  }
  return merged;
}

// Specs that fake time with Playwright's page.clock (it sets window.__pwClock)
// aren't about hangs, and its fastForward moves Date.now() and
// performance.now() forward together, which the Safari and Firefox timer probe
// can't tell from a real hang. Under the fake clock the defaults leave `hangs`
// out; a spec can still list it in its own `enabledEvents`. The hang specs
// never install the clock.
function defaultOptions() {
  if (!("__pwClock" in window)) return BASE_OPTIONS;
  return { ...BASE_OPTIONS, enabledEvents: BASE_OPTIONS.enabledEvents.filter((name) => name !== "hangs") };
}

// E2E hook: `?gcp=<base64 JSON>` overrides the options so each spec can boot the
// SDK with a specific config. Shape:
//   { privacy?: {..., redactorName?: keyof REDACTORS}, beforeSendName?: keyof BEFORE_SEND,
//     errors?: {...}, hangThresholdMs?, enabledEvents?, sessionSampleRate?, ... }
// Without the param, the default config above is used (existing specs rely on it).
function buildOptions() {
  const base = defaultOptions();
  const raw = new URLSearchParams(window.location.search).get("gcp");
  if (!raw) return { ...base, privacy: DEFAULT_PRIVACY };
  try {
    const override = JSON.parse(atob(raw));
    if (override.privacy?.redactorName) {
      override.privacy.redact = REDACTORS[override.privacy.redactorName];
      delete override.privacy.redactorName;
    }
    if (override.beforeSendName) {
      override.beforeSend = BEFORE_SEND[override.beforeSendName];
      delete override.beforeSendName;
    }
    // Merge override onto the base; when it omits `privacy`, privacy defaults to
    // mask-sensitive via resolvePrivacy.
    return mergeOptions(base, override);
  } catch {
    return { ...base, privacy: DEFAULT_PRIVACY };
  }
}

// E2E hook: `?gcdsn=<url>` points the SDK at a collector stub the spec runs, so
// it can assert what actually arrives (e.g. after the page is left). Loopback
// only; anything else keeps the default.
function buildDsn(): string {
  const fallback = "http://localhost:3000";
  const raw = new URLSearchParams(window.location.search).get("gcdsn");
  if (!raw) return fallback;
  try {
    const url = new URL(raw);
    const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return loopback && url.protocol === "http:" ? url.origin : fallback;
  } catch {
    return fallback;
  }
}

groundcover.init({
  cluster: "playground",
  environment: "development",
  dsn: buildDsn(),
  appId: "playground",
  apiKey: "playground-key",
  releaseId: "v1.0.0-playground",
  options: buildOptions(),
});

// E2E hook: `?gcblock=<ms>` blocks the main thread right after init, before
// React renders: a freeze during load, which Long Animation Frames still sees
// through its buffered entries.
function blockDuringLoad(): void {
  const ms = Number(new URLSearchParams(window.location.search).get("gcblock"));
  if (!Number.isFinite(ms) || ms <= 0) return;
  const end = performance.now() + Math.min(ms, 30_000);
  while (performance.now() < end) {
    // busy
  }
}
blockDuringLoad();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <BrowserRouter>
      <Routes>
        <Route path="/" element={<App title="groundcover SDK Playground" />} />
        <Route path="/other-page" element={<App title="Another Page" />} />
        <Route path="/#/other-page" element={<App title="# Another Page" />} />
      </Routes>
    </BrowserRouter>
  </StrictMode>
);
