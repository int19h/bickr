// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { prepareSvg } from "./svg-policy";
const drawing = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">${body}</svg>`;
const ready = (body: string) => prepareSvg(drawing(body), "x");
const rejects = (bodies: string[]) => { for (const body of bodies) expect(ready(body).kind, body).toBe("rejected"); };
/**
 * The value that preparation must produce for one source attribute. IDs and
 * local references gain the prefix `x-`; every other value keeps its text
 * without XML spaces at its ends. Fixtures for this helper write references
 * only as `#id` and `url(#id)` outside strings and comments; other spellings
 * use `yields` with an explicit value.
 */
function expectedValue(attr: Attr): string {
	const value = attr.value.trim();
	if (/url\(/i.test(value) && /["'/]/.test(value)) throw new Error(`Use yields for ${attr.name}="${value}".`);
	if (attr.localName === "id") return `x-${value}`;
	if (attr.localName === "href") return value.replace(/^#/, "#x-");
	if (attr.localName === "aria-labelledby" || attr.localName === "aria-describedby") return value.split(/\s+/).map((id) => `x-${id}`).join(" ");
	return value.replace(/url\(#([\w.-]+)\)/g, "url(#x-$1)");
}
/** Asserts that preparation kept every element, attribute and text node, in order and in its namespace, with its expected value. */
const retains = (bodies: string[]) => {
	for (const body of bodies) {
		const result = ready(body); expect(result.kind, body).toBe("ready");
		if (result.kind !== "ready") continue;
		const stack: [Node, Node][] = [[new DOMParser().parseFromString(drawing(body), "image/svg+xml").documentElement, result.fragment.firstElementChild!]];
		while (stack.length) {
			const [input, output] = stack.pop()!;
			expect(output.nodeType, body).toBe(input.nodeType);
			if (input.nodeType === Node.TEXT_NODE) { expect(output.nodeValue, body).toBe(input.nodeValue); continue; }
			const [source, kept] = [input as Element, output as Element];
			expect([kept.namespaceURI, kept.localName], body).toEqual(["http://www.w3.org/2000/svg", source.localName]);
			// The root gains its layout and accessibility attributes, so only the descendants keep an exact attribute count.
			if (source !== source.ownerDocument.documentElement) expect(kept.attributes.length, `${body} ${source.localName}`).toBe(source.attributes.length);
			for (const attr of Array.from(source.attributes)) if (source !== source.ownerDocument.documentElement || attr.name === "viewBox") expect(kept.getAttributeNS(attr.namespaceURI, attr.localName), `${body} ${attr.name}`).toBe(expectedValue(attr));
			expect(kept.childNodes.length, `${body} ${source.localName}`).toBe(source.childNodes.length);
			source.childNodes.forEach((child, index) => stack.push([child, kept.childNodes[index]!]));
		}
	}
};
/** Asserts the value of one attribute after preparation. */
const yields = (body: string, selector: string, name: string, expected: string) => {
	const result = ready(body); expect(result.kind, body).toBe("ready");
	if (result.kind === "ready") expect(result.fragment.querySelector(selector)?.getAttribute(name), body).toBe(expected);
};

describe("inline SVG policy", () => {
	it("preserves paths, text and local gradients with isolated IDs", () => {
		const result = prepareSvg(drawing('<title id="label">Chart</title><defs><linearGradient id="paint"><stop offset="0%" stop-color="red"/></linearGradient></defs><path d="M0 0L100 100" stroke="url(#paint)"/><text x="10" y="20">hello</text>'), "first");
		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") return;
		expect(result.fragment.querySelector("linearGradient")?.id).toBe("first-paint");
		expect(result.fragment.querySelector("path")?.getAttribute("stroke")).toBe("url(#first-paint)");
		expect(result.fragment.querySelector("svg")?.getAttribute("width")).toBe("100%");
	});

	it("copies an SVG root without xmlns into the SVG namespace in document order", () => {
		const result = prepareSvg('<svg viewBox="0 0 10 10"><text>a<tspan>b</tspan>c</text><circle r="5"/></svg>', "x");
		expect(result.kind).toBe("ready");
		if (result.kind !== "ready") return;
		expect(result.fragment.querySelector("text")?.textContent).toBe("abc");
		expect(result.fragment.querySelector("circle")?.namespaceURI).toBe("http://www.w3.org/2000/svg");
		expect(Array.from(result.fragment.querySelectorAll("svg *"), (element) => element.localName)).toEqual(["text", "tspan", "circle"]);
	});

	it("rejects active markup, CSS and malformed roots", () => {
		rejects(['<script>alert(1)</script>', '<rect onload="alert(1)"/>', '<foreignObject><div>html</div></foreignObject>', '<style>body{display:none}</style>', '<path style="fill:red"/>', '<path class="x"/>', '<a href="#x"><path id="x"/></a>', '<animate attributeName="x"/>', '<set attributeName="href" to="javascript:alert(1)"/>', '<animateMotion path="M0 0"/>']);
		for (const source of ['<svg>', '<html/>', '<!DOCTYPE svg><svg/>', '<svg/><svg/>', '<svg viewBox="0 0 10 10"><img xmlns="http://www.w3.org/1999/xhtml" src="https://example.com/pixel"/></svg>']) expect(prepareSvg(source, "x").kind, source).toBe("rejected");
	});

	it("rejects every element and value that requests a resource", () => {
		rejects([
			'<image href="https://example.com/x"/>', '<filter id="f"><feImage href="https://example.com/x"/></filter>',
			'<use href="https://example.com/x#y"/>', '<use xlink:href="data:image/svg+xml,x#y"/>', '<use href="#"/>',
			'<path fill="url(https://example.com/x)"/>', '<path fill="URL(&quot;https://example.com/x&quot;)"/>', '<path fill="url(x.svg#a)"/>',
			'<path id="a"/><path fill="url(#a"/>', '<path mask="image-set(\'x.png\' 1x)"/>', '<path mask="image(\'x.png\')"/>',
			'<path filter="src(\'x.svg#f\')"/>', '<path mask="cross-fade(url(#a), red)"/>', '<path fill="element(#a)"/>',
			'<path fill="var(--secret)"/>', '<path fill="env(safe-area-inset-top)"/>', '<path fill="attr(data-x)"/>',
			// A backslash can spell url( with escapes, so it is rejected anywhere.
			'<path fill="u\\72l(https://example.com/x)"/>', '<text font-family="a\\62">a</text>',
			// Only an ASCII name matches a CSS function; any other name is unknown.
			'<path fill="ｕrl(https://example.com/x)"/>',
		]);
		expect(ready('<path fill="var(--secret)"/>')).toEqual({ kind: "rejected", reason: "SVG fill must not use the function var()." });
		expect(ready('<path fill="url(https://example.com/x)"/>')).toEqual({ kind: "rejected", reason: "SVG fill must use a local fragment reference." });
	});

	it("rejects duplicate IDs and missing reference targets", () => {
		rejects(['<g id="a"/><g id="a"/>', '<use href="#missing"/>', '<path fill="url(#missing)"/>', '<path id="a"/><path filter="url(#a) url(#missing)"/>', '<text aria-labelledby="missing">a</text>', '<g id="a b"/>']);
	});

	it("leaves reference types and cycles to the browser", () => {
		retains(['<path id="a"/><path fill="url(#a)"/>', '<g id="a"><use href="#a"/></g>', '<defs><linearGradient id="a" href="#b"/><linearGradient id="b" href="#a"/></defs>']);
	});

	it("accepts patterns, markers, symbols, text paths and filters", () => {
		retains([
			'<defs><pattern id="p" width="4" height="4" patternUnits="userSpaceOnUse" patternContentUnits="userSpaceOnUse" patternTransform="rotate(45)"><circle cx="2" cy="2" r="1"/></pattern></defs><rect width="10" height="10" fill="url(#p)"/>',
			'<defs><marker id="m" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="6" markerHeight="6" markerUnits="strokeWidth" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z"/></marker></defs><path d="M0 0L50 50" marker-start="url(#m)" marker-mid="url(#m)" marker-end="url(#m)"/>',
			'<defs><symbol id="s" viewBox="0 0 10 10" preserveAspectRatio="xMidYMid meet"><circle cx="5" cy="5" r="5"/></symbol></defs><use href="#s" x="10" y="10" width="20" height="20"/>',
			'<defs><path id="curve" d="M0 50C30 0 70 0 100 50"/></defs><text><textPath href="#curve" startOffset="10%" method="align" spacing="auto" side="left">along</textPath></text>',
			'<defs><filter id="f" x="-10%" y="-10%" width="120%" height="120%" filterUnits="objectBoundingBox" primitiveUnits="userSpaceOnUse" color-interpolation-filters="sRGB"><feGaussianBlur in="SourceGraphic" stdDeviation="2" edgeMode="duplicate" result="blur"/><feOffset in="blur" dx="2" dy="2" result="moved"/><feFlood flood-color="black" flood-opacity=".5"/><feComposite in2="moved" operator="in" k1="0" k2="1" k3="0" k4="0"/><feMerge><feMergeNode in="moved"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs><rect width="10" height="10" filter="url(#f)"/>',
			'<defs><filter id="f"><feTurbulence type="fractalNoise" baseFrequency=".05" numOctaves="3" seed="2" stitchTiles="stitch"/><feDisplacementMap in="SourceGraphic" scale="5" xChannelSelector="R" yChannelSelector="G"/><feColorMatrix type="saturate" values=".5"/><feComponentTransfer><feFuncR type="table" tableValues="0 1"/><feFuncG type="linear" slope="1" intercept="0"/><feFuncB type="gamma" amplitude="1" exponent="2" offset="0"/><feFuncA type="identity"/></feComponentTransfer><feMorphology operator="dilate" radius="1"/><feConvolveMatrix order="3" kernelMatrix="0 1 0 1 1 1 0 1 0" divisor="5" bias="0" targetX="1" targetY="1" preserveAlpha="true"/><feBlend mode="multiply" in2="SourceGraphic"/><feTile/><feDropShadow dx="1" dy="1" stdDeviation="1"/></filter></defs><rect width="10" height="10" filter="url(#f)"/>',
			'<defs><filter id="f"><feDiffuseLighting surfaceScale="2" diffuseConstant="1" kernelUnitLength="1" lighting-color="white"><feDistantLight azimuth="45" elevation="30"/></feDiffuseLighting><feSpecularLighting specularConstant="1" specularExponent="20"><fePointLight x="1" y="2" z="3"/></feSpecularLighting><feSpecularLighting><feSpotLight x="1" y="2" z="3" pointsAtX="4" pointsAtY="5" pointsAtZ="0" specularExponent="2" limitingConeAngle="30"/></feSpecularLighting></filter></defs><rect width="10" height="10" filter="url(#f)"/>',
		]);
	});

	it("sets no limit on structure, depth or reference expansion", () => {
		const path = "M0 0" + "L1 1".repeat(3000);
		retains([`<defs><path id="p" d="${path}"/></defs>` + '<use href="#p"/>'.repeat(300), '<rect width="1" height="1"/>'.repeat(2000)]);
		// jsdom parses deep nesting in quadratic time, so the test stays at a depth of 500.
		const nested = '<g>'.repeat(500) + '<rect width="1" height="1"/>' + '</g>'.repeat(500);
		for (const source of [drawing(nested), `<svg viewBox="0 0 10 10">${nested}</svg>`]) {
			const result = prepareSvg(source, "x"); expect(result.kind).toBe("ready");
			if (result.kind === "ready") expect(result.fragment.querySelectorAll("g")).toHaveLength(500);
		}
		expect(prepareSvg(drawing("x".repeat(65_536)), "x")).toEqual({ kind: "rejected", reason: "SVG source exceeds 64 KiB." });
	});
});

describe("inline SVG attribute values", () => {
	it("passes values through unchanged and leaves their meaning to the browser", () => {
		// The shape of a published drawing that failed only on letter-spacing.
		retains(['<text x="600" y="55" font-family="monospace" font-size="23" font-weight="bold" text-anchor="middle" letter-spacing="2">LABEL</text>']);
		retains([
			'<text letter-spacing="calc(1px + .1em)" word-spacing="2pt" font-size="clamp(8px, 2em, 20px)" font-variant="small-caps" font-stretch="condensed" text-rendering="optimizeLegibility" unicode-bidi="isolate" lang="en" xml:lang="en" xml:space="preserve">a  b</text>',
			'<path d="M1. 2L3 4" fill="oklch(70% .1 200)" stroke="color-mix(in srgb, red 50%, blue)" opacity="1." stroke-dasharray="1,,2" fill-rule="bogus"/>',
			'<path fill="CanvasText" stroke="light-dark(black, white)" color="hwb(120 10% 10%)" vector-effect="fixed-position"/>',
			'<g transform="perspective(10) rotate(1)" visibility="hidden" display="none"/>',
			'<text font-family="\'Orchard, Initial, Grove\', serif" font-weight="400.">a</text>',
			'<polyline points="10-5-20-10"/>', '<rect width="2em" height="1e7" rx="auto"/>',
		]);
		// DOMPurify trims attribute values.
		yields('<path fill=" #ABC "/>', "path", "fill", "#ABC");
	});

	it("prefixes every local reference in a value", () => {
		yields('<path id="a"/><path fill="url(#a) red"/>', "path[fill]", "fill", "url(#x-a) red");
		yields('<filter id="f"/><filter id="g"/><path filter="url(#f) blur(2px) URL( \'#g\' )"/>', "path", "filter", "url(#x-f) blur(2px) url(#x-g)");
		yields('<clipPath id="c"/><path clip-path=" url(&quot;#c&quot;)"/>', "path", "clip-path", "url(#x-c)");
		yields('<title id="t">T</title><desc id="d">D</desc><g aria-labelledby="t  d"/>', "g", "aria-labelledby", "x-t x-d");
		const linked = ready('<path id="p"/><use xlink:href=" #p "/>'); expect(linked.kind).toBe("ready");
		if (linked.kind === "ready") expect(linked.fragment.querySelector("use")?.getAttributeNS("http://www.w3.org/1999/xlink", "href")).toBe("#x-p");
	});

	it("reads quoted strings and comments as literal text", () => {
		// CSS tokens, not raw characters, decide what is a function or a reference.
		for (const defs of ["", '<defs><linearGradient id="ink"/></defs>']) {
			yields(`${defs}<text font-family="'Family url(#ink)'">a</text>`, "text", "font-family", "'Family url(#ink)'");
		}
		retains(['<text font-family="\'Foundry(Edition)\', &quot;var(x)&quot;">a</text>', '<path fill="red /* unclosed comment"/>']);
		yields('<path fill="red /* palette(warm) url(https://example.com/x) */"/>', "path", "fill", "red /* palette(warm) url(https://example.com/x) */");
		yields('<path id="a"/><path font-family="\'url(#a)\'" fill="/* url(#a) */ url(#a)"/>', "path[fill]", "fill", "/* url(#a) */ url(#x-a)");
		// A newline ends a CSS string without closing it, and CSS reads on after it.
		for (const body of ['<text font-family="\'a&#10;url(https://example.com/x)\'">a</text>', '<text font-family="\'a&#13;b\'">a</text>', '<text font-family="\'unclosed">a</text>']) {
			expect(ready(body), body).toEqual({ kind: "rejected", reason: "SVG font-family must close each quoted string on the same line." });
		}
	});

	it("rejects values that the sanitizer would change", () => {
		// DOMPurify trims Unicode spaces that CSS keeps, which would turn an ignored value into an active one.
		for (const [body, name] of [['<g fill="blue"><rect width="8" height="8" fill="&#xA0;red"/></g>', "fill"], ['<text font-family="&#xA0;Foundry">A</text>', "font-family"], ['<path stroke="red&#x2028;"/>', "stroke"], ['<text aria-label="&#xFEFF;x">a</text>', "aria-label"]] as const) {
			expect(ready(body), body).toEqual({ kind: "rejected", reason: `SVG ${name} must not start or end with a space other than an XML space.` });
		}
	});

	it("rejects spaces at the ends of keywords and names, and trims them elsewhere", () => {
		// The browser compares these values exactly, so trimming would change the drawing.
		for (const [body, name] of [
			['<text xml:space=" preserve ">a     b</text>', "xml:space"], ['<linearGradient spreadMethod=" repeat "/>', "spreadMethod"],
			['<filter id="f"><feColorMatrix type=" saturate "/></filter>', "type"], ['<filter id="f"><feFlood result=" red "/><feOffset in="red"/></filter>', "result"],
			['<filter id="f"><feOffset in=" SourceGraphic "/></filter>', "in"], ['<text lang=" en ">a</text>', "lang"], ['<text xml:lang=" en ">a</text>', "xml:lang"],
			['<marker id="m" orient=" auto "/>', "orient"], ['<marker id="m" orient="&#10;auto-start-reverse"/>', "orient"], ['<marker id="m" viewBox="0 0 10 10" preserveAspectRatio=" xMinYMax slice "/>', "preserveAspectRatio"],
		] as const) expect(ready(body), body).toEqual({ kind: "rejected", reason: `SVG ${name} must not start or end with a space.` });
		// CSS and SVG number and path parsers ignore these spaces, which a multi-line value often has.
		yields('<path fill=" red " d="&#10;  M0 0 L1 1&#10;"/>', "path", "d", "M0 0 L1 1");
		yields('<path fill=" red "/>', "path", "fill", "red");
		// A numeric marker angle ignores the spaces; only its keywords are compared whole.
		yields('<marker id="m" orient=" 45deg "/>', "marker", "orient", "45deg");
		yields('<marker id="m" orient=" 45 "/>', "marker", "orient", "45");
		yields('<g role=" img "/>', "g", "role", "img");
	});

	it("keeps CDATA text in place and drops comments and processing instructions", () => {
		for (const [body, text] of [['<text y="20"><![CDATA[hello world]]></text>', "hello world"], ['<text>before<![CDATA[ middle ]]>after</text>', "before middle after"]] as const) {
			const result = ready(body); expect(result.kind, body).toBe("ready");
			if (result.kind === "ready") expect(result.fragment.querySelector("text")?.textContent, body).toBe(text);
		}
		// Each piece of text keeps its place beside the positioned span.
		const placed = ready('<text>a<tspan x="40"><![CDATA[b]]></tspan><!-- c -->d<?note e?></text>');
		expect(placed.kind).toBe("ready");
		if (placed.kind === "ready") {
			const nodes = Array.from(placed.fragment.querySelector("text")!.childNodes, (node) => node.nodeType === Node.TEXT_NODE ? node.nodeValue : `${(node as Element).localName}@${(node as Element).getAttribute("x")}:${node.textContent}`);
			expect(nodes).toEqual(["a", "tspan@40:b", "d"]);
		}
		// Markup-like text inside CDATA and comments is literal, not a declaration.
		for (const body of ['<text><![CDATA[<?xml version="1.0"?>]]></text>', '<!-- <!DOCTYPE svg> --><g/>']) expect(ready(body).kind, body).toBe("ready");
		for (const source of ['<!-- note --><!DOCTYPE svg><svg viewBox="0 0 1 1"/>', '<?xml-stylesheet href="https://example.com/x.css"?><svg viewBox="0 0 1 1"/>', '\uFEFF <?xml version="1.0"?><svg viewBox="0 0 1 1"/>']) {
			expect(prepareSvg(source, "x"), source).toEqual({ kind: "rejected", reason: "SVG document declarations are not supported." });
		}
	});

	it("lets the browser name the drawing from its own title", () => {
		const label = (source: string) => { const result = prepareSvg(source, "x"); expect(result.kind, source).toBe("ready"); return result.kind === "ready" ? result.fragment.querySelector("svg")?.getAttribute("aria-label") : undefined; };
		// The root's own title names it natively, with its exact characters.
		expect(label('<svg viewBox="0 0 10 10"><title>Sales: Q1</title><rect width="5" height="5"/></svg>')).toBeNull();
		expect(label('<svg viewBox="0 0 10 10"><g><title>First point</title></g><title>Whole drawing</title></svg>')).toBeNull();
		expect(label('<svg viewBox="0 0 10 10"><title><![CDATA[Bic\uFEFFkr 10\u00a0kg]]></title></svg>')).toBeNull();
		// A title of a descendant does not name the drawing, and neither does a first title without text.
		for (const children of ['<g><title>First point</title></g>', '<title/><rect width="5" height="5"/>', '<title>  &#10; </title>', '<title/><title>Second</title>']) {
			expect(label(`<svg viewBox="0 0 10 10">${children}</svg>`), children).toBe("SVG drawing");
		}
		expect(label('<svg viewBox="0 0 10 10" aria-label="Sales: Q1"><rect width="5" height="5"/></svg>')).toBe("Sales: Q1");
		// An ARIA name takes precedence over an empty title, and an empty label is no name.
		expect(label('<svg viewBox="0 0 10 10" aria-label="Sales"><title/></svg>')).toBe("Sales");
		for (const label_ of ['aria-label=""', 'aria-label="  "']) expect(label(`<svg viewBox="0 0 10 10" ${label_}><title/></svg>`), label_).toBe("SVG drawing");
		expect(label('<svg viewBox="0 0 10 10" aria-label=""><title>Chart</title></svg>')).toBe("");
	});

	it("keeps values with a colon and literal filter names", () => {
		retains(['<filter id="f"><feOffset result="a:b"/><feOffset in="a:b"/></filter>', '<text font-family="Foundry:Bold">a</text>']);
		// The browser matches filter result names as literal strings.
		retains(['<filter id="f"><feFlood flood-color="red" result="layer (draft)"/><feOffset in="layer (draft)" result="stage(1)"/><feBlend in="stage(1)"/></filter>']);
		// A filter name never loads anything, so it may even look like a URL.
		yields('<filter id="f"><feBlend in2="url(https://example.com/x)"/></filter>', "feBlend", "in2", "url(https://example.com/x)");
	});

	it("reads CSS tokens as browsers do", () => {
		yields('<linearGradient id="ink"/><path fill="url( \'#ink\' /* sample */ )"/>', "path", "fill", "url(#x-ink)");
		yields('<linearGradient id="ink"/><path fill="url(  #ink  )"/>', "path", "fill", "url(#x-ink)");
		// A hash token, a number or a group before a parenthesis is not a function.
		retains(['<g fill="blue"><path fill="#swatch(2)"/></g>', '<path stroke-width="1px(2)" fill="1.5.5"/>', '<path stroke-width="calc(1px - (2px))"/>', '<path fill="@media(x)"/>']);
		// An SVG transform list accepts whitespace before the parenthesis, so the rule checks that name there.
		retains(['<g transform="translate (3 4)"/>']);
		expect(ready('<g transform="skewZ (1)"/>')).toEqual({ kind: "rejected", reason: "SVG transform must not use the function skewz()." });
		expect(ready('<g transform="url (#a)"/>')).toEqual({ kind: "rejected", reason: "SVG transform must use a local fragment reference." });
		// In CSS the whitespace ends the name, so these are a name and a group, which the browser ignores.
		retains(['<g fill="blue"><rect fill="swatch (2)"/><rect fill="var (--x)"/><rect fill="url (#ink)"/></g>']);
		// CSS reads a number, a point and then a function name here.
		expect(ready('<path fill="1.5.url(https://example.com/x)"/>')).toEqual({ kind: "rejected", reason: "SVG fill must use a local fragment reference." });
		rejects(['<linearGradient id="ink"/><path fill="url(/**/\'#ink\')"/>', '<linearGradient id="ink"/><path fill="url(#ink /**/)"/>', '<linearGradient id="ink"/><path fill="-url(#ink)"/>', '<path fill="--x(1)"/>']);
	});

	it("accepts the functions that compute a value from their arguments", () => {
		retains([
			'<path fill="rgb(1 2 3 / 50%)" stroke="hsla(120, 50%, 50%, .3)"/>', '<path fill="lab(50% 40 59.5)" stroke="lch(50% 30 120)"/>',
			'<path stroke-width="max(1px, min(2px, calc((1px + 2px) * 3)))"/>', '<path filter="drop-shadow(1px 1px 2px black) hue-rotate(30deg)"/>',
			'<path clip-path="circle(40%)"/>', '<path clip-path="polygon(0 0, 10px 0, 0 10px)"/>', '<path mask="linear-gradient(red, transparent)"/>',
			'<g transform="matrix(1 0 0 1 0 0) translate(1) skewX(5)"/>',
		]);
	});

	it("keeps the XML namespace of xml:space through sanitizing", () => {
		for (const source of [drawing('<text xml:space="preserve">a  b</text>'), '<svg viewBox="0 0 10 10"><text xml:space="preserve">a  b</text></svg>']) {
			const result = prepareSvg(source, "x"); expect(result.kind).toBe("ready");
			if (result.kind === "ready") expect(result.fragment.querySelector("text")?.getAttributeNS("http://www.w3.org/XML/1998/namespace", "space")).toBe("preserve");
		}
	});

	it("rejects unknown attributes, IDs that are not simple names, and roles other than img", () => {
		rejects(['<path cursor="pointer"/>', '<path data-x="1"/>', '<g requiredExtensions="x"/>', '<g systemLanguage="en"/>', '<g id="1a"/>', '<g role="button"/>']);
		expect(ready('<g xml:base=""/>')).toEqual({ kind: "rejected", reason: "SVG attribute xml:base is not supported." });
		retains(['<g/>', '<g role="img"/>']);
	});

	it("synthesizes a viewBox from root dimensions", () => {
		for (const [width, height] of [["10PX", "20"], ["10px ", " 20px"], ["10", "20"]]) {
			const result = prepareSvg(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="1" height="1"/></svg>`, "x");
			expect(result.kind, width).toBe("ready");
			if (result.kind === "ready") expect(result.fragment.querySelector("svg")?.getAttribute("viewBox")).toBe("0 0 10 20");
		}
		for (const width of ["100%", "10em", "0", "-5", "1."]) expect(prepareSvg(`<svg width="${width}" height="10"><rect width="1" height="1"/></svg>`, "x").kind, width).toBe("rejected");
	});

	it("checks long values in linear time", () => {
		const started = performance.now();
		const names = "a".repeat(30_000);
		expect(ready(`<path fill="${"(".repeat(60_000)}"/>`).kind).toBe("ready");
		expect(ready(`<path fill="${names}(${names}(x"/>`)).toEqual({ kind: "rejected", reason: `SVG fill must not use the function ${names}().` });
		expect(ready(`<path id="a"/><path fill="${"url(#a) ".repeat(7000)}"/>`).kind).toBe("ready");
		expect(performance.now() - started).toBeLessThan(1000);
	});
});
