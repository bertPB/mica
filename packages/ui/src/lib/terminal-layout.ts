export type TerminalGeometry = {
	cols: number;
	rows: number;
};

export function settledTerminalGeometry(
	terminal: TerminalGeometry,
	panel: { width: number; height: number },
	motion?: "entering" | "leaving",
): TerminalGeometry | null {
	if (
		motion !== undefined ||
		!Number.isFinite(panel.width) ||
		!Number.isFinite(panel.height) ||
		panel.width <= 0 ||
		panel.height <= 0 ||
		!Number.isFinite(terminal.cols) ||
		!Number.isFinite(terminal.rows) ||
		terminal.cols < 2 ||
		terminal.rows < 1
	) {
		return null;
	}
	return { cols: terminal.cols, rows: terminal.rows };
}
