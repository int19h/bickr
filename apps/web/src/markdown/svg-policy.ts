import DOMPurify from "dompurify";

import { svgLimits } from "@bickr/shared/content-limits";
import { absoluteLength, attributeSpec, checkAttribute, svgAttributeNames, svgNamespace, trimXml } from "./svg-attributes";
export { svgLimits } from "@bickr/shared/content-limits";
/**
 * Elements that draw, group, define or describe, and nothing that runs
 * script or requests a resource. The list leaves out `script`, `style`,
 * `foreignObject`, `image`, `feImage`, `a`, the animation elements, which
 * can change `href` after the check, and the font and cursor elements.
 */
const tags = new Set([
	"svg", "g", "defs", "symbol", "use", "title", "desc",
	"path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "text", "tspan", "textPath",
	"linearGradient", "radialGradient", "stop", "pattern", "clipPath", "mask", "marker",
	"filter", "feBlend", "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix", "feDiffuseLighting", "feDisplacementMap",
	"feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feMerge", "feMergeNode",
	"feMorphology", "feOffset", "fePointLight", "feSpecularLighting", "feSpotLight", "feTile", "feTurbulence",
]);

export type SvgResult = { kind: "ready"; fragment: DocumentFragment } | { kind: "rejected"; reason: string };
class SvgPolicyError extends Error {}
function reject(reason: string): never { throw new SvgPolicyError(reason); }

/** The elements of a tree in document order, read without recursion, because nesting depth is not limited. */
function descendants(root: Element): Element[] {
	const elements: Element[] = [];
	const stack: Element[] = [root];
	while (stack.length) {
		const element = stack.pop()!;
		elements.push(element);
		for (let child = element.lastElementChild; child; child = child.previousElementSibling) stack.push(child);
	}
	return elements;
}

/**
 * Whether the prolog, the text before the root element, holds a document
 * type declaration or a processing instruction. A document type declaration
 * can define entities that expand during parsing, so the check runs before
 * the parser. Only the prolog matters: inside the root, `<!` and `<?` can
 * appear in CDATA and comments as literal text, and a processing instruction
 * there draws nothing and is removed.
 */
function prologDeclares(source: string): boolean {
	let index = source.startsWith("\uFEFF") ? 1 : 0;
	for (;;) {
		while (" \t\n\r".includes(source[index] ?? "x")) index++;
		if (source.startsWith("<!--", index)) {
			const end = source.indexOf("-->", index + 4);
			if (end === -1) return false;
			index = end + 3;
			continue;
		}
		return source.startsWith("<?", index) || source.startsWith("<!", index);
	}
}

/**
 * The policy approved the tree that it checked, so the sanitizer must return
 * that tree. An element, attribute or text that DOMPurify removed, added,
 * moved or changed would render something that the policy never checked, so
 * any difference rejects the drawing. The walk is iterative, because nesting
 * depth is not limited.
 */
function sameTree(checked: Element, sanitized: Element): void {
	const stack: [Element, Element][] = [[checked, sanitized]];
	while (stack.length) {
		const [expected, actual] = stack.pop()!;
		if (expected.localName !== actual.localName || expected.namespaceURI !== actual.namespaceURI) reject(`SVG element ${expected.localName} could not be kept safely.`);
		if (expected.attributes.length !== actual.attributes.length) {
			const missing = Array.from(expected.attributes).find((attr) => !actual.hasAttributeNS(attr.namespaceURI, attr.localName));
			reject(`SVG attribute ${missing?.name ?? actual.attributes[0]?.name} could not be kept safely.`);
		}
		for (const attr of Array.from(expected.attributes)) {
			if (actual.getAttributeNS(attr.namespaceURI, attr.localName) !== attr.value) reject(`SVG attribute ${attr.name} could not be kept safely.`);
		}
		const expectedChildren = Array.from(expected.childNodes);
		const actualChildren = Array.from(actual.childNodes);
		if (expectedChildren.length !== actualChildren.length) reject(`SVG content of ${expected.localName} could not be kept safely.`);
		expectedChildren.forEach((child, index) => {
			const other = actualChildren[index]!;
			if (child.nodeType !== other.nodeType) reject(`SVG content of ${expected.localName} could not be kept safely.`);
			if (child.nodeType === Node.ELEMENT_NODE) stack.push([child as Element, other as Element]);
			else if (child.nodeType !== Node.TEXT_NODE || child.nodeValue !== other.nodeValue) reject(`SVG content of ${expected.localName} could not be kept safely.`);
		});
	}
}

/**
 * Copies a tree whose root omits the SVG namespace into the SVG namespace,
 * without recursion. XMLSerializer namespace repair differs across browser
 * engines, so the copy is built node by node.
 */
function namespaceCopy(root: Element): Element {
	const copyOf = (element: Element) => {
		const copy = document.createElementNS(element.namespaceURI || svgNamespace, element.localName);
		for (const attr of Array.from(element.attributes)) copy.setAttributeNS(attr.namespaceURI, attr.name, attr.value);
		return copy;
	};
	const top = copyOf(root);
	const stack: [Element, Element][] = [[root, top]];
	while (stack.length) {
		const [source, target] = stack.pop()!;
		for (const child of Array.from(source.childNodes)) {
			if (child.nodeType !== 1) { target.appendChild(child.cloneNode(false)); continue; }
			const copy = copyOf(child as Element);
			target.appendChild(copy);
			stack.push([child as Element, copy]);
		}
	}
	return top;
}

/**
 * Prepares an SVG drawing for insertion into the page. The policy guards
 * against script and resource requests only. It does not limit rendering
 * cost: the browser of the reader bounds its own work, and the server-side
 * preview has its own time limits. DOMPurify is the final boundary. This
 * policy also forbids CSS and every resource request, which an XSS sanitizer
 * alone does not prevent.
 */
export function prepareSvg(source: string, prefix: string): SvgResult {
	try {
		if (new TextEncoder().encode(source).length > svgLimits.sourceBytes) reject("SVG source exceeds 64 KiB.");
		if (prologDeclares(source)) reject("SVG document declarations are not supported.");
		const parsed = new DOMParser().parseFromString(source, "image/svg+xml");
		if (parsed.querySelector("parsererror")) reject("SVG source is not well formed.");
		let root: Element = parsed.documentElement;
		// Inspect the inert XML tree before any node enters the page document.
		if (root.localName !== "svg" || (root.namespaceURI && root.namespaceURI !== svgNamespace)) reject("The block must contain one SVG root.");
		const omittedNamespace = !root.namespaceURI;
		const elements = descendants(root);
		for (const element of elements) {
			if ((element.namespaceURI !== svgNamespace && !(omittedNamespace && !element.namespaceURI)) || !tags.has(element.localName)) reject(`SVG element ${element.localName} is not supported.`);
			if (element !== root && element.localName === "svg") reject("Nested SVG roots are not supported.");
			// Comments and processing instructions inside the drawing draw
			// nothing. CDATA is literal text, which DOMPurify
			// would drop, so it becomes an ordinary text node in its place.
			for (const child of Array.from(element.childNodes)) {
				if (child.nodeType === Node.COMMENT_NODE || child.nodeType === Node.PROCESSING_INSTRUCTION_NODE) child.remove();
				else if (child.nodeType === Node.CDATA_SECTION_NODE) element.replaceChild(parsed.createTextNode(child.nodeValue ?? ""), child);
			}
		}
		root.normalize();
		const ids = new Set<string>();
		for (const element of elements) {
			const id = element.getAttribute("id");
			if (id !== null) {
				if (!/^[A-Za-z_][\w.-]*$/.test(id) || ids.has(id)) reject("SVG IDs must be unique simple names.");
				ids.add(id);
			}
		}
		for (const element of elements) for (const attr of Array.from(element.attributes)) {
			const { name } = attr;
			const found = attributeSpec(attr);
			if (!found) reject(`SVG attribute ${name} is not supported.`);
			// DOMPurify trims every value with JavaScript trim, which also
			// removes Unicode spaces such as U+00A0. CSS keeps those as part of
			// the value, so trimming them could change what the value means.
			const value = trimXml(attr.value);
			if (attr.value.trim() !== value) reject(`SVG ${name} must not start or end with a space other than an XML space.`);
			if (value !== attr.value) {
				const exact = found.edges === "exact" || (found.edges === "keyword" && !/\d/.test(value));
				if (exact) reject(`SVG ${name} must not start or end with a space.`);
				element.setAttributeNS(attr.namespaceURI, name, value);
			}
			const result = checkAttribute(found, value);
			if (result.kind === "invalid") reject(`SVG ${name} ${result.reason}.`);
			if (name === "id") element.setAttribute(name, `${prefix}-${value}`);
			else if (result.kind === "reference") {
				// Every ID gets the drawing's prefix, so a reference cannot
				// reach an element of the page or of another drawing.
				if (!result.ids.every((id) => ids.has(id))) reject("SVG reference target is missing.");
				element.setAttributeNS(attr.namespaceURI, name, result.rewrite(result.ids.map((id) => `${prefix}-${id}`)));
			}
		}
		// The app lays the drawing out by its viewBox.
		if (!root.hasAttribute("viewBox")) {
			const dimension = (name: string, fallback: number) => { const value = root.getAttribute(name); return value === null ? fallback : absoluteLength(value); };
			const width = dimension("width", 300); const height = dimension("height", 150);
			if (width === null || height === null) reject("SVG needs a valid viewBox or finite dimensions.");
			root.setAttribute("viewBox", `0 0 ${width} ${height}`);
		}
		root.setAttribute("width", "100%"); root.setAttribute("height", "100%"); root.setAttribute("role", "img");
		// The browser names the drawing from aria-labelledby, aria-label, or
		// the first title among the root's own children. An image needs a
		// name, so a drawing gets a generic one when it has no labelledby
		// reference, its label is missing or empty, and its first title is
		// missing or empty. A label or title of only XML spaces counts as empty.
		const title = Array.from(root.children).find((child) => child.localName === "title");
		const titled = title !== undefined && trimXml(title.textContent ?? "") !== "";
		const labelled = trimXml(root.getAttribute("aria-label") ?? "") !== "";
		if (!titled && !labelled && !root.hasAttribute("aria-labelledby")) root.setAttribute("aria-label", "SVG drawing");
		// Create page-document nodes only after the complete tree passes policy.
		if (!root.namespaceURI) root = namespaceCopy(root);
		// DOMPurify's URL check suits only href. Every other value has passed
		// this policy's own rules, and the URL check would drop ordinary
		// values with a colon, such as the label "Sales: Q1".
		const uriSafe = svgAttributeNames.filter((name) => name !== "href" && name !== "xlink:href");
		const fragment = DOMPurify.sanitize(root, { ALLOWED_TAGS: [...tags], ALLOWED_ATTR: [...svgAttributeNames], ADD_URI_SAFE_ATTR: uriSafe, ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true });
		if (fragment.childElementCount !== 1 || fragment.firstElementChild?.localName !== "svg") reject("SVG could not be rendered safely.");
		fragment.normalize();
		// DOMPurify copies its input, so the checked tree is still intact.
		sameTree(root, fragment.firstElementChild!);
		// Read the viewBox as the browser parsed it, which the app needs to lay the drawing out.
		const box = (fragment.firstElementChild as SVGSVGElement).viewBox?.baseVal;
		if (!box || !(box.width > 0 && box.height > 0)) reject("SVG viewBox must contain four numbers with positive dimensions.");
		return { kind: "ready", fragment };
	} catch (error) {
		return { kind: "rejected", reason: error instanceof SvgPolicyError ? error.message : "SVG could not be rendered safely." };
	}
}
