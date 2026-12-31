import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import * as Sentry from "@sentry/browser";
import { App } from "./App";
import { startSessionTracking } from "./analytics";
import { CampusCabinet, setActiveCabinet } from "./campusCabinet";
import { normalizeNullPayload, toReportableRejection, toReportableWindowError } from "./errorReporting";
import { eventHasOnlyThirdPartyFrames } from "./errorNoise";
import { scrubBreadcrumb, scrubEvent } from "./sentryScrub";
import { BEFORE_SEND_HOOK, analyticsAllowed, meetupSession, umamiBeforeSend, umamiScriptAttributes } from "./umamiScript";
import { untrackedLanding } from "./meetupCard";
import { takeParentLink } from "./kidAccount";
import "./global.css";

// Kid accounts: a parent's private link leaves the address bar before error
// reporting or analytics can see it, and nothing on their page is tracked.
const parentLink = takeParentLink();

/**
 * Browser error reporting to GlitchTip (project 6). The server has reported via
 * @sentry/node since 2026-07-26, but the client had none at all — so every
 * crash in this SPA was invisible, which is most of what players actually hit.
 *
 * Guarded on the build-time DSN: unset (local dev, or a build without the
 * VITE_SENTRY_DSN arg) means no init and no network calls.
 */
if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN,
    environment: import.meta.env.MODE,
    release: import.meta.env.VITE_SENTRY_RELEASE,
    sendDefaultPii: false,
    sampleRate: 1.0,
    // Navigation crumbs carry the pre-replaceState URL (`#handoff=`), and
    // fetch/xhr crumbs carry full URLs. Trim them before they are stored.
    beforeBreadcrumb: (crumb) => scrubBreadcrumb(crumb),
    // This game's transcripts are intimate parent/child roleplay. Never let a
    // crash report carry user identity or the conversation itself.
    beforeSend(event) {
      // MUL-13: drop content-blocker / extension noise at the source — an event
      // whose frames are ALL opaque or non-studio-origin cannot contain our bug.
      // Kept: ≥1 same-origin/studio frame, frame-less events, mixed stacks.
      if (eventHasOnlyThirdPartyFrames(event, location.origin)) return null;
      delete event.user;
      // No query/fragment (a #handoff= code), cookies, body or non-allowlisted
      // headers, on the request or on any breadcrumb URL.
      scrubEvent(event);
      // Drop benign network/abort noise — a dropped connection or a fetch/SSE
      // aborted on unmount is a browser network-layer failure ("Load failed",
      // "Failed to fetch", AbortError), NOT a code bug, and there's nothing the
      // app can do but retry. These were the bulk of this project's GlitchTip
      // volume. Filter in beforeSend (not ignoreErrors) because the handlers
      // below capture manually, which bypasses ignoreErrors.
      const msg =
        event.exception?.values?.[0]?.value ?? (typeof event.message === "string" ? event.message : "");
      if (/load failed|failed to fetch|networkerror|operation was aborted|aborterror/i.test(msg)) {
        return null;
      }
      // Drop host-app/webview bridge noise: neither `runtime.sendMessage`
      // (the Chrome extension messaging API) nor `postMessage`/`iabjs://`
      // (an Android in-app-browser JS bridge) appear anywhere in this app's
      // code — both are thrown by something injected around the page
      // (a browser extension, or the native shell embedding this site),
      // not by our own crash.
      if (/runtime\.sendMessage|extension context invalidated|iabjs:\/\/|invoking postmessage/i.test(msg)) {
        return null;
      }
      // Second half of the #149 guard: the SDK's BrowserApiErrors integration
      // forwards a `throw null` from a setTimeout/RAF callback verbatim, so
      // rewrite any null-payload exception into something that fingerprints.
      normalizeNullPayload(event);
      return event;
    },
  });
  // GitHub #149: these used to pass e.error/e.reason straight to
  // captureException, so a blocked-resource or null-rejection event shipped a
  // literal `error: null` with no fingerprint. Report through errorReporting.ts
  // guards: every report carries a real message, and zero-information
  // third-party noise (blocked <script>s, cross-origin "Script error.") is
  // dropped before it reaches GlitchTip.
  window.addEventListener("error", (e) => {
    const err = toReportableWindowError({
      error: e.error,
      message: e.message,
      filename: e.filename,
      lineno: e.lineno,
      colno: e.colno,
      isResourceLoad: e.target instanceof Element,
    });
    if (err) {
      Sentry.captureException(err);
    }
  });
  window.addEventListener("unhandledrejection", (e) => {
    Sentry.captureException(toReportableRejection(e.reason));
  });
}

// Global Privacy Control: no Umami at all (no script, no events). A session
// that began at a meetup card, the portal, the deck or the account page sends
// no referrer, and no payload carries a query (see umamiScript.ts).
const analyticsOn = !parentLink && analyticsAllowed(navigator as Navigator & { globalPrivacyControl?: unknown });
const fromMeetup = meetupSession(untrackedLanding(location.search), (() => { try { return window.sessionStorage; } catch { return undefined; } })());
if (import.meta.env.PROD && analyticsOn) {
  (window as unknown as Record<string, unknown>)[BEFORE_SEND_HOOK] = (type: string, payload: { url?: unknown; referrer?: unknown }) =>
    umamiBeforeSend(type, payload, { meetupSession: fromMeetup });
  // Host by domain, and never the query string (privacy review F5): see umamiScript.ts.
  const s = document.createElement("script");
  s.defer = true;
  for (const [name, value] of Object.entries(umamiScriptAttributes(location.hostname))) s.setAttribute(name, value);
  // A meetup card, the host portal or the deck: no pageview (see untrackedLanding).
  if (untrackedLanding(location.search)) s.setAttribute("data-auto-track", "false");
  document.head.appendChild(s);
}

// `return_visit` + the seven `session_milestone` beats. Safe to call before the
// Umami script has landed: analytics.ts queues until the global appears (which
// is the whole reason that queue exists — this script is inserted dynamically
// and so resolves well after first render).
if (analyticsOn && !untrackedLanding(location.search)) startSessionTracking();

// Web cabinets: inert unless framed with ?cabinet=campus (see campusCabinet.ts).
// The pass-exchange path comes from vite's configured base, never the URL.
const cabinet = new CampusCabinet({ win: window, base: import.meta.env.BASE_URL });
setActiveCabinet(cabinet);
cabinet.start();

function render(): void {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App parentLink={parentLink} />
    </StrictMode>
  );
}

// Local harness only (`npm run dev`): `?devmxid=@name:local` signs in through a
// fake Matrix client that a server with RI_DEV_FAKE_MATRIX=true accepts. The
// branch is compiled out of production builds, and the module with it.
if (import.meta.env.DEV) {
  void import("./devMatrixShim")
    .then((m) => m.installDevMatrixShim(window))
    .catch(() => {})
    .finally(render);
} else {
  render();
}
