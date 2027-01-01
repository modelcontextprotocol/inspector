/**
 * The form fields of one remote's inputs (#3367): its URL variables and its
 * headers, each rendered by the control the card declares (a select for
 * `choices`, a masked field for `isSecret`, a number or a switch for its
 * `format`), plus the values the card fixes, shown read-only. A fixed
 * variable sits in the section `remoteForm` assigns it, so one only a header
 * template references is listed with the headers (#3401).
 *
 * The single-field control is exported for the registry import's package
 * arguments, which take the same controls (#3431).
 *
 * Shared by the Server Card import and the registry `server.json` import,
 * whose remotes have the same shape. Dumb: the field list comes from
 * `remoteForm` in `core/extension/server-card/remoteInputs.ts`, and every edit
 * goes back out through `onChange`.
 */

import type { ChangeEvent } from "react";
import {
  Alert,
  Code,
  Group,
  NumberInput,
  PasswordInput,
  Select,
  Stack,
  Switch,
  Text,
  TextInput,
  Title,
} from "@mantine/core";
import type {
  FixedInput,
  FixedVariable,
  RemoteField,
} from "@inspector/core/extension/server-card/remoteInputs.js";

/** A field with the value the form currently holds. */
export interface RemoteFieldView extends RemoteField {
  value: string;
}

export interface RemoteInputFieldsProps {
  fields: RemoteFieldView[];
  fixedVariables: FixedVariable[];
  fixedHeaders: FixedInput[];
  warnings: string[];
  onChange: (key: string, value: string) => void;
}

const SectionStack = Stack.withProps({ gap: "sm" });

const FixedRow = Group.withProps({ gap: "xs", wrap: "nowrap" });

const FixedNote = Text.withProps({ size: "sm", c: "dimmed" });

const WarningAlert = Alert.withProps({ variant: "warning" });

const WarningText = Text.withProps({ size: "sm" });

/** What the control needs of a field, wherever the input was declared. */
export type InputFieldView = Omit<
  RemoteFieldView,
  "path" | "section" | "initialValue"
>;

interface FieldProps {
  field: InputFieldView;
  onChange: (key: string, value: string) => void;
}

/** One input, as the control its declaration asks for. */
export function RemoteFieldInput({ field, onChange }: FieldProps) {
  const setValue = (value: string) => onChange(field.key, value);
  // NumberInput reports a number, or a string while the text is partial.
  const setNumber = (value: string | number) => setValue(String(value));
  const setChecked = (event: ChangeEvent<HTMLInputElement>) =>
    setValue(String(event.currentTarget.checked));
  const common = {
    label: field.label,
    description: field.description,
    withAsterisk: field.required,
  };
  switch (field.control) {
    case "select":
      return (
        <Select
          {...common}
          data={field.choices ?? []}
          value={field.value === "" ? null : field.value}
          onChange={(value) => setValue(value ?? "")}
          placeholder={field.placeholder}
        />
      );
    case "password":
      return (
        <PasswordInput
          {...common}
          value={field.value}
          onChange={(e) => setValue(e.currentTarget.value)}
          placeholder={field.placeholder}
        />
      );
    case "number":
      return (
        <NumberInput
          {...common}
          value={field.value}
          onChange={setNumber}
          placeholder={field.placeholder}
        />
      );
    case "boolean":
      return (
        <Switch
          label={field.label}
          description={field.description}
          checked={field.value === "true"}
          onChange={setChecked}
        />
      );
    case "text":
      return (
        <TextInput
          {...common}
          value={field.value}
          onChange={(e) => setValue(e.currentTarget.value)}
          placeholder={field.placeholder}
        />
      );
  }
}

function FixedInputRow({ input }: { input: FixedInput }) {
  return (
    <FixedRow>
      <Code>{`${input.name}: ${input.value}`}</Code>
      <FixedNote>(fixed by the card)</FixedNote>
    </FixedRow>
  );
}

export function RemoteInputFields({
  fields,
  fixedVariables,
  fixedHeaders,
  warnings,
  onChange,
}: RemoteInputFieldsProps) {
  const variables = fields.filter((field) => field.section === "variable");
  const headers = fields.filter((field) => field.section === "header");
  const fixedUrl = fixedVariables.filter(
    (fixed) => fixed.section === "variable",
  );
  const fixedInHeaders = fixedVariables.filter(
    (fixed) => fixed.section === "header",
  );
  return (
    <SectionStack>
      {(variables.length > 0 || fixedUrl.length > 0) && (
        <>
          <Title order={5}>URL Variables:</Title>
          {variables.map((field) => (
            <RemoteFieldInput
              key={field.key}
              field={field}
              onChange={onChange}
            />
          ))}
          {fixedUrl.map((variable) => (
            <FixedInputRow key={variable.name} input={variable} />
          ))}
        </>
      )}
      {(headers.length > 0 ||
        fixedHeaders.length > 0 ||
        fixedInHeaders.length > 0) && (
        <>
          <Title order={5}>Headers:</Title>
          {headers.map((field) => (
            <RemoteFieldInput
              key={field.key}
              field={field}
              onChange={onChange}
            />
          ))}
          {fixedHeaders.map((header) => (
            <FixedInputRow key={header.name} input={header} />
          ))}
          {fixedInHeaders.map((variable) => (
            <FixedInputRow key={variable.name} input={variable} />
          ))}
        </>
      )}
      {warnings.map((warning) => (
        <WarningAlert key={warning}>
          <WarningText>{warning}</WarningText>
        </WarningAlert>
      ))}
    </SectionStack>
  );
}
