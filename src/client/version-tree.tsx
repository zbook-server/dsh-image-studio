/**
 * The editor's version tree: one thumbnail per version, laid out with the
 * original on the left, each version one column right of its parent, and a
 * new lane for every branch. The path from the original to the shown version
 * is highlighted, and clicking a thumbnail shows that version.
 */

import { Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { EditVersion } from './history.ts'
import css from './ImageStudio.module.css'

/** Grid position of one version: `column` is its depth below the original, `lane` its branch row. */
export interface TreeCell {
  readonly column: number
  readonly lane: number
}

/** Positions of every version by version number, and the number of lanes (one per branch tip). */
export interface TreeLayout {
  readonly cells: ReadonlyMap<number, TreeCell>
  readonly lanes: number
}

const COLUMN = 64
const LANE = 42
const THUMB_WIDTH = 52
const THUMB_HEIGHT = 34
const PAD = 4

/**
 * Lay the versions out as a tree. A first child continues its parent's lane;
 * each later child opens the next free lane, below every lane its earlier
 * siblings' subtrees use.
 * @param versions - one image's versions in creation order, the original first.
 * @returns a cell per version number, and the lane count (0 for no versions).
 */
export function layoutVersions(versions: readonly EditVersion[]): TreeLayout {
  const cells = new Map<number, TreeCell>()
  let last = -1
  const place = (number: number, column: number, lane: number): void => {
    cells.set(number, { column, lane })
    last = Math.max(last, lane)
    let first = true
    for (const child of versions) {
      if (child.parent !== number) continue
      place(child.number, column + 1, first ? lane : last + 1)
      first = false
    }
  }
  for (const root of versions) {
    if (root.parent === null) place(root.number, 0, 0)
  }
  return { cells, lanes: last + 1 }
}

function onPath(versions: readonly EditVersion[], shown: number): ReadonlySet<number> {
  const path = new Set<number>()
  for (let at: number | null = shown; at !== null; at = versions.find(version => version.number === at)?.parent ?? null) path.add(at)
  return path
}

/**
 * Render the version tree.
 * @param props.versions - one image's versions in creation order.
 * @param props.shown - number of the shown version.
 * @param props.onSelect - shows a version by number; absent while the editor is busy.
 * @param props.label - accessible name of the tree.
 * @param props.name - accessible name and tooltip of one version.
 * @returns the scrollable tree.
 */
export function VersionTree({ versions, shown, onSelect, label, name }: {
  readonly versions: readonly EditVersion[]
  readonly shown: number
  readonly onSelect: ((number: number) => void) | undefined
  readonly label: string
  readonly name: (version: EditVersion) => string
}) {
  const { cells, lanes } = layoutVersions(versions)
  const path = onPath(versions, shown)
  const columns = Math.max(0, ...[...cells.values()].map(cell => cell.column)) + 1
  const at = (cell: TreeCell) => ({ x: PAD + cell.column * COLUMN, y: PAD + cell.lane * LANE })
  return (
    <div className={css.tree} role="group" aria-label={label}>
      <div
        className={css.treeCanvas}
        style={{ width: PAD * 2 + (columns - 1) * COLUMN + THUMB_WIDTH, height: PAD * 2 + (lanes - 1) * LANE + THUMB_HEIGHT }}
      >
        <svg className={css.treeEdges} aria-hidden="true">
          {versions.map((version) => {
            if (version.parent === null) return null
            const from = at(cells.get(version.parent) as TreeCell)
            const to = at(cells.get(version.number) as TreeCell)
            const x1 = from.x + THUMB_WIDTH
            const y1 = from.y + THUMB_HEIGHT / 2
            const y2 = to.y + THUMB_HEIGHT / 2
            const middle = (x1 + to.x) / 2
            return (
              <path
                key={version.url}
                className={css.treeEdge}
                data-path={path.has(version.number)}
                d={`M${x1} ${y1} C${middle} ${y1} ${middle} ${y2} ${to.x} ${y2}`}
              />
            )
          })}
        </svg>
        {versions.map((version) => {
          const { x, y } = at(cells.get(version.number) as TreeCell)
          return (
            <Tooltip key={version.url} label={name(version)} side="top" portal>
              <button
                type="button"
                className={css.treeNode}
                style={{ left: x, top: y, width: THUMB_WIDTH, height: THUMB_HEIGHT }}
                data-path={path.has(version.number)}
                aria-label={name(version)}
                aria-current={version.number === shown ? 'true' : undefined}
                disabled={onSelect === undefined}
                onClick={() => { onSelect?.(version.number) }}
              >
                <img src={version.url} alt="" />
                <span className={css.treeNumber}>{version.number}</span>
              </button>
            </Tooltip>
          )
        })}
      </div>
    </div>
  )
}
