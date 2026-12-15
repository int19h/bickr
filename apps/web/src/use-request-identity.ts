import { useLayoutEffect, useState } from "react";

/** Latest request wins. */
export function createRequestIdentity() {
	let generation = 0;
	return {
		invalidate: () => { generation += 1; },
		begin: () => {
			const request = ++generation;
			return () => request === generation;
		},
	};
}

/** Unmount invalidates every pending completion. */
export function useRequestIdentity() {
	const [requests] = useState(createRequestIdentity);
	useLayoutEffect(() => () => requests.invalidate(), [requests]);
	return requests;
}
