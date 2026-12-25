const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function firstGraphemes(text: string, count: number): string {
	let result = "";
	let index = 0;
	for (const { segment } of segmenter.segment(text)) {
		if (index === count) break;
		result += segment;
		index += 1;
	}
	return result;
}

export function graphemePrefixWithinCodeUnits(text: string, limit: number): string {
	let result = "";
	let length = 0;
	for (const { segment } of segmenter.segment(text)) {
		if (length + segment.length > limit) break;
		result += segment;
		length += segment.length;
	}
	return result;
}
