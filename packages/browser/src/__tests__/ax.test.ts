import { describe, expect, it } from "vitest";
import { buildActionSpace, labelToAction } from "../action-space.js";
import { formatAxSnapshot, parseAxTree, type RawAxNode } from "../ax.js";

function node(role: string, name: string, backendDOMNodeId: number, extra: Partial<RawAxNode> = {}): RawAxNode {
  return { role: { value: role }, name: { value: name }, backendDOMNodeId, ...extra };
}

const tree: RawAxNode[] = [
  node("RootWebArea", "Sign in", 1),
  node("heading", "Welcome back", 2),
  node("textbox", "Email", 3),
  node("textbox", "Password", 4, { properties: [{ name: "required", value: { value: true } }] }),
  node("checkbox", "Remember me", 5, { properties: [{ name: "checked", value: { value: "true" } }] }),
  node("button", "Sign in", 6, { properties: [{ name: "disabled", value: { value: true } }] }),
  node("button", "Hidden", 7, { ignored: true }),
  node("combobox", "Country", 8, { properties: [{ name: "expanded", value: { value: false } }] }),
  { role: { value: "link" }, name: { value: "No DOM node" } },
  node("link", "  Forgot\n  password?  ", 9),
];

describe("parseAxTree", () => {
  it("keeps interactive roles in tree order, numbered from 1", () => {
    const { elements, omitted } = parseAxTree(tree);
    expect(omitted).toBe(0);
    expect(elements.map((e) => [e.id, e.role, e.name, e.backendNodeId])).toEqual([
      [1, "textbox", "Email", 3],
      [2, "textbox", "Password", 4],
      [3, "checkbox", "Remember me", 5],
      [4, "button", "Sign in", 6],
      [5, "combobox", "Country", 8],
      [6, "link", "Forgot password?", 9],
    ]);
  });

  it("reads disabled, checked and expanded state", () => {
    const { elements } = parseAxTree(tree);
    expect(elements[2].checked).toBe("true");
    expect(elements[3].disabled).toBe(true);
    expect(elements[4].expanded).toBe(false);
    expect(elements[0]).not.toHaveProperty("disabled");
  });

  it("never carries a field's value", () => {
    // Chrome reports the typed text as `value`; RawAxNode leaves the field out on purpose.
    const filled: RawAxNode = Object.assign(node("textbox", "One-time code", 3), { value: { value: "493817" } });
    const { elements } = parseAxTree([filled]);
    expect(JSON.stringify(elements)).not.toContain("493817");
    expect(formatAxSnapshot(elements)).not.toContain("493817");
  });

  it("counts what the cap left out", () => {
    const many = Array.from({ length: 5 }, (_, i) => node("button", `B${i}`, i + 1));
    const { elements, omitted } = parseAxTree(many, 3);
    expect(elements).toHaveLength(3);
    expect(omitted).toBe(2);
    expect(formatAxSnapshot(elements, omitted)).toContain("…2 more controls not listed");
  });
});

describe("formatAxSnapshot", () => {
  it("prints one line per control with its state", () => {
    const { elements } = parseAxTree(tree);
    expect(formatAxSnapshot(elements).split("\n")).toEqual([
      '[ax1] textbox: "Email"',
      '[ax2] textbox: "Password"',
      '[ax3] checkbox: "Remember me" (checked)',
      '[ax4] button: "Sign in" (disabled)',
      '[ax5] combobox: "Country" (collapsed)',
      '[ax6] link: "Forgot password?"',
    ]);
  });
});

describe("accessibility choices in the Jev action space", () => {
  const { elements } = parseAxTree(tree);

  it("offers click_ax_N for enabled controls and type_ax_N for text controls", () => {
    const { criteria } = buildActionSpace([], [], { ax: elements });
    expect(criteria.click_ax_1).toBe("Click [ax1] textbox: Email");
    expect(criteria.type_ax_1).toBe("Type into [ax1] Email");
    expect(criteria.click_ax_3).toContain("Remember me");
    expect(criteria).not.toHaveProperty("type_ax_3");
    // Disabled: clicking it does nothing, so it is not offered.
    expect(criteria).not.toHaveProperty("click_ax_4");
  });

  it("shares the choice cap with DOM elements", () => {
    const dom = [
      { index: 1, cx: 0, cy: 0, role: "button", label: "A", tag: "button", isInput: false, isSelect: false },
      { index: 2, cx: 0, cy: 0, role: "button", label: "B", tag: "button", isInput: false, isSelect: false },
    ];
    const { criteria } = buildActionSpace(dom as never, [], { ax: elements, max: 3 });
    expect(Object.keys(criteria).filter((k) => k.startsWith("click_ax_"))).toEqual(["click_ax_1"]);
  });

  it("maps the labels back to actions", () => {
    expect(labelToAction("click_ax_6")).toEqual({ action: "click", axId: 6 });
    expect(labelToAction("type_ax_2", { typeText: "hello" })).toEqual({ action: "type", axId: 2, text: "hello" });
    expect(labelToAction("click_12")).toEqual({ action: "click", index: 12 });
  });

  it("shrinks to answering the dialog while one is open", () => {
    const space = buildActionSpace([], [], { ax: elements, dialog: { type: "confirm", message: "Delete?" } });
    expect(Object.keys(space.criteria)).toEqual(["dialog_accept", "dialog_dismiss", "fail"]);
    expect(space.criteria.dialog_accept).toContain('"Delete?"');
    expect(space.toAction("dialog_accept")).toEqual({ action: "dialog", accept: true });
    expect(space.toAction("dialog_dismiss")).toEqual({ action: "dialog", accept: false });
  });
});
