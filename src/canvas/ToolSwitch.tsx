// The whiteboard's switch: what a drag on the empty board does (docs/architecture/canvas.md#selecting-several).

import type { BoardTool } from './useBoxSelect';

const TOOLS: [BoardTool, string, string][] = [
  // What each is on a narrow board: four arrows, and a dashed box.
  ['move', 'Move view', 'M8 1v14M1 8h14M6 3l2-2 2 2M6 13l2 2 2-2M3 6L1 8l2 2M13 6l2 2-2 2'],
  ['select', 'Select', 'M2 5V2h3M7 2h2M11 2h3v3M14 7v2M14 11v3h-3M9 14H7M5 14H2v-3M2 9V7'],
];

export function ToolSwitch({ tool, onPick }: { tool: BoardTool; onPick: (tool: BoardTool) => void }) {
  return (
    <div className="tool-switch" role="group" aria-label="What a drag on the empty board does">
      {TOOLS.map(([id, name, icon]) => (
        <button key={id} className="small" aria-pressed={tool === id} aria-label={name} title={name} onClick={() => onPick(id)}>
          <span className="word">{name}</span>
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d={icon} />
          </svg>
        </button>
      ))}
    </div>
  );
}
