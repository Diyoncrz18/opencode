export * as ConfigJsonc from "./jsonc"

import { createScanner, parseTree, type JSONPath, type Node } from "jsonc-parser"

/**
 * Removes the properties along `paths` that a later duplicate overrides. Parsing uses the last duplicate, but
 * `modify()` edits the first, so an edit would land in a value that never takes effect.
 */
export function removeOverridden(text: string, paths: readonly JSONPath[]) {
  const root = parseTree(text)
  // Start at the end of the file so that the offsets of the remaining properties stay valid.
  const overridden = [...new Set(paths.flatMap((path) => findOverridden(root, path)))].sort(
    (a, b) => b.offset - a.offset,
  )
  return {
    text: overridden.reduce(removeProperty, text),
    keys: overridden.map((property) => property.children?.[0]?.value),
  }
}

function findOverridden(object: Node | undefined, path: JSONPath): Node[] {
  if (!path.length) return []
  const matches = object?.children?.filter((property) => property.children?.[0]?.value === path[0]) ?? []
  return [...matches.slice(0, -1), ...findOverridden(matches.at(-1)?.children?.[1], path.slice(1))]
}

export function removeProperty(text: string, property: Node) {
  const properties = property.parent?.children ?? []
  const index = properties.indexOf(property)
  const end = property.offset + property.length
  const next = properties[index + 1]
  if (next) {
    const comma = findComma(text, end, next.offset)
    if (comma !== undefined) return text.slice(0, property.offset) + text.slice(end, comma) + text.slice(comma + 1)
  }
  const previous = properties[index - 1]
  if (previous) {
    const comma = findComma(text, previous.offset + previous.length, property.offset)
    if (comma !== undefined) return text.slice(0, comma) + text.slice(comma + 1, property.offset) + text.slice(end)
  }
  const comma = findComma(text, end, (property.parent?.offset ?? 0) + (property.parent?.length ?? 0))
  if (comma !== undefined) return text.slice(0, property.offset) + text.slice(end, comma) + text.slice(comma + 1)
  return text.slice(0, property.offset) + text.slice(end)
}

function findComma(text: string, start: number, end: number) {
  const scanner = createScanner(text, false)
  scanner.setPosition(start)
  while (true) {
    scanner.scan()
    const offset = scanner.getTokenOffset()
    if (scanner.getTokenLength() === 0 || offset >= end) return
    if (text[offset] === ",") return offset
  }
}
