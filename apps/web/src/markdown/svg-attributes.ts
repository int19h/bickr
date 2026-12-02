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
	/** `transform` marks an SVG transform list, which also accepts spaces between a function name and its `(`. */
	| { kind: "inert"; transform: boolean }
	/** A filter primitive name. The browser matches it as a literal string, so the policy does not read it as CSS. */
	| { kind: "literal" }
	| { kind: "href" }
	| { kind: "idList" }
	| { kind: "id" }
	| { kind: "keyword"; values: readonly string[] }
	| { kind: "text" }
	| { kind: "namespaceDeclaration"; value: string };

/**
 * How the browser treats XML spaces at the ends of a value. `trim`: a CSS or
 * SVG parser ignores them, so the policy removes them before the check, and
 * DOMPurify, which trims every value, then has nothing left to change.
 * `exact`: the browser compares the value as a whole, such as a keyword or a
 * filter result name, so the spaces make it a different value, and the
 * policy rejects them. `keyword`: like `exact` when the value is a keyword,
 * and like `trim` when it is a number, as for marker `orient`.
 */
export type Edges = "trim" | "exact" | "keyword";
type AttributeSpec = { namespace: string | null; rule: ValueRule; edges: Edges };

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
	"mode", "operator", "k1", "k2", "k3", "k4", "stdDeviation", "edgeMode", "values", "type", "tableValues",
	"slope", "intercept", "amplitude", "exponent", "radius", "baseFrequency", "numOctaves", "seed", "stitchTiles", "scale",
	"xChannelSelector", "yChannelSelector", "order", "kernelMatrix", "divisor", "bias", "targetX", "targetY", "preserveAlpha",
	"surfaceScale", "diffuseConstant", "specularConstant", "specularExponent", "kernelUnitLength", "azimuth", "elevation",
	"pointsAtX", "pointsAtY", "pointsAtZ", "limitingConeAngle",
] as const;

/** Inert attributes whose values are keywords or names that the browser compares exactly. */
const exactNames: ReadonlySet<string> = new Set([
	"lang", "lengthAdjust", "method", "spacing", "side", "preserveAspectRatio",
	"gradientUnits", "spreadMethod", "patternUnits", "patternContentUnits", "clipPathUnits", "maskUnits", "maskContentUnits",
	"markerUnits", "filterUnits", "primitiveUnits",
	"mode", "operator", "edgeMode", "type", "stitchTiles", "xChannelSelector", "yChannelSelector", "preserveAlpha",
]);
const transformNames: ReadonlySet<string> = new Set(["transform", "gradientTransform", "patternTransform"]);

const specs: ReadonlyMap<string, AttributeSpec> = new Map<string, AttributeSpec>([
	["xmlns", { namespace: xmlnsNamespace, rule: { kind: "namespaceDeclaration", value: svgNamespace }, edges: "exact" }],
	["xmlns:xlink", { namespace: xmlnsNamespace, rule: { kind: "namespaceDeclaration", value: xlinkNamespace }, edges: "exact" }],
	["xml:space", { namespace: xmlNamespace, rule: { kind: "inert", transform: false }, edges: "exact" }],
	["xml:lang", { namespace: xmlNamespace, rule: { kind: "inert", transform: false }, edges: "exact" }],
	["id", { namespace: null, rule: { kind: "id" }, edges: "exact" }],
	// The renderer sets role="img" on the root. Other roles would let a
	// drawing pose as page controls to assistive technology.
	["role", { namespace: null, rule: { kind: "keyword", values: ["img"] }, edges: "trim" }],
	["aria-label", { namespace: null, rule: { kind: "text" }, edges: "trim" }],
	["aria-labelledby", { namespace: null, rule: { kind: "idList" }, edges: "trim" }],
	["aria-describedby", { namespace: null, rule: { kind: "idList" }, edges: "trim" }],
	["href", { namespace: null, rule: { kind: "href" }, edges: "trim" }],
	["xlink:href", { namespace: xlinkNamespace, rule: { kind: "href" }, edges: "trim" }],
	...inertNames.map((name): [string, AttributeSpec] => [name, {
		namespace: null, rule: { kind: "inert", transform: transformNames.has(name) },
		edges: name === "orient" ? "keyword" : exactNames.has(name) ? "exact" : "trim",
	}]),
	...["in", "in2", "result"].map((name): [string, AttributeSpec] => [name, { namespace: null, rule: { kind: "literal" }, edges: "exact" }]),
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
function isNameCharacter(character: string | undefined): boolean {
	return character !== undefined && (/[A-Za-z0-9_-]/.test(character) || character.charCodeAt(0) >= 0x80);
}
function isDigit(character: string | undefined): boolean { return character !== undefined && character >= "0" && character <= "9"; }
/** CSS whitespace, which also includes form feed. Backslashes are rejected first, so no escape can start a token. */
function isCssSpace(character: string | undefined): boolean { return isXmlSpace(character) || character === "\f"; }

/** Whether a CSS identifier starts at `index`: a letter, `_` or non-ASCII character, or `-` before one of those or another `-`. */
function startsIdentifier(value: string, index: number): boolean {
	const [first, second] = [value[index], value[index + 1]];
	const nameStart = (character: string | undefined) => isNameCharacter(character) && !isDigit(character) && character !== "-";
	return nameStart(first) || (first === "-" && (nameStart(second) || second === "-"));
}

/**
 * Returns the index after a CSS numeric token that starts at `index`: a
 * sign, digits, a fraction, an exponent, and then a unit identifier or `%`.
 */
function numberEnd(value: string, index: number): number {
	if (value[index] === "+" || value[index] === "-") index++;
	while (isDigit(value[index])) index++;
	if (value[index] === "." && isDigit(value[index + 1])) { index++; while (isDigit(value[index])) index++; }
	if ((value[index] === "e" || value[index] === "E") && (isDigit(value[index + 1]) || ((value[index + 1] === "+" || value[index + 1] === "-") && isDigit(value[index + 2])))) {
		index += 2;
		while (isDigit(value[index])) index++;
	}
	if (startsIdentifier(value, index)) { while (isNameCharacter(value[index])) index++; }
	else if (value[index] === "%") index++;
	return index;
}

/** Whether a CSS number starts at `index`: a digit, or a sign or point that a digit follows. */
function startsNumber(value: string, index: number): boolean {
	const [first, second, third] = [value[index], value[index + 1], value[index + 2]];
	if (isDigit(first)) return true;
	if (first === ".") return isDigit(second);
	if (first === "+" || first === "-") return isDigit(second) || (second === "." && isDigit(third));
	return false;
}

/**
 * Reads a quoted string that starts at `index` and returns the index after
 * its closing quote, or null. A newline ends a CSS string without closing
 * it, and CSS then reads the rest of the line as ordinary tokens, so such a
 * string, like one that the end of the value interrupts, is not accepted.
 */
function stringEnd(value: string, index: number): number | null {
	const quote = value[index]!;
	let end = index + 1;
	while (end < value.length && value[end] !== quote && !"\n\r\f".includes(value[end]!)) end++;
	return value[end] === quote ? end + 1 : null;
}

/** Skips CSS whitespace and comments from `index`. An unclosed comment runs to the end of the value, as in CSS. */
function skipSpaceAndComments(value: string, index: number): number {
	for (;;) {
		while (isCssSpace(value[index])) index++;
		if (!value.startsWith("/*", index)) return index;
		const end = value.indexOf("*/", index + 2);
		index = end === -1 ? value.length : end + 2;
	}
}

/**
 * Reads the argument of `url(` that starts at `index`, just after the
 * parenthesis, as CSS does. After optional whitespace, a quote makes it a
 * function with one string argument, which comments and whitespace can
 * follow. Otherwise the argument is an unquoted URL token, in which a quote,
 * a parenthesis or a comment marker is either invalid or literal. Returns the
 * local ID and the index after `)`, or null when the URL is not `#id`.
 */
function localUrlArgument(value: string, index: number): { id: string; end: number } | null {
	while (isCssSpace(value[index])) index++;
	let text: string;
	if (value[index] === '"' || value[index] === "'") {
		const end = stringEnd(value, index);
		if (end === null) return null;
		text = value.slice(index + 1, end - 1);
		index = skipSpaceAndComments(value, end);
	} else {
		const start = index;
		while (index < value.length && !isCssSpace(value[index]) && !`"'()`.includes(value[index]!)) index++;
		text = value.slice(start, index);
		while (isCssSpace(value[index])) index++;
	}
	const id = hrefReference.exec(text)?.[1];
	return id && value[index] === ")" ? { id, end: index + 1 } : null;
}

/**
 * The `inert` rule. It reads the value as CSS tokens: strings, comments,
 * hash tokens such as `#abc`, numbers with their units, at-keywords and
 * names. Only a name followed by `(` is a function, so text inside a string
 * or a comment, and a `(` after a hash or a number, is never one. A `(` with
 * no name before it opens a plain group, as in `calc((1 + 2) * 3)`.
 *
 * SVG transform lists also accept whitespace between a function name and its
 * `(`, so in a transform the rule checks a name followed by whitespace and
 * `(` as well. In CSS, the whitespace ends the name, so elsewhere it does
 * not. A
 * backslash could spell a name with escapes, so the rule rejects it.
 */
function inertValue(value: string, transform: boolean): ValueCheck {
	if (value.includes("\\")) return { kind: "invalid", reason: "must not contain a backslash" };
	const pieces: string[] = [];
	const ids: string[] = [];
	let copied = 0;
	let index = 0;
	while (index < value.length) {
		const character = value[index]!;
		if (character === '"' || character === "'") {
			const end = stringEnd(value, index);
			if (end === null) return { kind: "invalid", reason: "must close each quoted string on the same line" };
			index = end;
		} else if (value.startsWith("/*", index)) {
			index = skipSpaceAndComments(value, index);
		} else if (startsNumber(value, index)) {
			// A number and its unit or percent sign, as in `1e-3px`: never a function.
			index = numberEnd(value, index);
		} else if ((character === "#" && isNameCharacter(value[index + 1])) || (character === "@" && startsIdentifier(value, index + 1))) {
			// A hash token such as a color, or an at-keyword: never a function.
			index++;
			while (isNameCharacter(value[index])) index++;
		} else if (startsIdentifier(value, index)) {
			const start = index;
			while (isNameCharacter(value[index])) index++;
			const nameEnd = index;
			let open = index;
			if (transform) while (isXmlSpace(value[open])) open++;
			if (value[open] !== "(") continue;
			const functionName = asciiLower(value.slice(start, nameEnd));
			if (inertFunctions.has(functionName)) { index = open + 1; continue; }
			if (functionName !== "url") return { kind: "invalid", reason: `must not use the function ${functionName}()` };
			const reference = open === nameEnd ? localUrlArgument(value, open + 1) : null;
			if (!reference) return { kind: "invalid", reason: "must use a local fragment reference" };
			pieces.push(value.slice(copied, start));
			ids.push(reference.id);
			copied = index = reference.end;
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
			return inertValue(value, rule.transform);
		case "literal":
			return { kind: "valid" };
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
			return rule.values.includes(value) ? { kind: "valid" } : { kind: "invalid", reason: "value is not supported" };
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
