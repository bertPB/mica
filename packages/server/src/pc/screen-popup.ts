/**
 * Reads an open list that the driver leaves out: a window of the app that has the focus but is
 * neither a menu nor owned by the window it belongs to.
 *
 * It goes through PowerShell, so that it needs no new runner. That takes about a second, so ask
 * only when the driver says that no window has the focus.
 */
import type { PcOperation } from "@mica/protocol";
import { type DriverNode, DriverNodeSchema, type DriverWindow } from "./screen-view.ts";

/** Windows' names for what the driver calls differently. */
const ROLES: Record<string, string> = {
	listitem: "option",
	list: "listbox",
	edit: "textfield",
	text: "statictext",
};

/**
 * Prints nothing when what has the focus is of another process, or is a window the driver knows: the
 * list may close, or a dialog may open, before this looks.
 */
export const popupOperation = (pid: number, known: readonly DriverWindow[]): PcOperation => ({
	op: "shell",
	cwd: "C:\\",
	timeoutMs: 10_000,
	command: `$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$A = [Windows.Automation.AutomationElement]
$isSelected = [Windows.Automation.SelectionItemPattern]::IsSelectedProperty
$walker = [Windows.Automation.TreeWalker]::RawViewWalker
$window = $A::FocusedElement
while (($parent = $walker.GetParent($window)) -and $parent -ne $A::RootElement) { $window = $parent }
if ($window.Current.ProcessId -ne ${pid} -or 'w-' + $window.Current.NativeWindowHandle -in ${known.map(({ id }) => `'${id}'`).join(", ")}) { exit }
$cache = New-Object Windows.Automation.CacheRequest
foreach ($property in $A::ControlTypeProperty, $A::NameProperty, $A::BoundingRectangleProperty, $A::IsOffscreenProperty, $A::IsEnabledProperty, $isSelected) { $cache.Add($property) }
function Read-Node($element) {
  $states = @(
    if ($element.GetCachedPropertyValue($isSelected) -eq $true) { 'selected' }
    if ($element.Cached.IsOffscreen) { 'offscreen' }
    if (!$element.Cached.IsEnabled) { 'disabled' }
  )
  $node = @{ role = $element.Cached.ControlType.ProgrammaticName.Substring(12).ToLower(); name = $element.Cached.Name; states = $states }
  $box = $element.Cached.BoundingRectangle
  if (!$box.IsEmpty) { $node.bounds = @{ x = $box.X; y = $box.Y; width = $box.Width; height = $box.Height } }
  $node
}
$tree = Read-Node $window.GetUpdatedCache($cache)
$active = $cache.Activate()
$tree.children = @($window.FindAll('Descendants', [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { Read-Node $_ })
ConvertTo-Json $tree -Compress -Depth 5`,
});

export function popupOf(output: string): DriverNode | undefined {
	let printed: unknown;
	try {
		printed = JSON.parse(output);
	} catch {
		return undefined;
	}
	const { data } = DriverNodeSchema.safeParse(printed);
	if (!data) return undefined;
	const nodes = data.children ?? [];
	const items = new Set(nodes.filter(({ role }) => role !== "text").map(({ name }) => name));
	return {
		...data,
		children: nodes
			// The text in an item says its name again.
			.filter(({ role, name }) => role !== "text" || !items.has(name))
			.map((node) => ({ ...node, role: ROLES[node.role] ?? node.role })),
	};
}
