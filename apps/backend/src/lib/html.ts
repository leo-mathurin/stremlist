import { is, selectAll } from "css-select";
import type { AnyNode, Element } from "domhandler";
import { getAttributeValue, getParent, textContent } from "domutils";
import { parse } from "parse5";
import { adapter } from "parse5-htmlparser2-tree-adapter";

/** Parse a full HTML document and keep the source position of each tag. */
export function parseHtml(html: string) {
  return parse(html, { treeAdapter: adapter, sourceCodeLocationInfo: true });
}

/** The elements below `root` that match a CSS selector, in document order. */
export function select(selector: string, root: AnyNode) {
  return selectAll<AnyNode, Element>(selector, root);
}

/** The element itself, or its nearest ancestor, that matches a selector. */
export function closest(selector: string, element: Element) {
  let node: AnyNode | null = element;
  while (node && "attribs" in node) {
    if (is<AnyNode, Element>(node, selector)) return node;
    node = getParent(node);
  }
  return undefined;
}

export { getAttributeValue as attribute, textContent as text };
