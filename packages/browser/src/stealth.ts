import type { StealthConfig } from "./types.js";

// Stealth here means: run a real browser and let it tell the truth, minus the
// few things that say "automated". Nothing is patched from page script. Bot
// detectors look for exactly those patches (own properties on `navigator`,
// functions that are no longer native, a user agent that disagrees with the
// client hints), so a patched value is a louder signal than the value it hides.

/** What the browser reports about itself with "Headless" taken out. Nothing else is changed. */
export interface BrowserIdentity {
  userAgent: string;
  /**
   * The browser's own client hints, in the shape of CDP's
   * `Emulation.UserAgentMetadata`. Absent when the browser has no
   * `navigator.userAgentData`.
   */
  metadata?: Record<string, unknown>;
}

/** Client hints a site can ask for beyond the default three. */
const HIGH_ENTROPY_HINTS = [
  "architecture",
  "bitness",
  "formFactors",
  "fullVersionList",
  "model",
  "platformVersion",
  "wow64",
];

/** Page script that reads the user agent and client hints. The hints need a secure context. */
export const READ_IDENTITY = `(async () => ({
  userAgent: navigator.userAgent,
  hints: navigator.userAgentData
    ? await navigator.userAgentData.getHighEntropyValues(${JSON.stringify(HIGH_ENTROPY_HINTS)})
    : null,
}))()`;

/**
 * The identity the same browser would report with a window. Returns null
 * when the user agent does not say "Headless", so there is nothing to fix.
 */
export function headedIdentity(reported: {
  userAgent: string;
  hints: Record<string, unknown> | null;
}): BrowserIdentity | null {
  if (!reported.userAgent.includes("HeadlessChrome")) return null;
  // Chrome reports only its major version; the headless shell reports all four parts.
  const userAgent = reported.userAgent.replace(/HeadlessChrome\/(\d+)[\d.]*/, "Chrome/$1.0.0.0");
  if (!reported.hints) return { userAgent };
  // The headless shell also lists itself as a brand; Chromium with a window does not.
  const withoutHeadless = (brands: unknown) =>
    Array.isArray(brands) ? brands.filter((entry) => !/headless/i.test(String(entry?.brand))) : brands;
  return {
    userAgent,
    metadata: {
      ...reported.hints,
      brands: withoutHeadless(reported.hints.brands),
      fullVersionList: withoutHeadless(reported.hints.fullVersionList),
    },
  };
}

const DESKTOP_SCREENS = [
  { width: 1920, height: 1080 },
  { width: 2560, height: 1440 },
  { width: 3840, height: 2160 },
];

/** Height of the tab strip and toolbar a browser window puts above the page. */
const WINDOW_FRAME_PX = 120;

/**
 * A common desktop screen the viewport fits on with room for the browser's
 * own frame. Playwright otherwise reports a screen exactly the size of the
 * viewport, which no desktop has.
 */
export function screenFor(viewport: { width: number; height: number }): { width: number; height: number } {
  const fits = DESKTOP_SCREENS.find(
    (screen) => viewport.width <= screen.width && viewport.height + WINDOW_FRAME_PX <= screen.height,
  );
  return fits ?? viewport;
}

/**
 * Build Playwright context options from a StealthConfig. Locale, timezone
 * and user agent are left to the browser unless the config names them.
 */
export function buildStealthContextOpts(
  config: StealthConfig,
  viewport: { width: number; height: number },
): Record<string, unknown> {
  const opts: Record<string, unknown> = {
    viewport,
    screen: config.screen ?? screenFor(viewport),
    colorScheme: "light" as const,
    // Default to 1 — matches the most common real-user setup and avoids
    // visual zoom/stretch in headed mode on non-Retina displays (the host
    // OS would downsample a 2× rendered surface). Users on Retina-only
    // deployments can opt back into DPR=2 for sharper screenshots.
    deviceScaleFactor: config.deviceScaleFactor ?? 1,
    hasTouch: false,
    javaScriptEnabled: true,
    ignoreHTTPSErrors: config.ignoreHTTPSErrors ?? false,
  };

  if (config.userAgent) opts.userAgent = config.userAgent;
  if (config.locale) opts.locale = config.locale;
  if (config.timezone) opts.timezoneId = config.timezone;

  if (config.geolocation) {
    opts.geolocation = config.geolocation;
    opts.permissions = ["geolocation"];
  }

  return opts;
}

/**
 * Build Playwright launch options for stealth.
 */
export function buildStealthLaunchArgs(config: StealthConfig): {
  args: string[];
  proxy?: { server: string; username?: string; password?: string };
} {
  const args = [
    // Makes `navigator.webdriver` false, as in a browser nobody is driving.
    "--disable-blink-features=AutomationControlled",
    "--disable-infobars",
    "--disable-dev-shm-usage",
    "--no-first-run",
    "--no-default-browser-check",
  ];

  const proxy = config.proxy
    ? { server: config.proxy.server, username: config.proxy.username, password: config.proxy.password }
    : undefined;

  // WebRTC opens UDP sockets that bypass an HTTP proxy and expose the machine's own address.
  if (proxy) args.push("--webrtc-ip-handling-policy=disable_non_proxied_udp");

  return { args, proxy };
}
