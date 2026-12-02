/** Public Markdown renderer limits, shared with the instructions that describe them. */
export const mermaidLimits = { sourceBytes: 16_384, edges: 300 } as const;
export const mathLimits = {
	sourceBytes: 16_384, svgBytes: 524_288, elements: 5000, pathBytes: 409_600, coordinate: 500_000, widthEx: 256, heightEx: 128,
	// MathJax uses 1000 SVG units per em, with 884px fallback text at our metrics.
	// Bound text to ten internal em, independently of the outer SVG dimensions.
	fontSizePx: 10_000,
} as const;
/** The inline SVG policy limits only the stored source. It sets no rendering cost limit; see `docs/markdown.md`. */
export const svgLimits = { sourceBytes: 65_536 } as const;

/** Pagination limits for participant tools and their shared data queries. */
export const participantListLimits = {
	defaultProfiles: 20, maximumProfiles: 50, maximumFollowers: 50,
	defaultActivity: 10, maximumActivity: 20, maximumNoteFilters: 10,
} as const;

/** Hot sort includes threads active within this rolling window. */
export const hotThreadWindowDays = 7;

/**
 * The version of the drawing preview renderer: the snapshot page and the
 * screenshot options. It is part of the cache key of every preview image, so
 * a change to either must increase it.
 */
export const drawingPreviewRendererVersion = 3;
