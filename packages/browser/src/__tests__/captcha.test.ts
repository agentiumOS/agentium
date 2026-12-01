import { describe, expect, it, vi } from "vitest";
import {
  type CaptchaKind,
  type CaptchaPage,
  classifyCaptcha,
  isSolvableCaptcha,
  parseGridAnswer,
  solveCaptchaInPage,
} from "../captcha.js";

describe("classifyCaptcha", () => {
  it("reads recaptcha and hcaptcha from iframe hosts", () => {
    expect(
      classifyCaptcha({
        url: "https://shop.example/checkout",
        text: "Pay now",
        frameUrls: ["https://www.google.com/recaptcha/api2/anchor"],
      }),
    ).toBe("recaptcha");
    expect(
      classifyCaptcha({
        url: "https://shop.example/checkout",
        text: "",
        frameUrls: ["https://newassets.hcaptcha.com/captcha/v1/x/static"],
      }),
    ).toBe("hcaptcha");
  });

  it("classifies turnstile, cloudflare walls, and DDG bot pages", () => {
    expect(
      classifyCaptcha({
        url: "https://example.com",
        text: "",
        frameUrls: ["https://challenges.cloudflare.com/turnstile/v0/b/x/api.js"],
      }),
    ).toBe("turnstile");
    expect(
      classifyCaptcha({
        url: "https://example.com/cdn-cgi/challenge-platform/",
        text: "Just a moment",
        frameUrls: [],
      }),
    ).toBe("cloudflare_wall");
    expect(
      classifyCaptcha({
        url: "https://duckduckgo.com/static-pages/home-error/418.html?bno=1",
        text: "Unfortunately, bots use DuckDuckGo too.",
        frameUrls: [],
      }),
    ).toBe("bot_wall");
    expect(classifyCaptcha({ url: "https://example.com", text: "Hello", frameUrls: [] })).toBe("none");
    // An OAuth login page: `code_challenge` in the query string is not a challenge page.
    expect(
      classifyCaptcha({
        url: "https://auth.example.com/as/authorization.oauth2?client_id=web&code_challenge=abc&code_challenge_method=S256",
        text: "Welcome Email Password Forgotten Password? Log in",
        frameUrls: [],
      }),
    ).toBe("none");
  });

  it("marks recaptcha and hcaptcha as solvable", () => {
    expect(isSolvableCaptcha("recaptcha")).toBe(true);
    expect(isSolvableCaptcha("hcaptcha")).toBe(true);
    expect(isSolvableCaptcha("turnstile")).toBe(false);
    expect(isSolvableCaptcha("cloudflare_wall")).toBe(false);
  });
});

describe("parseGridAnswer", () => {
  it("reads cells from JSON, fences, and done", () => {
    expect(parseGridAnswer('{"cells":[0,3,4],"submit":true}')).toEqual({
      cells: [0, 3, 4],
      submit: true,
      done: false,
    });
    expect(parseGridAnswer('Sure\n```json\n{"cells":[1],"submit":false}\n```')).toEqual({
      cells: [1],
      submit: false,
      done: false,
    });
    expect(parseGridAnswer('{"cells":[],"done":true}')).toEqual({ cells: [], submit: true, done: true });
    expect(parseGridAnswer("no json")).toEqual({ cells: [], submit: true, done: false });
  });
});

function mockPage(kind: CaptchaKind | CaptchaKind[]): CaptchaPage & {
  kinds: CaptchaKind[];
  clicks: string[];
  cells: number[];
} {
  const kinds = Array.isArray(kind) ? [...kind] : [kind];
  const clicks: string[] = [];
  const cells: number[] = [];
  return {
    kinds,
    clicks,
    cells,
    async captchaSignals() {
      const current = kinds[0] ?? "none";
      if (current === "recaptcha") {
        return { url: "https://example.com", text: "", frameUrls: ["https://www.google.com/recaptcha/api2/bframe"] };
      }
      if (current === "hcaptcha") {
        return { url: "https://example.com", text: "", frameUrls: ["https://hcaptcha.com/captcha"] };
      }
      if (current === "cloudflare_wall") {
        return { url: "https://example.com/cdn-cgi/challenge-platform/", text: "Just a moment", frameUrls: [] };
      }
      return { url: "https://example.com", text: "", frameUrls: [] };
    },
    async clickInFrame(_urlMatch: RegExp, selector: string) {
      clicks.push(selector);
      const hit = selector === "#recaptcha-anchor" || selector === "#recaptcha-verify-button";
      if (hit && kinds.length > 1) kinds.shift();
      return hit;
    },
    async clickFrameGridCell(_urlMatch: RegExp, index: number) {
      cells.push(index);
      return true;
    },
    async screenshotFrame() {
      return Buffer.from("png");
    },
  };
}

describe("solveCaptchaInPage", () => {
  it("clicks the checkbox and returns solved when the widget disappears", async () => {
    const page = mockPage(["recaptcha", "none"]);
    const askGrid = vi.fn(async () => '{"cells":[],"done":true}');
    const status = await solveCaptchaInPage({
      page,
      askGrid,
      timeoutMs: 50,
      sleep: async () => {},
    });
    expect(status).toBe("solved");
    expect(page.clicks[0]).toBe("#recaptcha-anchor");
    expect(askGrid).not.toHaveBeenCalled();
  });

  it("clicks vision-chosen tiles then submit", async () => {
    const page = mockPage(["recaptcha", "recaptcha", "none"]);
    const askGrid = vi.fn(async () => '{"cells":[0,3],"submit":true}');
    const status = await solveCaptchaInPage({
      page,
      askGrid,
      timeoutMs: 200,
      sleep: async () => {},
    });
    expect(status).toBe("solved");
    expect(page.cells).toEqual([0, 3]);
    expect(page.clicks).toContain("#recaptcha-verify-button");
    expect(askGrid).toHaveBeenCalled();
  });

  it("does not treat a cloudflare wall as a widget to click", async () => {
    const page = mockPage("cloudflare_wall");
    const status = await solveCaptchaInPage({
      page,
      askGrid: async () => '{"cells":[0]}',
      timeoutMs: 20,
      sleep: async () => {},
    });
    expect(status).toBe("wall");
    expect(page.clicks).toEqual([]);
  });

  it("returns stuck when the widget never clears", async () => {
    const page = mockPage("recaptcha");
    const status = await solveCaptchaInPage({
      page,
      askGrid: async () => '{"cells":[]}',
      timeoutMs: 5,
      sleep: async () => {},
    });
    expect(status).toBe("stuck");
  });
});
