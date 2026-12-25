/**
 * The id an import proposes for a new server (#3398). An import's default id
 * comes from the document's name, so importing the same card or server.json
 * twice would propose an id the first import already took, and Add Server
 * would stay disabled until the user typed another. Proposing the next free
 * suffix (`weather-2`, `weather-3`, …) lets the second import just work. An
 * id the user types is never rewritten.
 */
export function nextFreeServerId(
  base: string,
  existingIds: readonly string[],
): string {
  if (base === "" || !existingIds.includes(base)) return base;
  let n = 2;
  while (existingIds.includes(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}
