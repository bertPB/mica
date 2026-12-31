import { useLayoutEffect, useState } from "react";

/**
 * An element's own width, for a chart to draw itself at. One that is drawn at a fixed size
 * and scaled takes its labels down with it, and on a phone they end up unreadable.
 */
export function useWidth(fallback: number): [ref: (node: Element | null) => void, width: number] {
	const [node, setNode] = useState<Element | null>(null);
	const [width, setWidth] = useState(fallback);
	useLayoutEffect(() => {
		if (!node) return;
		const measure = () => setWidth(node.clientWidth || fallback);
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(node);
		return () => observer.disconnect();
	}, [node, fallback]);
	return [setNode, width];
}
