import { createContext, useContext, useSyncExternalStore } from "react";

export class TranscriptDisclosure {
	private choices = new Map<string, boolean>();
	private listeners = new Set<() => void>();
	get = (key: string): boolean | undefined => this.choices.get(key);
	set = (key: string, value: boolean | undefined): void => {
		if (this.get(key) === value) return;
		if (value === undefined) this.choices.delete(key);
		else this.choices.set(key, value);
		for (const listener of this.listeners) listener();
	};
	subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	};
}

export const TranscriptDisclosureContext = createContext<TranscriptDisclosure | null>(null);
export function useTranscriptDisclosure(key: string) {
	const store = useContext(TranscriptDisclosureContext);
	const value = useSyncExternalStore(
		store?.subscribe ?? (() => () => {}),
		() => store?.get(key),
		() => undefined,
	);
	return [value, (next: boolean | undefined) => store?.set(key, next)] as const;
}
