import type { SessionExperience, SessionSummary } from "@mica/protocol";

export function sessionExperience(session?: Pick<SessionSummary, "experience">): SessionExperience {
	return session?.experience ?? "code";
}

export function readExperience(): SessionExperience {
	try {
		return localStorage.getItem("mica.experience") === "chat" ? "chat" : "code";
	} catch {
		return "code";
	}
}

export function rememberExperience(experience: SessionExperience, sessionId?: string | null): void {
	try {
		localStorage.setItem("mica.experience", experience);
		if (sessionId !== undefined) {
			if (sessionId === null) localStorage.removeItem(`mica.selection.${experience}`);
			else localStorage.setItem(`mica.selection.${experience}`, sessionId);
		}
	} catch {}
}

export function rememberedSession(
	experience: SessionExperience,
	sessions: readonly SessionSummary[],
): string | null {
	try {
		const id = localStorage.getItem(`mica.selection.${experience}`);
		return sessions.some(
			(session) => session.id === id && sessionExperience(session) === experience,
		)
			? id
			: null;
	} catch {
		return null;
	}
}
