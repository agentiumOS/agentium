import type { AxElement } from "./types.js";

/** Roles a user can act on. Everything else in the accessibility tree is layout or text. */
export const AX_CONTROL_ROLES = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "listbox",
  "option",
  "checkbox",
  "radio",
  "switch",
  "slider",
  "spinbutton",
  "tab",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "treeitem",
]);

const AX_TEXT_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);

/** True for roles that take typed text. */
export function isAxTextControl(role: string): boolean {
  return AX_TEXT_ROLES.has(role);
}

/** A node as `Accessibility.getFullAXTree` returns it. Only the fields read here. */
export interface RawAxNode {
  ignored?: boolean;
  role?: { value?: unknown };
  name?: { value?: unknown };
  properties?: Array<{ name?: string; value?: { value?: unknown } }>;
  backendDOMNodeId?: number;
}

/**
 * Keep the interactive controls of an accessibility tree, numbered from 1 in
 * the order Chrome lists them (close to document order, not exactly it).
 * Ignored nodes and nodes without a DOM handle are dropped.
 *
 * Field values are never read: a filled password or one-time code must not
 * reach the planner, the same rule the DOM snapshot follows.
 */
export function parseAxTree(nodes: RawAxNode[], max = 200): { elements: AxElement[]; omitted: number } {
  const elements: AxElement[] = [];
  let omitted = 0;
  for (const node of nodes) {
    if (node.ignored || typeof node.backendDOMNodeId !== "number") continue;
    const role = typeof node.role?.value === "string" ? node.role.value : "";
    if (!AX_CONTROL_ROLES.has(role)) continue;
    if (elements.length >= max) {
      omitted++;
      continue;
    }
    const element: AxElement = {
      id: elements.length + 1,
      role,
      name: clean(node.name?.value, 120),
      backendNodeId: node.backendDOMNodeId,
    };
    if (prop(node, "disabled") === true) element.disabled = true;
    const checked = prop(node, "checked");
    if (checked === "true" || checked === "false" || checked === "mixed") element.checked = checked;
    const expanded = prop(node, "expanded");
    if (typeof expanded === "boolean") element.expanded = expanded;
    elements.push(element);
  }
  return { elements, omitted };
}

/** One line per control: `[ax3] checkbox: "Remember me" (checked)`. */
export function formatAxSnapshot(elements: AxElement[], omitted = 0): string {
  const lines = elements.map((e) => {
    const states: string[] = [];
    if (e.disabled) states.push("disabled");
    if (e.checked === "true") states.push("checked");
    if (e.checked === "mixed") states.push("partly checked");
    if (e.expanded === true) states.push("expanded");
    if (e.expanded === false) states.push("collapsed");
    return `[ax${e.id}] ${e.role}: "${e.name}"${states.length ? ` (${states.join(", ")})` : ""}`;
  });
  if (omitted > 0) lines.push(`…${omitted} more controls not listed`);
  return lines.join("\n");
}

function prop(node: RawAxNode, name: string): unknown {
  return node.properties?.find((p) => p.name === name)?.value?.value;
}

function clean(value: unknown, max: number): string {
  if (value === undefined || value === null) return "";
  const text = String(value).replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}
