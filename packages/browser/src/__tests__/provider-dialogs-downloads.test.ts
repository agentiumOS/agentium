import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserProvider, CDP_RESULT_LIMIT } from "../browser-provider.js";

// The real BrowserProvider with a hand-built page and context in place of
// Playwright. Covers the bookkeeping Playwright cannot do for us: the dialog
// queue, download naming, the CDP result cap, and frame lookup.

type Internals = {
  page: unknown;
  context: unknown;
  _dialogPolicy: "ask" | "accept" | "dismiss";
  _downloadDir: string;
  onDialog(dialog: unknown): void;
  onDownload(download: unknown): void;
  watchContext(): void;
};

function fakeDialog(type: string, message: string) {
  return {
    type: () => type,
    message: () => message,
    accept: vi.fn(async (_text?: string) => {}),
    dismiss: vi.fn(async () => {}),
  };
}

function setup(cdp: (method: string, params: unknown) => unknown = () => ({})) {
  const provider = new BrowserProvider();
  const internals = provider as unknown as Internals;
  const send = vi.fn(async (method: string, params: unknown) => cdp(method, params));
  const mouse = { click: vi.fn(async (_x: number, _y: number) => {}) };
  const frames = [
    { url: () => "https://shop.example/checkout", evaluate: vi.fn(async () => "main") },
    { url: () => "about:blank", evaluate: vi.fn(async () => "blank") },
    { url: () => "https://pay.example/card?session=1", evaluate: vi.fn(async () => "card frame") },
  ];
  internals.page = {
    url: () => "https://shop.example/checkout",
    frames: () => frames,
    evaluate: frames[0].evaluate,
    screenshot: vi.fn(async () => Buffer.from("png")),
    mouse,
  };
  internals.context = { newCDPSession: async () => ({ send, detach: async () => {} }) };
  return { provider, internals, send, mouse, frames };
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "browser-provider-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("dialog queue", () => {
  it("holds a dialog open until it is answered, oldest first", async () => {
    const { provider, internals } = setup();
    const first = fakeDialog("confirm", "Delete?");
    const second = fakeDialog("prompt", "Your name?");
    internals.onDialog(first);
    internals.onDialog(second);

    expect(provider.pendingDialog()).toEqual({ type: "confirm", message: "Delete?" });
    expect(first.accept).not.toHaveBeenCalled();
    expect(first.dismiss).not.toHaveBeenCalled();

    expect(await provider.answerDialog(false)).toEqual({ type: "confirm", message: "Delete?" });
    expect(first.dismiss).toHaveBeenCalledTimes(1);
    expect(await provider.answerDialog(true, "Ada")).toEqual({ type: "prompt", message: "Your name?" });
    expect(second.accept).toHaveBeenCalledWith("Ada");
    expect(provider.pendingDialog()).toBeNull();
    expect(await provider.answerDialog(true)).toBeNull();
  });

  it("fails page reads at once while a dialog is open", async () => {
    const { provider, internals } = setup();
    internals.onDialog(fakeDialog("alert", "Session expired"));
    await expect(provider.screenshot()).rejects.toThrow('A alert dialog is open ("Session expired")');
    await expect(provider.click(1, 1)).rejects.toThrow(/dialog is open/);
    // The URL is still readable: it never touches the page.
    expect(provider.currentUrl()).toBe("https://shop.example/checkout");
    await provider.dismissDialogs();
    await expect(provider.screenshot()).resolves.toBeInstanceOf(Buffer);
  });

  it.each([
    ["accept", "accept"],
    ["dismiss", "dismiss"],
  ] as const)("answers at once under the %s policy and leaves a notice", (policy, called) => {
    const { provider, internals } = setup();
    internals._dialogPolicy = policy;
    const dialog = fakeDialog("confirm", "Leave page?");
    internals.onDialog(dialog);
    expect(dialog[called]).toHaveBeenCalledTimes(1);
    expect(provider.pendingDialog()).toBeNull();
    expect(provider.takeNotices()).toEqual([
      `A confirm dialog said "Leave page?" and was ${policy === "accept" ? "accepted" : "dismissed"} automatically`,
    ]);
    expect(provider.takeNotices()).toEqual([]);
  });

  it("always accepts beforeunload so navigation cannot hang", () => {
    const { provider, internals } = setup();
    const dialog = fakeDialog("beforeunload", "");
    internals.onDialog(dialog);
    expect(dialog.accept).toHaveBeenCalledTimes(1);
    expect(provider.pendingDialog()).toBeNull();
    expect(provider.takeNotices()).toEqual([]);
  });
});

describe("untilDialog", () => {
  it("returns the work's value when no dialog opens", async () => {
    const { provider } = setup();
    expect(await provider.untilDialog(Promise.resolve(42))).toEqual({ value: 42 });
  });

  it("passes the work's failure through", async () => {
    const { provider } = setup();
    await expect(provider.untilDialog(Promise.reject(new Error("locator timeout")))).rejects.toThrow("locator timeout");
  });

  it("stops waiting when a dialog opens, and settles once the frozen work ends", async () => {
    const { provider, internals } = setup();
    let finish: (value: string) => void = () => {};
    const click = new Promise<string>((resolve) => {
      finish = resolve;
    });
    const waiting = provider.untilDialog(click);
    internals.onDialog(fakeDialog("confirm", "Pay now?"));
    const outcome = await waiting;
    if (!("dialog" in outcome)) throw new Error("expected the dialog to win");
    expect(outcome.dialog).toEqual({ type: "confirm", message: "Pay now?" });

    let settled = false;
    void outcome.settled.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await provider.answerDialog(true);
    finish("clicked");
    await outcome.settled;
  });

  it("swallows a frozen action that later times out", async () => {
    const { provider, internals } = setup();
    let fail: (error: Error) => void = () => {};
    const click = new Promise<void>((_resolve, reject) => {
      fail = reject;
    });
    const waiting = provider.untilDialog(click);
    internals.onDialog(fakeDialog("alert", "Hi"));
    const outcome = await waiting;
    if (!("dialog" in outcome)) throw new Error("expected the dialog to win");
    fail(new Error("Timeout 5000ms exceeded"));
    await expect(outcome.settled).resolves.toBeUndefined();
  });

  it("reports a dialog that was already open", async () => {
    const { provider, internals } = setup();
    internals.onDialog(fakeDialog("alert", "Already here"));
    const outcome = await provider.untilDialog(new Promise<void>(() => {}));
    expect(outcome).toMatchObject({ dialog: { message: "Already here" } });
  });
});

describe("downloads", () => {
  function fakeDownload(suggested: string, body: string) {
    return {
      suggestedFilename: () => suggested,
      saveAs: async (path: string) => writeFileSync(path, body),
    };
  }

  it("saves into downloadDir and reports name, path and size", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = join(dir, "downloads");
    internals.onDownload(fakeDownload("report.csv", "a,b\n1,2\n"));
    const downloads = await provider.takeDownloads(30_000, 0);
    expect(downloads).toEqual([{ name: "report.csv", path: join(dir, "downloads", "report.csv"), bytes: 8 }]);
    expect(readFileSync(downloads[0].path, "utf8")).toBe("a,b\n1,2\n");
    expect(provider.takeNotices()[0]).toContain('Downloaded "report.csv" (8 bytes)');
    // Handed over once.
    expect(await provider.takeDownloads(30_000, 0)).toEqual([]);
  });

  it("keeps a site-chosen name inside downloadDir", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = join(dir, "downloads");
    internals.onDownload(fakeDownload("../../escape.txt", "x"));
    const [download] = await provider.takeDownloads(30_000, 0);
    expect(dirname(download.path)).toBe(join(dir, "downloads"));
    expect(existsSync(join(dir, "escape.txt"))).toBe(false);
  });

  it("does not overwrite a file with the same name", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = dir;
    internals.onDownload(fakeDownload("invoice.pdf", "first"));
    internals.onDownload(fakeDownload("invoice.pdf", "second"));
    const downloads = await provider.takeDownloads(30_000, 0);
    expect(downloads.map((d) => d.path).sort()).toEqual([join(dir, "invoice (1).pdf"), join(dir, "invoice.pdf")]);
    expect(downloads.map((d) => readFileSync(d.path, "utf8")).sort()).toEqual(["first", "second"]);
  });

  it("reports a failed download as a notice, not a file", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = dir;
    internals.onDownload({
      suggestedFilename: () => "big.zip",
      saveAs: async () => {
        throw new Error("download canceled");
      },
    });
    expect(await provider.takeDownloads(30_000, 0)).toEqual([]);
    expect(provider.takeNotices()).toEqual(["A download failed: download canceled"]);
  });

  it("stops waiting for a slow download after waitMs", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = dir;
    internals.onDownload({ suggestedFilename: () => "slow.iso", saveAs: () => new Promise(() => {}) });
    expect(await provider.takeDownloads(10)).toEqual([]);
  });

  it("catches a download the browser announces just after the click returned", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = dir;
    setTimeout(() => internals.onDownload(fakeDownload("late.csv", "x")), 60);
    const downloads = await provider.takeDownloads();
    expect(downloads.map((d) => d.name)).toEqual(["late.csv"]);
  });

  it("waits for a navigation that has not answered yet, since it may be a download", async () => {
    const { provider, internals } = setup();
    internals._downloadDir = dir;
    const context = Object.assign(new EventEmitter(), { pages: () => [] });
    internals.context = context;
    internals.watchContext();
    const slowReport = { isNavigationRequest: () => true };
    context.emit("request", slowReport);
    context.emit("request", { isNavigationRequest: () => false });
    // Headers arrive long after the settle window; the download follows them.
    setTimeout(() => {
      context.emit("requestfailed", slowReport);
      internals.onDownload(fakeDownload("report.csv", "x"));
    }, 150);
    const downloads = await provider.takeDownloads(30_000, 50);
    expect(downloads.map((d) => d.name)).toEqual(["report.csv"]);
  });

  it("stops tracking a navigation once its response arrives", async () => {
    const { provider, internals } = setup();
    const context = Object.assign(new EventEmitter(), { pages: () => [] });
    internals.context = context;
    internals.watchContext();
    const request = { isNavigationRequest: () => true };
    context.emit("request", request);
    context.emit("response", { request: () => request });
    const started = Date.now();
    expect(await provider.takeDownloads(30_000, 0)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("cdp", () => {
  it("sends one command and returns its JSON", async () => {
    const { provider, send } = setup(() => ({ result: { value: "https://shop.example/checkout" } }));
    const out = await provider.cdp("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    expect(send).toHaveBeenCalledWith("Runtime.evaluate", { expression: "location.href", returnByValue: true });
    expect(out).toBe('{"result":{"value":"https://shop.example/checkout"}}');
  });

  it("cuts a large result at the limit and says how large it was", async () => {
    const { provider } = setup(() => ({ html: "x".repeat(50_000) }));
    const out = await provider.cdp("DOM.getOuterHTML");
    expect(out.length).toBeLessThan(CDP_RESULT_LIMIT + 100);
    expect(out).toMatch(/…\[cut: 50011 characters in full\. Ask for less\.\]$/);
  });

  it("rejects anything that is not a Domain.method name", async () => {
    const { provider, send } = setup();
    await expect(provider.cdp("Runtime.evaluate; Browser.close")).rejects.toThrow(/not a Domain\.method name/);
    expect(send).not.toHaveBeenCalled();
  });

  it("reports a protocol error in one line", async () => {
    const { provider } = setup(() => {
      throw new Error("Protocol error (Foo.bar): 'Foo.bar' wasn't found\n    at stack");
    });
    await expect(provider.cdp("Foo.bar")).rejects.toThrow(
      "cdp Foo.bar failed: Protocol error (Foo.bar): 'Foo.bar' wasn't found",
    );
  });
});

describe("evaluate with frameUrl", () => {
  it("runs in the frame whose URL contains the string", async () => {
    const { provider, frames } = setup();
    expect(await provider.evaluate("return 1", "pay.example")).toBe("card frame");
    expect(frames[2].evaluate).toHaveBeenCalledTimes(1);
    expect(frames[0].evaluate).not.toHaveBeenCalled();
  });

  it("runs in the main frame without frameUrl", async () => {
    const { provider, frames } = setup();
    expect(await provider.evaluate("return 1")).toBe("main");
    expect(frames[2].evaluate).not.toHaveBeenCalled();
  });

  it("names the frames it does have when none matches", async () => {
    const { provider } = setup();
    await expect(provider.evaluate("return 1", "stripe.com")).rejects.toThrow(
      'no frame URL contains "stripe.com". Frames on this page: https://pay.example/card?session=1',
    );
  });

  it("lists child frames, skipping blank ones", () => {
    const { provider } = setup();
    expect(provider.listFrames()).toEqual(["https://pay.example/card?session=1"]);
  });
});

describe("accessibility snapshot", () => {
  const axTree = {
    nodes: [
      { role: { value: "RootWebArea" }, name: { value: "Checkout" }, backendDOMNodeId: 1 },
      { role: { value: "button" }, name: { value: "Pay now" }, backendDOMNodeId: 21 },
      { role: { value: "textbox" }, name: { value: "Card number" }, backendDOMNodeId: 22 },
    ],
  };

  it("lists controls and clicks one at the centre of its box", async () => {
    const { provider, send, mouse } = setup((method) => {
      if (method === "Accessibility.getFullAXTree") return axTree;
      if (method === "DOM.getContentQuads") return { quads: [[100, 200, 300, 200, 300, 240, 100, 240]] };
      return {};
    });
    const snapshot = await provider.extractAx();
    expect(snapshot.text).toBe('[ax1] button: "Pay now"\n[ax2] textbox: "Card number"');

    expect(await provider.clickByAx(1)).toBe(true);
    expect(send).toHaveBeenCalledWith("DOM.scrollIntoViewIfNeeded", { backendNodeId: 21 });
    expect(mouse.click).toHaveBeenCalledWith(200, 220);
  });

  it("returns false for an id that is not in the snapshot or has no box", async () => {
    const { provider, mouse } = setup((method) => {
      if (method === "Accessibility.getFullAXTree") return axTree;
      if (method === "DOM.getContentQuads") return { quads: [] };
      return {};
    });
    await provider.extractAx();
    expect(await provider.clickByAx(99)).toBe(false);
    expect(await provider.clickByAx(1)).toBe(false);
    expect(mouse.click).not.toHaveBeenCalled();
  });

  it("returns false when the node is gone", async () => {
    const { provider } = setup((method) => {
      if (method === "Accessibility.getFullAXTree") return axTree;
      if (method === "DOM.getContentQuads") throw new Error("No node with given id found");
      return {};
    });
    await provider.extractAx();
    expect(await provider.clickByAx(1)).toBe(false);
  });
});

describe("launch options", () => {
  it("refuses userDataDir together with storageState before starting a browser", async () => {
    const provider = new BrowserProvider();
    await expect(provider.launch({ userDataDir: join(dir, "profile"), storageState: "state.json" })).rejects.toThrow(
      /cannot be combined/,
    );
  });
});
