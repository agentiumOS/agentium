import { describe, expect, it } from "vitest";
import { buildStealthContextOpts, buildStealthLaunchArgs, headedIdentity, screenFor } from "../stealth.js";

const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko)";

describe("headedIdentity", () => {
  it("takes Headless out of the user agent and keeps the browser's own client hints", () => {
    const hints = {
      architecture: "arm",
      bitness: "64",
      brands: [
        { brand: "Chromium", version: "158" },
        { brand: "Google Chrome", version: "158" },
      ],
      fullVersionList: [
        { brand: "Chromium", version: "158.0.8127.37" },
        { brand: "Google Chrome", version: "158.0.8127.37" },
      ],
      mobile: false,
      model: "",
      platform: "macOS",
      platformVersion: "27.0.0",
    };
    const identity = headedIdentity({ userAgent: `${MAC} HeadlessChrome/158.0.0.0 Safari/537.36`, hints });
    expect(identity?.userAgent).toBe(`${MAC} Chrome/158.0.0.0 Safari/537.36`);
    expect(identity?.metadata).toEqual(hints);
  });

  it("reduces the headless shell's full version and drops its HeadlessChrome brand", () => {
    const identity = headedIdentity({
      userAgent: `${MAC} HeadlessChrome/138.0.7204.23 Safari/537.36`,
      hints: {
        platform: "macOS",
        brands: [
          { brand: "Not)A;Brand", version: "8" },
          { brand: "Chromium", version: "138" },
          { brand: "HeadlessChrome", version: "138" },
        ],
        fullVersionList: [
          { brand: "Chromium", version: "138.0.7204.23" },
          { brand: "HeadlessChrome", version: "138.0.7204.23" },
        ],
      },
    });
    expect(identity?.userAgent).toBe(`${MAC} Chrome/138.0.0.0 Safari/537.36`);
    expect(identity?.metadata?.brands).toEqual([
      { brand: "Not)A;Brand", version: "8" },
      { brand: "Chromium", version: "138" },
    ]);
    expect(identity?.metadata?.fullVersionList).toEqual([{ brand: "Chromium", version: "138.0.7204.23" }]);
    expect(identity?.metadata?.platform).toBe("macOS");
  });

  it("returns null for a browser with a window: nothing to fix", () => {
    expect(
      headedIdentity({ userAgent: `${MAC} Chrome/158.0.0.0 Safari/537.36`, hints: { platform: "macOS" } }),
    ).toBeNull();
  });

  it("fixes the user agent alone when the browser has no client hints", () => {
    expect(headedIdentity({ userAgent: `${MAC} HeadlessChrome/100.0.0.0 Safari/537.36`, hints: null })).toEqual({
      userAgent: `${MAC} Chrome/100.0.0.0 Safari/537.36`,
    });
  });
});

describe("screenFor", () => {
  it("puts the default viewport on a 1920x1080 screen", () => {
    expect(screenFor({ width: 1280, height: 720 })).toEqual({ width: 1920, height: 1080 });
  });

  it("leaves room for the browser's own frame above the page", () => {
    // 1080 tall leaves no room on a 1080 screen.
    expect(screenFor({ width: 1920, height: 1080 })).toEqual({ width: 2560, height: 1440 });
  });

  it("falls back to the viewport when no common screen is large enough", () => {
    expect(screenFor({ width: 5000, height: 3000 })).toEqual({ width: 5000, height: 3000 });
  });
});

describe("buildStealthContextOpts", () => {
  it("leaves user agent, locale and timezone to the browser by default", () => {
    const opts = buildStealthContextOpts({}, { width: 1280, height: 720 });
    expect(opts.viewport).toEqual({ width: 1280, height: 720 });
    expect(opts.screen).toEqual({ width: 1920, height: 1080 });
    expect(opts).not.toHaveProperty("userAgent");
    expect(opts).not.toHaveProperty("locale");
    expect(opts).not.toHaveProperty("timezoneId");
  });

  it("passes through what the config names", () => {
    const opts = buildStealthContextOpts(
      {
        userAgent: "Custom/1.0",
        locale: "de-DE",
        timezone: "Europe/Berlin",
        screen: { width: 1440, height: 900 },
      },
      { width: 1280, height: 720 },
    );
    expect(opts).toMatchObject({
      userAgent: "Custom/1.0",
      locale: "de-DE",
      timezoneId: "Europe/Berlin",
      screen: { width: 1440, height: 900 },
    });
  });

  it("includes geolocation when provided", () => {
    const opts = buildStealthContextOpts(
      { geolocation: { latitude: 40.7, longitude: -74.0 } },
      { width: 1280, height: 720 },
    );
    expect(opts.geolocation).toEqual({ latitude: 40.7, longitude: -74.0 });
    expect(opts.permissions).toEqual(["geolocation"]);
  });
});

describe("buildStealthLaunchArgs", () => {
  it("returns args array with automation-disabled flag", () => {
    const { args } = buildStealthLaunchArgs({});
    expect(args).toContain("--disable-blink-features=AutomationControlled");
  });

  it("includes proxy when provided, and keeps WebRTC from going around it", () => {
    const { proxy, args } = buildStealthLaunchArgs({
      proxy: { server: "http://proxy:8080", username: "u", password: "p" },
    });
    expect(proxy).toEqual({
      server: "http://proxy:8080",
      username: "u",
      password: "p",
    });
    expect(args).toContain("--webrtc-ip-handling-policy=disable_non_proxied_udp");
  });

  it("returns undefined proxy when not provided, and leaves WebRTC alone", () => {
    const { proxy, args } = buildStealthLaunchArgs({});
    expect(proxy).toBeUndefined();
    expect(args.join(" ")).not.toContain("webrtc");
  });
});
