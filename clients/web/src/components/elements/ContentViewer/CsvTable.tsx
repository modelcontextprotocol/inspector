/**
 * Table preview for a `text/csv` resource, capped at `MAX_ROWS` and falling
 * back to the raw text when it does not parse as a table. See the comment above
 * `CsvTableProps`.
 */

import { Code, Table } from "@mantine/core";
import { useMemo } from "react";
import Papa from "papaparse";

/**
 * Render CSV text as a Mantine `Table`. Parsed with papaparse in header mode;
 * only the first {@link MAX_ROWS} rows are shown to keep large files cheap. When
 * the text doesn't parse as a header-bearing table (no detected columns), the
 * raw text is shown in a plain wrapping `Code` block instead of throwing.
 */
export interface CsvTableProps {
  /** The CSV document text. */
  text: string;
}

/** Cap rendered rows so a huge CSV doesn't mount thousands of DOM nodes. */
export const MAX_ROWS = 100;

const PlainCode = Code.withProps({ block: true, variant: "wrapping" });

const CsvGrid = Table.withProps({
  striped: true,
  highlightOnHover: true,
  withTableBorder: true,
  withColumnBorders: true,
});

interface ParsedCsv {
  fields: string[];
  rows: string[][];
  /** Total parsed row count, before the {@link MAX_ROWS} display cap. */
  total: number;
}

function parseCsv(text: string): ParsedCsv | null {
  const result = Papa.parse<Record<string, string>>(text, {
    header: true,
    skipEmptyLines: true,
  });
  const fields = result.meta.fields ?? [];
  if (fields.length === 0 || result.data.length === 0) {
    return null;
  }
  const rows = result.data
    .slice(0, MAX_ROWS)
    .map((row) => fields.map((field) => row[field] ?? ""));
  return { fields, rows, total: result.data.length };
}

export function CsvTable({ text }: CsvTableProps) {
  const parsed = useMemo(() => parseCsv(text), [text]);

  if (!parsed) {
    return <PlainCode>{text}</PlainCode>;
  }

  const truncated = parsed.total > MAX_ROWS;
  return (
    <CsvGrid>
      {truncated && (
        <Table.Caption>
          {`Showing first ${MAX_ROWS} of ${parsed.total} rows`}
        </Table.Caption>
      )}
      <Table.Thead>
        <Table.Tr>
          {parsed.fields.map((field) => (
            <Table.Th key={field}>{field}</Table.Th>
          ))}
        </Table.Tr>
      </Table.Thead>
      <Table.Tbody>
        {parsed.rows.map((row, rowIndex) => (
          <Table.Tr key={rowIndex}>
            {row.map((cell, cellIndex) => (
              <Table.Td key={cellIndex}>{cell}</Table.Td>
            ))}
          </Table.Tr>
        ))}
      </Table.Tbody>
    </CsvGrid>
  );
}
