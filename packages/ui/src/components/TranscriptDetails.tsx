import { type ComponentProps, useEffect, useRef } from "react";
import { useTranscriptDisclosure } from "../lib/transcript-disclosure.ts";

export function TranscriptDetails({
	disclosureKey,
	open,
	defaultOpen,
	...props
}: ComponentProps<"details"> & { disclosureKey: string; defaultOpen?: boolean }) {
	const [choice, save] = useTranscriptDisclosure(disclosureKey);
	const ref = useRef<HTMLDetailsElement>(null);
	const effective = open || (choice ?? defaultOpen) || undefined;
	useEffect(() => {
		if (ref.current) ref.current.open = effective === true;
	}, [effective]);
	return (
		<details
			{...props}
			ref={ref}
			open={effective}
			onClick={(event) => {
				const summary = (event.target as Element).closest("summary");
				if (summary?.parentElement !== event.currentTarget || !event.isTrusted) return;
				event.preventDefault();
				const next = !event.currentTarget.open;
				event.currentTarget.open = next;
				save(next);
			}}
		/>
	);
}
