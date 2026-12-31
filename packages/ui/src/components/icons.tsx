/*
 * Every glyph in the app comes from here, and this is the only file that names
 * the icon pack. Swapping packs later means editing this file and nothing else.
 *
 * Phosphor draws each weight by hand instead of scaling one stroke, so a mark
 * keeps the density it was drawn with. The chrome sits at `regular`, which is
 * 16 units of a 256 grid, or 6.25% of the rendered size. The hand-drawn glyphs
 * this replaces used 1.6 of a 24 grid, which is 6.7%. Small marks such as a
 * chevron sit at `bold`, 9.4%, because the glyphs they replace used 2 or more
 * of a 24 grid at 9 to 12 pixels. The two quiet buttons sit at `light`, 4.7%,
 * because their CSS used to thin the stroke to 1.3.
 *
 * Size comes from CSS. Phosphor only writes width and height attributes when a
 * `size` prop is given, and a CSS rule beats those attributes anyway, so the
 * existing `> svg { width: … }` rules still govern. Pass `size` only where no
 * CSS rule sets one.
 */

import type { Icon, IconProps, IconWeight } from "@phosphor-icons/react";
import { ArchiveIcon } from "@phosphor-icons/react/dist/csr/Archive";
import { ArrowClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowClockwise";
import { ArrowCounterClockwiseIcon } from "@phosphor-icons/react/dist/csr/ArrowCounterClockwise";
import { ArrowDownIcon } from "@phosphor-icons/react/dist/csr/ArrowDown";
import { ArrowLeftIcon } from "@phosphor-icons/react/dist/csr/ArrowLeft";
import { ArrowRightIcon } from "@phosphor-icons/react/dist/csr/ArrowRight";
import { ArrowSquareOutIcon } from "@phosphor-icons/react/dist/csr/ArrowSquareOut";
import { ArrowsInLineVerticalIcon } from "@phosphor-icons/react/dist/csr/ArrowsInLineVertical";
import { ArrowUpIcon } from "@phosphor-icons/react/dist/csr/ArrowUp";
import { BookmarksIcon } from "@phosphor-icons/react/dist/csr/Bookmarks";
import { BrainIcon } from "@phosphor-icons/react/dist/csr/Brain";
import { CaretDownIcon } from "@phosphor-icons/react/dist/csr/CaretDown";
import { CaretRightIcon } from "@phosphor-icons/react/dist/csr/CaretRight";
import { CaretUpIcon } from "@phosphor-icons/react/dist/csr/CaretUp";
import { ChartBarIcon } from "@phosphor-icons/react/dist/csr/ChartBar";
import { CheckIcon } from "@phosphor-icons/react/dist/csr/Check";
import { CheckSquareIcon } from "@phosphor-icons/react/dist/csr/CheckSquare";
import { CloudArrowUpIcon } from "@phosphor-icons/react/dist/csr/CloudArrowUp";
import { CloudSlashIcon } from "@phosphor-icons/react/dist/csr/CloudSlash";
import { CopyIcon } from "@phosphor-icons/react/dist/csr/Copy";
import { DesktopIcon } from "@phosphor-icons/react/dist/csr/Desktop";
import { DevicesIcon } from "@phosphor-icons/react/dist/csr/Devices";
import { DotsThreeIcon } from "@phosphor-icons/react/dist/csr/DotsThree";
import { DotsThreeVerticalIcon } from "@phosphor-icons/react/dist/csr/DotsThreeVertical";
import { DownloadSimpleIcon } from "@phosphor-icons/react/dist/csr/DownloadSimple";
import { FileIcon as PhosphorFileIcon } from "@phosphor-icons/react/dist/csr/File";
import { FileTextIcon } from "@phosphor-icons/react/dist/csr/FileText";
import { FolderIcon as PhosphorFolderIcon } from "@phosphor-icons/react/dist/csr/Folder";
import { FolderSimpleIcon } from "@phosphor-icons/react/dist/csr/FolderSimple";
import { GaugeIcon } from "@phosphor-icons/react/dist/csr/Gauge";
import { GearIcon } from "@phosphor-icons/react/dist/csr/Gear";
import { GitBranchIcon } from "@phosphor-icons/react/dist/csr/GitBranch";
import { GitCommitIcon } from "@phosphor-icons/react/dist/csr/GitCommit";
import { GitDiffIcon } from "@phosphor-icons/react/dist/csr/GitDiff";
import { GlobeSimpleIcon } from "@phosphor-icons/react/dist/csr/GlobeSimple";
import { HardDrivesIcon } from "@phosphor-icons/react/dist/csr/HardDrives";
import { LightningIcon } from "@phosphor-icons/react/dist/csr/Lightning";
import { ListIcon } from "@phosphor-icons/react/dist/csr/List";
import { ListChecksIcon } from "@phosphor-icons/react/dist/csr/ListChecks";
import { ListPlusIcon } from "@phosphor-icons/react/dist/csr/ListPlus";
import { MagnifyingGlassIcon } from "@phosphor-icons/react/dist/csr/MagnifyingGlass";
import { MinusIcon as PhosphorMinusIcon } from "@phosphor-icons/react/dist/csr/Minus";
import { PaperclipIcon } from "@phosphor-icons/react/dist/csr/Paperclip";
import { PencilSimpleIcon } from "@phosphor-icons/react/dist/csr/PencilSimple";
import { PlayIcon } from "@phosphor-icons/react/dist/csr/Play";
import { PlugIcon } from "@phosphor-icons/react/dist/csr/Plug";
import { PlusIcon as PhosphorPlusIcon } from "@phosphor-icons/react/dist/csr/Plus";
import { PushPinIcon } from "@phosphor-icons/react/dist/csr/PushPin";
import { QuestionIcon } from "@phosphor-icons/react/dist/csr/Question";
import { ShieldCheckIcon } from "@phosphor-icons/react/dist/csr/ShieldCheck";
import { SlidersHorizontalIcon } from "@phosphor-icons/react/dist/csr/SlidersHorizontal";
import { SparkleIcon } from "@phosphor-icons/react/dist/csr/Sparkle";
import { SquareIcon } from "@phosphor-icons/react/dist/csr/Square";
import { SquaresFourIcon } from "@phosphor-icons/react/dist/csr/SquaresFour";
import { StackIcon } from "@phosphor-icons/react/dist/csr/Stack";
import { TerminalWindowIcon } from "@phosphor-icons/react/dist/csr/TerminalWindow";
import { TextAlignLeftIcon } from "@phosphor-icons/react/dist/csr/TextAlignLeft";
import { TrashIcon as PhosphorTrashIcon } from "@phosphor-icons/react/dist/csr/Trash";
import { WindowsLogoIcon } from "@phosphor-icons/react/dist/csr/WindowsLogo";
import { WrenchIcon } from "@phosphor-icons/react/dist/csr/Wrench";
import { XIcon } from "@phosphor-icons/react/dist/csr/X";

/**
 * Binds one pack icon to one weight, so call sites never choose a weight and a
 * mark cannot drift between two places that draw the same thing.
 */
function glyph(Base: Icon, weight: IconWeight) {
	function Glyph(props: IconProps) {
		return <Base aria-hidden="true" weight={weight} {...props} />;
	}
	Glyph.displayName = `Glyph(${Base.displayName ?? "icon"})`;
	return Glyph;
}

/* Chrome: header buttons, pane tabs, panel fields. Rendered 13px to 17px. */
export const PlanGlyph = glyph(ListChecksIcon, "regular");
export const ArtifactGlyph = glyph(SquaresFourIcon, "regular");
export const CompactGlyph = glyph(ArrowsInLineVerticalIcon, "regular");
export const StatsGlyph = glyph(ChartBarIcon, "regular");
export const GaugeGlyph = glyph(GaugeIcon, "regular");
export const RefreshGlyph = glyph(ArrowClockwiseIcon, "regular");
export const ResetGlyph = glyph(ArrowCounterClockwiseIcon, "regular");
export const CloseGlyph = glyph(XIcon, "regular");
export const SearchGlyph = glyph(MagnifyingGlassIcon, "regular");
export const FolderGlyph = glyph(PhosphorFolderIcon, "regular");
/* A folder of sessions the user made, which is not one on disk. */
export const SessionFolderGlyph = glyph(BookmarksIcon, "regular");
export const FileGlyph = glyph(PhosphorFileIcon, "regular");
export const PasteGlyph = glyph(TextAlignLeftIcon, "regular");
export const BranchGlyph = glyph(GitBranchIcon, "regular");
export const PinGlyph = glyph(PushPinIcon, "regular");
/* What a folded run of tool calls did: see TurnFold. Search, edit and run reuse the glyphs above. */
export const ReadStepGlyph = glyph(FileTextIcon, "regular");
export const AskStepGlyph = glyph(QuestionIcon, "regular");
export const OtherStepGlyph = glyph(WrenchIcon, "regular");
/* The panel rail's three cells that had been drawn as text: `>_`, `◉` and `M`. */
export const TerminalGlyph = glyph(TerminalWindowIcon, "regular");
export const BrowserGlyph = glyph(GlobeSimpleIcon, "regular");
export const MemoryGlyph = glyph(BrainIcon, "regular");
export const SettingsGlyph = glyph(GearIcon, "regular");
export const ChangesGlyph = glyph(GitDiffIcon, "regular");
export const EditGlyph = glyph(PencilSimpleIcon, "regular");
export const AttachGlyph = glyph(PaperclipIcon, "regular");
export const SessionsGlyph = glyph(ListIcon, "regular");
export const ToolsGlyph = glyph(SquaresFourIcon, "regular");
export const StartGlyph = glyph(PlayIcon, "regular");
export const StopGlyph = glyph(SquareIcon, "fill");
export const QueueGlyph = glyph(ListPlusIcon, "regular");
export const InterjectGlyph = glyph(LightningIcon, "regular");
export const ProjectGlyph = glyph(StackIcon, "regular");
export const NewGlyph = glyph(PhosphorPlusIcon, "regular");
export const StageGlyph = glyph(PhosphorPlusIcon, "regular");
export const UnstageGlyph = glyph(PhosphorMinusIcon, "regular");
export const DiscardGlyph = glyph(PhosphorTrashIcon, "regular");
/*
 * The git footer's glyphs. Two are actions and four are status; the arrows serve as
 * both, so an ahead count and the push that clears it share one mark.
 */
export const AheadGlyph = glyph(ArrowUpIcon, "regular");
export const BehindGlyph = glyph(ArrowDownIcon, "regular");
export const StagedGlyph = glyph(CheckSquareIcon, "regular");
export const StagedEmptyGlyph = glyph(SquareIcon, "regular");
export const UnpublishedGlyph = glyph(CloudSlashIcon, "regular");
export const PublishGlyph = glyph(CloudArrowUpIcon, "regular");
export const CommitGlyph = glyph(GitCommitIcon, "regular");

/*
 * The phone's bars and sheets, where a glyph sits beside a written label and a finger
 * has to find it. Rendered 18px to 22px.
 */
export const BackGlyph = glyph(ArrowLeftIcon, "regular");
export const ForwardGlyph = glyph(ArrowRightIcon, "regular");
export const ExternalGlyph = glyph(ArrowSquareOutIcon, "regular");
export const DownloadGlyph = glyph(DownloadSimpleIcon, "regular");
export const SendUpGlyph = glyph(ArrowUpIcon, "bold");
export const MoreVerticalGlyph = glyph(DotsThreeVerticalIcon, "bold");
export const CopyGlyph = glyph(CopyIcon, "regular");
export const ArchiveGlyph = glyph(ArchiveIcon, "regular");
export const DeleteGlyph = glyph(PhosphorTrashIcon, "regular");
export const ApprovalsGlyph = glyph(ShieldCheckIcon, "regular");
export const ServicesGlyph = glyph(PlugIcon, "regular");
export const ModelGlyph = glyph(SparkleIcon, "regular");
export const DevicesGlyph = glyph(DevicesIcon, "regular");
export const PcGlyph = glyph(DesktopIcon, "regular");
export const WindowsGlyph = glyph(WindowsLogoIcon, "regular");
export const ServerGlyph = glyph(HardDrivesIcon, "regular");

/* What a session belongs to, filled because its colour has to show: see PlaceMark. */
export const ProjectMarkGlyph = glyph(StackIcon, "fill");
export const FolderMarkGlyph = glyph(FolderSimpleIcon, "fill");
export const PcMarkGlyph = glyph(DesktopIcon, "fill");

/* Small marks: chevrons, ticks, row menus. Rendered 9px to 13px. */
export const CaretDownGlyph = glyph(CaretDownIcon, "bold");
export const CaretUpGlyph = glyph(CaretUpIcon, "bold");
export const CaretRightGlyph = glyph(CaretRightIcon, "bold");
export const CheckGlyph = glyph(CheckIcon, "bold");
export const MoreGlyph = glyph(DotsThreeIcon, "bold");
export const AddInlineGlyph = glyph(PhosphorPlusIcon, "bold");
export const DismissGlyph = glyph(XIcon, "bold");

export function GitHubGlyph() {
	return (
		<svg
			viewBox="0 0 24 24"
			width="16"
			height="16"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.5"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M8 19c-4 1-4-2-6-2m14 5v-4a3 3 0 0 0-1-2.4c3-.3 6-1.5 6-6a4.5 4.5 0 0 0-1.2-3.1 4 4 0 0 0-.1-3.1S18.5 3 16 4.6a14 14 0 0 0-8 0C5.5 3 4.3 3.4 4.3 3.4a4 4 0 0 0-.1 3.1A4.5 4.5 0 0 0 3 9.6c0 4.5 3 5.7 6 6A3 3 0 0 0 8 18v4" />
		</svg>
	);
}
export function GitHubClockGlyph() {
	return (
		<svg
			viewBox="0 0 16 16"
			width="14"
			height="14"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			aria-hidden="true"
		>
			<circle cx="8" cy="8" r="6" />
			<path d="M8 4v4l2.5 1.5" />
		</svg>
	);
}
export function GitHubCommentGlyph() {
	return (
		<svg
			viewBox="0 0 16 16"
			width="14"
			height="14"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			aria-hidden="true"
		>
			<path d="M3 2.5h10a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H7l-4 3v-3H2a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1Z" />
		</svg>
	);
}
export function GitHubWrenchGlyph() {
	return (
		<svg
			viewBox="0 0 16 16"
			width="14"
			height="14"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.4"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<path d="M14 5a4 4 0 0 1-5.5 4.2L4 14a1.5 1.5 0 0 1-2-2l4.8-4.5A4 4 0 0 1 11 2l-2 2 2 2 2-2Z" />
		</svg>
	);
}

/* The one quiet button whose CSS used to thin the stroke to 1.3. */
export const DisplayGlyph = glyph(SlidersHorizontalIcon, "light");
