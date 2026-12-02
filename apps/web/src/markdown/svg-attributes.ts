/**
 * Attribute schema of the inline SVG policy. Each permitted attribute has one
 * namespace and one value rule, and the DOMPurify allowlist derives from the
 * same table, so the two lists cannot drift apart.
 *
 * The policy guards two things only: a drawing must not run script, and it
 * must not make the browser request a resource. It does not limit rendering
 * cost, and it does not check that a value is meaningful for its attribute.
 * The browser ignores a value that its grammar rejects, which affects only
 * that attribute, while a rejection hides the whole drawing.
 *
 * Most attributes therefore share one rule, `inert`. Their names come from
 * this allowlist, so each one maps to a known SVG attribute or CSS property.
 * Within such a value, only a CSS function can load a resource, so the rule
 * checks every function name against a list of functions that cannot. It
 * accepts `url()` only as a reference to an ID in the same drawing.
 */
export const svgNamespace = "http://www.w3.org/2000/svg";
export const xlinkNamespace = "http://www.w3.org/1999/xlink";
const xmlNamespace = "http://www.w3.org/XML/1998/namespace";
const xmlnsNamespace = "http://www.w3.org/2000/xmlns/";

type ValueRule =
	| { kind: "inert" }
	| { kind: "href" }
	| { kind: "idList" }
	| { kind: "id" }
	| { kind: "keyword"; values: readonly string[] }
	| { kind: "text" }
	| { kind: "namespaceDeclaration"; value: string };

type AttributeSpec = { namespace: string | null; rule: ValueRule };

/** Attributes without a namespace whose values pass the `inert` rule. */
const inertNames = [
	// Layout and geometry.
	"viewBox", "preserveAspectRatio", "transform", "gradientTransform", "patternTransform",
	"d", "points", "x", "y", "z", "dx", "dy", "rotate", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "fr",
	"width", "height", "offset", "pathLength", "textLength", "lengthAdjust",
	// Paint, clipping, masking, filters and markers.
	"opacity", "fill", "fill-opacity", "fill-rule", "stroke", "stroke-opacity", "stroke-width", "stroke-dasharray", "stroke-dashoffset",
	"stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "color", "stop-color", "stop-opacity", "flood-color", "flood-opacity", "lighting-color",
	"clip-path", "clip-rule", "mask", "filter", "marker-start", "marker-mid", "marker-end", "paint-order", "shape-rendering", "vector-effect",
	"color-interpolation", "color-interpolation-filters", "visibility", "display",
	// Text.
	"font-family", "font-size", "font-weight", "font-style", "font-variant", "font-stretch", "text-anchor", "dominant-baseline",
	"alignment-baseline", "baseline-shift", "letter-spacing", "word-spacing", "text-decoration", "direction", "unicode-bidi", "writing-mode",
	"text-rendering", "lang", "startOffset", "method", "spacing", "side", "path",
	// Units and geometry of paint servers, clips, masks, markers and filters.
	"gradientUnits", "spreadMethod", "patternUnits", "patternContentUnits", "clipPathUnits", "maskUnits", "maskContentUnits",
	"markerUnits", "markerWidth", "markerHeight", "refX", "refY", "orient", "filterUnits", "primitiveUnits",
	// Filter primitives.
	"in", "in2", "result", "mode", "operator", "k1", "k2", "k3", "k4", "stdDeviation", "edgeMode", "values", "type", "tableValues",
	"slope", "intercept", "amplitude", "exponent", "radius", "baseFrequency", "numOctaves", "seed", "stitchTiles", "scale",
	"xChannelSelector", "yChannelSelector", "order", "kernelMatrix", "divisor", "bias", "targetX", "targetY", "preserveAlpha",
	"surfaceScale", "diffuseConstant", "specularConstant", "specularExponent", "kernelUnitLength", "azimuth", "elevation",
	"pointsAtX", "pointsAtY", "pointsAtZ", "limitingConeAngle",
] as const;

const specs: ReadonlyMap<string, AttributeSpec> = new Map<string, AttributeSpec>([
	["xmlns", { namespace: xmlnsNamespace, rule: { kind: "namespaceDeclaration", value: svgNamespace } }],
	["xmlns:xlink", { namespace: xmlnsNamespace, rule: { kind: "namespaceDeclaration", value: xlinkNamespace } }],
	["xml:space", { namespace: xmlNamespace, rule: { kind: "inert" } }],
	["xml:lang", { namespace: xmlNamespace, rule: { kind: "inert" } }],
	["id", { namespace: null, rule: { kind: "id" } }],
	// The renderer sets role="img" on the root. Other roles would let a
	// drawing pose as page controls to assistive technology.
	["role", { namespace: null, rule: { kind: "keyword", values: ["img"] } }],
	["aria-label", { namespace: null, rule: { kind: "text" } }],
	["aria-labelledby", { namespace: null, rule: { kind: "idList" } }],
	["aria-describedby", { namespace: null, rule: { kind: "idList" } }],
	["href", { namespace: null, rule: { kind: "href" } }],
	["xlink:href", { namespace: xlinkNamespace, rule: { kind: "href" } }],
	...inertNames.map((name): [string, AttributeSpec] => [name, { namespace: null, rule: { kind: "inert" } }]),
]);
export const svgAttributeNames: readonly string[] = [...specs.keys()];

/** Resolves the spec of an attribute node, or null when the policy forbids it. */
export function attributeSpec(attr: Attr): AttributeSpec | null {
	const found = specs.get(attr.name);
	return found && found.namespace === attr.namespaceURI ? found : null;
}

export type ValueCheck =
	| { kind: "valid" }
	| { kind: "invalid"; reason: string }
	/** A value with local ID references. `rewrite` spells it again with the prefixed IDs, in the same order. */
	| { kind: "reference"; ids: readonly string[]; rewrite: (prefixed: readonly string[]) => string };

/** XML whitespace. JavaScript `\s` also matches characters that SVG does not treat as separators. */
const whitespaceRun = /[\t\n\r ]+/;
function isXmlSpace(character: string | undefined): boolean { return character === " " || character === "\t" || character === "\n" || character === "\r"; }
/** ASCII case folding. CSS function names ignore ASCII case only, so U+212A KELVIN SIGN is not `k`. */
function asciiLower(value: string): string { return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase()); }
/** Removes XML whitespace at both ends. */
export function trimXml(value: string): string {
	let start = 0; let end = value.length;
	while (start < end && isXmlSpace(value[start])) start++;
	while (end > start && isXmlSpace(value[end - 1])) end--;
	return value.slice(start, end);
}

const name = "[A-Za-z_][\\w.-]*";
const simpleName = new RegExp(`^${name}$`);
const hrefReference = new RegExp(`^#(${name})$`);

/**
 * CSS functions that compute a value from their arguments alone: colors,
 * math, transforms, filter effects, basic shapes and gradients. None of them
 * takes a URL or reads anything outside the value. Every other function is
 * rejected, such as `src()`, `image()`, `image-set()`, `cross-fade()`,
 * `element()`, `var()`, `env()` and `attr()`. `url()` has its own rule.
 */
const inertFunctions = new Set([
	"rgb", "rgba", "hsl", "hsla", "hwb", "lab", "lch", "oklab", "oklch", "color", "color-mix", "light-dark",
	"calc", "min", "max", "clamp", "round", "mod", "rem", "sin", "cos", "tan", "asin", "acos", "atan", "atan2", "pow", "sqrt", "hypot", "log", "exp", "abs", "sign",
	"matrix", "matrix3d", "translate", "translatex", "translatey", "translatez", "translate3d", "scale", "scalex", "scaley", "scalez", "scale3d",
	"rotate", "rotatex", "rotatey", "rotatez", "rotate3d", "skew", "skewx", "skewy", "perspective",
	"blur", "brightness", "contrast", "drop-shadow", "grayscale", "hue-rotate", "invert", "opacity", "saturate", "sepia",
	"inset", "circle", "ellipse", "polygon", "path", "rect", "xywh",
	"linear-gradient", "radial-gradient", "conic-gradient", "repeating-linear-gradient", "repeating-radial-gradient", "repeating-conic-gradient",
]);

/** A character that CSS allows in a name: an ASCII letter or digit, `-`, `_`, or any non-ASCII character. */
function isNameCharacter(character: string): boolean {
	return /[A-Za-z0-9_-]/.test(character) || character.charCodeAt(0) >= 0x80;
}

/** `url(#id)` at the start of the text, with optional quotes and XML whitespace inside the parentheses. */
const localUrl = new RegExp(`^url\\([\\t\\n\\r ]*(["']?)#(${name})\\1[\\t\\n\\r ]*\\)`, "i");

/**
 * The `inert` rule. It reads the value as CSS tokens, so text inside a
 * quoted string or a comment is never taken for a function: a font name such
 * as `'Family url(#ink)'` stays literal. A CSS function token is a name
 * followed directly by `(`, so the rule checks every such name. A `(` with no
 * name before it opens a plain group, as in `calc((1 + 2) * 3)`.
 *
 * A backslash could spell a function name with escapes, so the rule rejects
 * it. A newline ends a CSS string without closing it, and the text after it
 * is read as ordinary tokens, so the rule rejects a string that a newline or
 * the end of the value interrupts instead of reading on.
 */
function inertValue(value: string): ValueCheck {
	if (value.includes("\\")) return { kind: "invalid", reason: "must not contain a backslash" };
	const pieces: string[] = [];
	const ids: string[] = [];
	let copied = 0;
	let index = 0;
	while (index < value.length) {
		const character = value[index]!;
		if (character === '"' || character === "'") {
			let end = index + 1;
			while (end < value.length && value[end] !== character && !"\n\r\f".includes(value[end]!)) end++;
			if (value[end] !== character) return { kind: "invalid", reason: "must close each quoted string on the same line" };
			index = end + 1;
		} else if (value.startsWith("/*", index)) {
			// An unclosed comment runs to the end of the value, as in CSS.
			const end = value.indexOf("*/", index + 2);
			index = end === -1 ? value.length : end + 2;
		} else if (isNameCharacter(character)) {
			const start = index;
			while (index < value.length && isNameCharacter(value[index]!)) index++;
			if (value[index] !== "(") continue;
			const functionName = asciiLower(value.slice(start, index));
			if (inertFunctions.has(functionName)) { index++; continue; }
			if (functionName !== "url") return { kind: "invalid", reason: `must not use the function ${functionName}()` };
			const reference = localUrl.exec(value.slice(start));
			if (!reference) return { kind: "invalid", reason: "must use a local fragment reference" };
			pieces.push(value.slice(copied, start));
			ids.push(reference[2]!);
			copied = index = start + reference[0].length;
		} else index++;
	}
	if (!ids.length) return { kind: "valid" };
	const tail = value.slice(copied);
	return { kind: "reference", ids, rewrite: (prefixed) => pieces.map((piece, at) => `${piece}url(#${prefixed[at]})`).join("") + tail };
}

export function checkAttribute(found: AttributeSpec, value: string): ValueCheck {
	const rule = found.rule;
	switch (rule.kind) {
		case "inert":
			return inertValue(value);
		case "href": {
			const id = hrefReference.exec(trimXml(value))?.[1];
			return id ? { kind: "reference", ids: [id], rewrite: ([target]) => `#${target}` } : { kind: "invalid", reason: "must use a local fragment reference" };
		}
		case "idList": {
			const ids = trimXml(value).split(whitespaceRun);
			return ids.every((id) => simpleName.test(id)) ? { kind: "reference", ids, rewrite: (targets) => targets.join(" ") } : { kind: "invalid", reason: "must list local IDs" };
		}
		case "id":
			return simpleName.test(value) ? { kind: "valid" } : { kind: "invalid", reason: "must be a simple name" };
		case "keyword":
			return rule.values.includes(trimXml(value)) ? { kind: "valid" } : { kind: "invalid", reason: "value is not supported" };
		case "text":
			return { kind: "valid" };
		case "namespaceDeclaration":
			return value === rule.value ? { kind: "valid" } : { kind: "invalid", reason: "must declare its standard namespace" };
	}
}

/** The positive size of a root `width` or `height` in user units, for the synthesized viewBox, or null. */
export function absoluteLength(value: string): number | null {
	const match = /^([+-]?(?:\d*\.\d+|\d+)(?:[eE][+-]?\d+)?)(?:px)?$/i.exec(trimXml(value));
	const number = match ? Number(match[1]) : NaN;
	return Number.isFinite(number) && number > 0 ? number : null;
}
