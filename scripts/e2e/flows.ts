// User flows, one per automated row of docs/plan/feature-matrix.md (the ids match). Each flow
// drives the app through real renderer input and checks what a user would see; the same flow runs
// on every platform listed in `platforms`. Flows run in order on one fresh profile per platform,
// and each makes its own notes, so they don't depend on each other's leftovers.

import { agentSwitchFlows } from './flows/agentSwitch';
import { contextMenusFlows } from './flows/contextMenus';
import { desktopShellFlows } from './flows/desktopShell';
import { durabilityAndEditorFlows } from './flows/durabilityAndEditor';
import { editorCoreFlows } from './flows/editorCore';
import { boardGroupFlows } from './flows/boardGroup';
import { boardLinkDeleteFlows } from './flows/boardLinkDelete';
import { boardLinkToFlows } from './flows/boardLinkTo';
import { boardLinkDragFlows } from './flows/boardLinkDrag';
import { boardLinkHubFlows } from './flows/boardLinkHub';
import { boardRemoveFlows } from './flows/boardRemove';
import { boardNewNoteFlows } from './flows/boardNewNote';
import { boardResizeFlows } from './flows/boardResize';
import { boardSelectFlows } from './flows/boardSelect';
import { dragCancelFlows } from './flows/dragCancel';
import { farBoardFlows } from './flows/farBoard';
import type { Flow } from './flows/helpers';
import { linkingAndPasteFlows } from './flows/linkingAndPaste';
import { linksAndInspectorFlows } from './flows/linksAndInspector';
import { listSearchFoldersFlows } from './flows/listSearchFolders';
import { movedBlocksFlows } from './flows/movedBlocks';
import { oneTabFlows } from './flows/oneTab';
import { outlineAndBlocksFlows } from './flows/outlineAndBlocks';
import { startupAndTransferFlows } from './flows/startupAndTransfer';
import { trashAndScaleFlows } from './flows/trashAndScale';
import { typedAheadFlows } from './flows/typedAhead';
import { undoAndBoardFlows } from './flows/undoAndBoard';
import { whiteboardCoreFlows } from './flows/whiteboardCore';

export { EXPECTED_PROBLEMS } from './flows/desktopShell';
export { reload, selectFlows, waitReady, type Flow } from './flows/helpers';

export const flows: Flow[] = [
  ...startupAndTransferFlows,
  ...editorCoreFlows,
  ...linksAndInspectorFlows,
  ...whiteboardCoreFlows,
  ...linkingAndPasteFlows,
  ...trashAndScaleFlows,
  ...outlineAndBlocksFlows,
  ...undoAndBoardFlows,
  ...farBoardFlows,
  ...dragCancelFlows,
  ...boardSelectFlows,
  ...boardGroupFlows,
  ...boardRemoveFlows,
  ...boardResizeFlows,
  ...boardNewNoteFlows,
  ...boardLinkToFlows,
  ...boardLinkDragFlows,
  ...boardLinkHubFlows,
  ...boardLinkDeleteFlows,
  ...typedAheadFlows,
  ...durabilityAndEditorFlows,
  ...listSearchFoldersFlows,
  ...movedBlocksFlows,
  ...contextMenusFlows,
  ...oneTabFlows,
  ...agentSwitchFlows,
  ...desktopShellFlows,
];
