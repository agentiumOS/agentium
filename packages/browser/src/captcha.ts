import { isBlockedPageUrl, isBotChallengeText } from "./action-space.js";

export type CaptchaKind = "recaptcha" | "hcaptcha" | "turnstile" | "cloudflare_wall" | "bot_wall" | "none";

export type CaptchaSolveStatus = "solved" | "stuck" | "wall" | "none";

export interface CaptchaSignals {
  url: string;
  text: string;
  frameUrls: string[];
}

/** Playwright surface the in-page solver needs. BrowserProvider implements this. */
export interface CaptchaPage {
  captchaSignals(): Promise<CaptchaSignals>;
  clickInFrame(urlMatch: RegExp, selector: string): Promise<boolean>;
  clickFrameGridCell(urlMatch: RegExp, index: number): Promise<boolean>;
  screenshotFrame(urlMatch: RegExp): Promise<Buffer | null>;
}

const RECAPTCHA_FRAME = /recaptcha|google\.com\/recaptcha/i;
const HCAPTCHA_FRAME = /hcaptcha\.com|hcaptcha/i;
const TURNSTILE_FRAME = /challenges\.cloudflare\.com\/turnstile|turnstile/i;
const CLOUDFLARE_WALL = /cf-browser-verification|cdn-cgi\/challenge|just a moment/i;

export const CHECKBOX_SELECTORS = [
  "#recaptcha-anchor",
  ".recaptcha-checkbox-border",
  ".recaptcha-checkbox",
  "#checkbox",
  "[role='checkbox']",
  "input[type='checkbox']",
];

export const SUBMIT_SELECTORS = ["#recaptcha-verify-button", ".button-submit", ".hcaptcha-button", "[id*='verify']"];

export const GRID_TILE_SELECTORS = [
  ".rc-image-tile-wrapper",
  ".rc-imageselect-tile",
  "td.rc-imageselect-tile",
  ".task-image",
  ".image-wrapper",
];

export function isSolvableCaptcha(kind: CaptchaKind): boolean {
  return kind === "recaptcha" || kind === "hcaptcha";
}

export function captchaFramePattern(kind: CaptchaKind): RegExp | null {
  if (kind === "recaptcha") return RECAPTCHA_FRAME;
  if (kind === "hcaptcha") return HCAPTCHA_FRAME;
  if (kind === "turnstile") return TURNSTILE_FRAME;
  return null;
}

export function classifyCaptcha(signals: CaptchaSignals): CaptchaKind {
  const blob = `${signals.url}\n${signals.frameUrls.join("\n")}\n${signals.text}`;
  if (signals.frameUrls.some((u) => RECAPTCHA_FRAME.test(u)) || /google\.com\/recaptcha|g-recaptcha/i.test(blob)) {
    return "recaptcha";
  }
  if (signals.frameUrls.some((u) => HCAPTCHA_FRAME.test(u)) || /\bhcaptcha\b/i.test(blob)) {
    return "hcaptcha";
  }
  if (signals.frameUrls.some((u) => TURNSTILE_FRAME.test(u))) return "turnstile";
  if (CLOUDFLARE_WALL.test(blob) || /challenges\.cloudflare\.com/i.test(blob)) return "cloudflare_wall";
  if (isBlockedPageUrl(signals.url) || isBotChallengeText(signals.text)) return "bot_wall";
  if (/are you a robot|verify you are human|i.?m not a robot|select all (squares|images)/i.test(signals.text)) {
    return "bot_wall";
  }
  return "none";
}

export function parseGridAnswer(raw: string): { cells: number[]; submit: boolean; done: boolean } {
  const json = extractJson(raw);
  const cells = Array.isArray(json?.cells)
    ? (json!.cells as unknown[]).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
    : [];
  const done = json?.done === true || json?.cleared === true;
  const submit = json?.submit !== false;
  return { cells, submit, done };
}

/**
 * Click the widget in-page. The task planner must not run while this is working.
 */
export async function solveCaptchaInPage(opts: {
  page: CaptchaPage;
  askGrid: (screenshot: Buffer) => Promise<string>;
  timeoutMs: number;
  signal?: AbortSignal;
  sleep: (ms: number) => Promise<void>;
  onKind?: (kind: CaptchaKind) => void;
}): Promise<CaptchaSolveStatus> {
  const deadline = Date.now() + Math.max(1, opts.timeoutMs);
  let sawSolvable = false;

  while (Date.now() < deadline) {
    opts.signal?.throwIfAborted();
    const kind = classifyCaptcha(await opts.page.captchaSignals());
    opts.onKind?.(kind);

    if (kind === "none") return sawSolvable ? "solved" : "none";
    if (kind === "cloudflare_wall" || kind === "bot_wall") return sawSolvable ? "stuck" : "wall";

    sawSolvable = isSolvableCaptcha(kind) || kind === "turnstile";
    const pattern = captchaFramePattern(kind);
    if (!pattern) {
      await opts.sleep(1_500);
      continue;
    }

    let clicked = false;
    for (const selector of CHECKBOX_SELECTORS) {
      if (await opts.page.clickInFrame(pattern, selector)) {
        clicked = true;
        break;
      }
    }

    await opts.sleep(clicked ? 2_000 : 800);
    opts.signal?.throwIfAborted();

    const afterClick = classifyCaptcha(await opts.page.captchaSignals());
    if (afterClick === "none") return "solved";
    if (!isSolvableCaptcha(afterClick) && afterClick !== "turnstile") {
      await opts.sleep(1_500);
      continue;
    }

    const shot = await opts.page.screenshotFrame(pattern);
    if (shot && shot.length > 0) {
      const answer = parseGridAnswer(await opts.askGrid(shot));
      if (answer.done) {
        await opts.sleep(1_000);
        continue;
      }
      for (const cell of answer.cells) {
        opts.signal?.throwIfAborted();
        await opts.page.clickFrameGridCell(pattern, cell);
        await opts.sleep(250);
      }
      if (answer.submit || answer.cells.length > 0) {
        for (const selector of SUBMIT_SELECTORS) {
          if (await opts.page.clickInFrame(pattern, selector)) break;
        }
      }
    }

    await opts.sleep(1_500);
  }

  const last = classifyCaptcha(await opts.page.captchaSignals());
  if (last === "none") return "solved";
  if (last === "cloudflare_wall" || last === "bot_wall") return sawSolvable ? "stuck" : "wall";
  return "stuck";
}

function extractJson(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced?.[1]?.trim() ?? trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(body.slice(start, end + 1));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
