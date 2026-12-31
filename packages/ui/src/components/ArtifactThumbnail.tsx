import { useEffect, useRef, useState } from "react";
import { loadThumbnail } from "../lib/artifacts-store.ts";

export function ArtifactThumbnail({
	sessionId,
	artifactId,
	version,
	type,
}: {
	sessionId: string;
	artifactId: string;
	version: number;
	type?: string;
}) {
	const thumb = useRef<HTMLDivElement>(null);
	const [preview, setPreview] = useState<string | null>(null);
	const [ready, setReady] = useState(false);
	useEffect(() => {
		const node = thumb.current;
		if (!node) return;
		let cancelled = false;
		const observer = new IntersectionObserver(
			(items) => {
				if (!items.some((item) => item.isIntersecting)) return;
				void loadThumbnail(sessionId, artifactId, version).then((result) => {
					if (cancelled || !result) return;
					observer.disconnect();
					setPreview(result);
				});
			},
			{ rootMargin: "240px" },
		);
		observer.observe(node);
		return () => {
			cancelled = true;
			observer.disconnect();
		};
	}, [sessionId, artifactId, version]);
	return (
		<div className="artifacts-catalog__thumb" ref={thumb}>
			{preview && (
				<iframe
					title=""
					aria-hidden="true"
					tabIndex={-1}
					sandbox="allow-scripts"
					srcDoc={preview}
					data-ready={ready || undefined}
					onLoad={() => setReady(true)}
				/>
			)}
			{type && <span className="artifacts-catalog__type">{type}</span>}
		</div>
	);
}
