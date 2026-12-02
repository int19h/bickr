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

/** The attributes of an element by namespace and local name. */
function attributeValues(element: Element): Map<string, { name: string; value: string }> {
	return new Map(Array.from(element.attributes, (attr) => [`${attr.namespaceURI ?? ""} ${attr.localName}`, { name: attr.name, value: attr.value }]));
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
		if (/<!DOCTYPE|<!ENTITY|<\?/i.test(source)) reject("SVG document declarations are not supported.");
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
		}
		const ids = new Set<string>();
		for (const element of elements) {
			const id = element.getAttribute("id");
			if (id !== null) {
				if (!/^[A-Za-z_][\w.-]*$/.test(id) || ids.has(id)) reject("SVG IDs must be unique simple names.");
				ids.add(id);
			}
		}
		for (const element of elements) for (const attr of Array.from(element.attributes)) {
			const { name, value } = attr;
			const found = attributeSpec(attr);
			if (!found) reject(`SVG attribute ${name} is not supported.`);
			// DOMPurify trims every value with JavaScript trim, which also
			// removes Unicode spaces such as U+00A0. CSS treats those as part
			// of the value, so trimming them could change what the value means.
			if (value.trim() !== trimXml(value)) reject(`SVG ${name} must not start or end with a space other than an XML space.`);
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
		if (!root.hasAttribute("aria-label") && !root.hasAttribute("aria-labelledby")) root.setAttribute("aria-label", root.querySelector("title")?.textContent ?? "SVG drawing");
		// Create page-document nodes only after the complete tree passes policy.
		if (!root.namespaceURI) root = namespaceCopy(root);
		const checked = descendants(root).map((element) => ({ element, attributes: attributeValues(element) }));
		const fragment = DOMPurify.sanitize(root, { ALLOWED_TAGS: [...tags], ALLOWED_ATTR: [...svgAttributeNames], ALLOW_DATA_ATTR: false, ALLOW_ARIA_ATTR: false, RETURN_DOM_FRAGMENT: true });
		if (fragment.childElementCount !== 1 || fragment.firstElementChild?.localName !== "svg") reject("SVG could not be rendered safely.");
		// The policy approved the tree that it checked, so the sanitizer must
		// return that tree. Any element or attribute that DOMPurify removed or
		// changed would render something that the policy never checked.
		const sanitized = descendants(fragment.firstElementChild!);
		if (sanitized.length !== checked.length) reject("SVG could not be rendered safely.");
		sanitized.forEach((element, index) => {
			const expected = checked[index]!;
			if (element.localName !== expected.element.localName || element.namespaceURI !== expected.element.namespaceURI) reject("SVG could not be rendered safely.");
			const actual = attributeValues(element);
			for (const [key, { name, value }] of expected.attributes) if (actual.get(key)?.value !== trimXml(value)) reject(`SVG attribute ${name} could not be kept safely.`);
			for (const [key, { name }] of actual) if (!expected.attributes.has(key)) reject(`SVG attribute ${name} could not be kept safely.`);
		});
		// Read the viewBox as the browser parsed it, which the app needs to lay the drawing out.
		const box = (fragment.firstElementChild as SVGSVGElement).viewBox?.baseVal;
		if (!box || !(box.width > 0 && box.height > 0)) reject("SVG viewBox must contain four numbers with positive dimensions.");
		return { kind: "ready", fragment };
	} catch (error) {
		return { kind: "rejected", reason: error instanceof SvgPolicyError ? error.message : "SVG could not be rendered safely." };
	}
}
