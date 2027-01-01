/**
 * Generates an input form from a JSON Schema, used for tool arguments,
 * elicitation forms and event subscription arguments. It covers strings,
 * numbers, enums, nested objects, arrays and root `oneOf`/`anyOf`, plus an
 * "Edit as JSON" mode, and reports drafts that cannot be sent (unparseable
 * JSON, unrepresentable numbers) so callers can gate submission. See
 * `SchemaFormProps` below for the reset and validity contracts.
 */

import {
  Button,
  Checkbox,
  Group,
  Input,
  MultiSelect,
  NumberInput,
  Paper,
  Select,
  Stack,
  Switch,
  Text,
  rem,
  Textarea,
  type TextareaProps,
  TextInput,
} from "@mantine/core";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
} from "react";
import { ClearButton } from "../../elements/ClearButton/ClearButton";
import { EnlargeButton } from "../../elements/EnlargeButton/EnlargeButton";
import { JsonEditor } from "../../elements/JsonEditor/JsonEditor";
import {
  compactJsonValue,
  formatJsonValue,
  CONST_UNSENDABLE_ERROR,
  JSON_TOO_DEEP_DRAFT_ERROR,
  JSON_TOO_DEEP_NOTICE,
} from "../../../utils/jsonFormat";
import {
  checkSerializableDraft,
  duplicateKeyError,
  findDuplicateObjectKey,
  findUnsendableNumberLiteral,
  isJsonObject,
  unsendableNumberError,
} from "../../../utils/jsonObjectDraft";
import { useValueChange } from "../../../hooks/useValueChange";
import {
  coercedArgumentNames,
  coercedArgumentsError,
} from "@inspector/core/json/jsonUtils.js";
import type {
  InspectorFormSchema,
  JsonSchemaConst,
} from "../../../utils/jsonUtils";
import { isStringEnum } from "@inspector/core/json/nullableUnion.js";
import { MAX_DEPTH } from "@inspector/core/json/localRefs.js";
import {
  declaresAnyFields,
  resolveRootUnion,
  selectBranchIndex,
} from "@inspector/core/json/rootUnion.js";
import {
  applySchemaConstants,
  collectSchemaDefaults,
  readFieldSchema,
  seedSchemaValues,
  withReadableKeywords,
} from "../../../utils/jsonUtils";

const FieldLabel = Text.withProps({
  fw: 500,
  size: "sm",
});

const FieldDescription = Text.withProps({
  size: "xs",
  c: "dimmed",
});

// Shown for a root union this form cannot offer as fields, when the root has
// fields of its own and would otherwise look complete.
const DECLINED_UNION_NOTE =
  'These arguments must also match one of several shapes that cannot be shown as fields here. Turn on "Edit as JSON" to fill them in.';
const DeclinedUnionNote = Text.withProps({ size: "sm", c: "dimmed" });

// Added to the description of a field nested too deeply to get its own form.
const DEFAULTS_NOT_FILLED_NOTE =
  "Defaults inside this field are not filled in, because it is nested too deeply.";

// Nested forms stop indenting at this level. A form can nest MAX_DEPTH deep, and
// indenting every level leaves the innermost fields one letter wide.
const MAX_INDENTED_DEPTH = 10;

// Indented column for a nested object's sub-fields.
const IndentedStack = Stack.withProps({ gap: "sm", pl: "md" });

// The pickers for a field whose schema enumerates its values (#2982). An enum
// can run to hundreds of entries, so both filter as you type — Mantine's
// default filter, a case-insensitive substring match on the option label. The
// typed text only narrows the list: `onChange` still reports nothing but the
// schema's own options, so it can never reach the submitted arguments.
const NO_MATCHING_OPTIONS = "No matching options";
const EnumSelect = Select.withProps({
  searchable: true,
  nothingFoundMessage: NO_MATCHING_OPTIONS,
});
const EnumMultiSelect = MultiSelect.withProps({
  searchable: true,
  nothingFoundMessage: NO_MATCHING_OPTIONS,
});

// The picker for a root `oneOf`/`anyOf` (#2123). Not clearable: one branch is
// always in effect, so "no branch" is not a state the arguments can be in.
const BranchSelect = Select.withProps({
  label: "Variant",
  description: "This tool accepts one of several argument shapes.",
  allowDeselect: false,
});

// The "Edit as JSON" flip for the whole arguments object (#2151). Right-aligned
// on its own row so it reads as a mode for the form rather than as its first
// field.
const RawJsonSwitch = Switch.withProps({
  label: "Edit as JSON",
  size: "sm",
  labelPosition: "left",
});

// A string field after its enlarge button has been used (#2042). `autosize`
// grows it with the text rather than fixing a height the value may not fit, and
// `maxRows` caps that growth so a long value scrolls inside the field instead of
// pushing the rest of the form off screen.
const MultilineStringInput = Textarea.withProps({
  autosize: true,
  minRows: 3,
  maxRows: 12,
  rightSectionPointerEvents: "auto",
});

// A required `const` field: there is nothing to decide, so it is shown with the
// required marker and cannot be edited.
const ConstTextInput = TextInput.withProps({
  withAsterisk: true,
  readOnly: true,
});

/**
 * A string field that has just been enlarged (#2042).
 *
 * Exists only to take focus on mount. This component mounts as a direct
 * consequence of the user enlarging the field — and whichever control they used
 * unmounts in the same commit, taking the focused element with it. Without this,
 * the user is left with focus on the document body, and the next Tab restarts
 * from the top of the page rather than continuing through the form.
 *
 * `caretAt` says where the caret goes. The keyboard route passes one, because
 * Enter inserts a newline at the user's selection and the caret belongs just
 * after it (#2138). Pointer activation passes none: a click carries no
 * meaningful position, so the caret falls to the end of whatever was already
 * typed — focusing a pre-filled text control does not agree across browsers on
 * where it lands, and the one answer that is never right is "before the text
 * the user just wrote".
 */
function EnlargedStringField({
  caretAt,
  ...props
}: TextareaProps & { caretAt?: number }) {
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // Layout, not passive: a passive effect runs after paint, so the browser would
  // present at least one frame with focus on the document body — long enough for
  // a fast Tab to land somewhere else entirely.
  useLayoutEffect(() => {
    const node = inputRef.current;
    /* v8 ignore next -- an effect runs after mount, so the ref is always set */
    if (!node) return;
    node.focus();
    const caret = caretAt ?? node.value.length;
    node.setSelectionRange(caret, caret);
  }, [caretAt]);

  return <MultilineStringInput {...props} ref={inputRef} />;
}

// Holds the buttons a string field stacks in its `rightSection`. `nowrap` keeps
// them on one line inside a section only wide enough for the two.
const FieldActions = Group.withProps({ gap: 2, wrap: "nowrap" });

// Width of the string field's right section, which Mantine takes as a number it
// cannot derive from its content. Built from the parts rather than written as a
// pixel total, so it stays right if a button or the gap changes, and emitted as
// `rem` so it tracks a user's root font size rather than pinning to CSS pixels.
// The two button widths are what they measure at their current sizes (ActionIcon
// `sm` and CloseButton's default); the inset keeps them off the field's edge.
const ENLARGE_WIDTH = 22;
const CLEAR_WIDTH = 28;
const ACTION_GAP = 2;
const SECTION_INSET = 6;
const ONE_ACTION_WIDTH = rem(CLEAR_WIDTH + SECTION_INSET);
const TWO_ACTION_WIDTH = rem(
  ENLARGE_WIDTH + ACTION_GAP + CLEAR_WIDTH + SECTION_INSET,
);

// `keyCode` reported for a keydown the IME consumed — the pre-`isComposing`
// sentinel every browser still sets during composition. Only needed for the
// browsers whose composition events land too late for `isComposing` to help
// (#2138 review); a real Enter reports 13, so this cannot swallow one.
const IME_KEY_CODE = 229;

/**
 * Length in Unicode code points, which is how JSON Schema counts `maxLength`
 * (its characters are RFC 8259 characters, i.e. code points). `String.length`
 * counts UTF-16 code units instead, so it double-counts anything astral: a
 * field holding a single emoji reads as 2 and a `maxLength: 2` field would be
 * treated as full when it has room for another character.
 *
 * Note the `maxLength` handed to the DOM input still enforces the HTML
 * attribute's own UTF-16 counting; that predates this and is not changed here.
 */
function countCodePoints(value: string): number {
  return Array.from(value).length;
}

/**
 * A comparison key for a record, taken member by member when it cannot be
 * serialized whole. Otherwise one member nested too deeply would turn the whole
 * key into `null`, hiding a change to any of the others.
 */
function recordKey(record: Record<string, unknown>): string {
  return (
    compactJsonValue(record) ??
    JSON.stringify(
      Object.entries(record).map(([name, value]) => [
        name,
        compactJsonValue(value),
      ]),
    )
  );
}

/**
 * Pair enum values with their non-standard `enumNames` titles into Mantine
 * `{ value, label }[]` option data. Falls back to bare enum values when
 * `enumNames` is absent or its length does not match `enum`, since a wrong-length
 * zip would mislabel options — worse than showing the raw values.
 */
function toEnumData(
  values: string[],
  names: string[] | undefined,
): string[] | { value: string; label: string }[] {
  if (names && names.length === values.length) {
    return values.map((value, index) => ({ value, label: names[index] }));
  }
  return values;
}

/**
 * Build `Select`/`MultiSelect` option data from a list of `oneOf`/`anyOf`
 * branches that are expected to be constants.
 *
 * Returns `null` when the branches are not usable as options, which sends the
 * field to the JSON fallback instead. Four ways that happens:
 *
 * - **A non-string `const`.** Mantine's select is string-valued, so
 *   `anyOf: [{ const: 1 }, { const: 2 }]` would submit `["1"]` where the
 *   schema says `[1]` — the same wrong-type-on-the-wire problem that keeps a
 *   numeric `enum` off the select path. An inspector must not misreport what
 *   it sends, so this stays on the JSON editor, where the value keeps its type.
 * - **No `const` at all.** An `anyOf` of *object* schemas — what
 *   `z.array(z.union([z.object(…), z.object(…)]))` compiles to — has no
 *   top-level `const` on any branch, so every option would be the empty
 *   string. Mantine **throws** on duplicate option values, which greys out the
 *   whole tool panel rather than degrading (#2007).
 * - **Duplicate values.** Two branches sharing a `const` throw the same way.
 * - **An empty option value**, which Mantine cannot render as selectable.
 *
 * A union of object shapes has no faithful dropdown anyway, so the JSON editor
 * is the honest widget for it rather than a lossy or crashing one.
 */
function toConstOptions(
  branches: (InspectorFormSchema | JsonSchemaConst)[],
): { value: string; label: string }[] | null {
  const options: { value: string; label: string }[] = [];
  const seen = new Set<string>();
  for (const rawBranch of branches) {
    // Read as unknown: a member is whatever the server sent.
    const branch = withReadableKeywords(rawBranch);
    if (typeof branch.const !== "string") {
      return null;
    }
    const value = branch.const;
    if (value === "" || seen.has(value)) {
      return null;
    }
    seen.add(value);
    options.push({ value, label: branch.title ?? value });
  }
  return options.length > 0 ? options : null;
}

/**
 * Whether an enum's members can be used directly as option values. Mantine
 * accepts only strings there, and throws on a repeated one.
 */
function isOptionList(members: unknown[]): members is string[] {
  return (
    members.every((member) => typeof member === "string") &&
    new Set(members).size === members.length
  );
}

/**
 * Options for an enum that fails {@link isOptionList}, identified by index so
 * that picking one reports the member itself, with its own type. A repeated
 * member is offered once, and a string that reads the same as another member
 * (`"1"` beside `1`) is shown quoted.
 */
function toIndexedOptions(
  members: unknown[],
  names: string[] | undefined,
): { value: string; label: string }[] {
  const useNames = names !== undefined && names.length === members.length;
  const texts = members.map(compactJsonValue);
  const allTexts = new Set(texts);
  const seen = new Set<string>();
  return members.flatMap((member, index) => {
    const text = texts[index] ?? null;
    if (text !== null) {
      if (seen.has(text)) return [];
      seen.add(text);
    }
    const shown =
      typeof member === "string" && !allTexts.has(member) ? member : text;
    const label = useNames ? names[index] : shown;
    return [{ value: String(index), label: label ?? JSON_TOO_DEEP_NOTICE }];
  });
}

/** The first member equal to `value` as JSON, or -1. */
function indexOfMember(members: unknown[], value: unknown): number {
  const text = value === undefined ? null : compactJsonValue(value);
  return text === null
    ? -1
    : members.findIndex((member) => compactJsonValue(member) === text);
}

/**
 * Whether a member of a declined union takes an argument the root's own fields
 * do not show. One that only narrows those fields (`anyOf` over which of them
 * is required, say) leaves nothing out of the form.
 *
 * Nested composition is read the same way. What cannot be read, an unresolved
 * `$ref` or composition nested past the bound, is unknown rather than empty, so
 * it counts. A property whose schema is `false` is one the member forbids.
 */
function addsFields(
  member: unknown,
  shown: NonNullable<InspectorFormSchema["properties"]>,
  depth = 0,
): boolean {
  if (depth > MAX_DEPTH) return true;
  const schema = withReadableKeywords(member);
  if ("$ref" in schema) return true;
  const {
    properties = {},
    required = [],
    allOf = [],
    anyOf = [],
    oneOf = [],
  } = schema;
  // Entries read as unknown: a boolean schema is legal here but not in the type.
  const declared = Object.entries<unknown>(properties)
    .filter(([, property]) => property !== false)
    .map(([name]) => name);
  return (
    [...declared, ...required].some((name) => !Object.hasOwn(shown, name)) ||
    [...allOf, ...anyOf, ...oneOf].some((nested) =>
      addsFields(nested, shown, depth + 1),
    )
  );
}

/**
 * Whether the widget for a scalar `type` can hold a value. A `default` can be
 * of any type whatever the schema's `type` says, and it is still what will be
 * sent, so one the widget cannot hold is shown as JSON instead.
 */
function fitsScalarWidget(type: unknown, value: unknown): boolean {
  if (value === undefined || value === null) return true;
  if (type === "number" || type === "integer") {
    return typeof value === "number" || typeof value === "string";
  }
  return typeof value !== "object";
}

/** The same for a multi-select, which holds a list of strings. */
function fitsMultiSelect(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (Array.isArray(value) && value.every((each) => typeof each === "string"))
  );
}

/**
 * Whether an enum `Select` should offer a clear affordance. Only a schema that
 * admits `null` does: clearing emits `null`, and an enum without a null branch
 * would reject it. Without this a nullable enum is a one-way door — once a
 * value is picked there is no way back to "no answer".
 */
function isClearable(fieldSchema: InspectorFormSchema): boolean {
  return fieldSchema.nullable === true;
}

/**
 * Interpret whatever Mantine's `NumberInput` reported as the JSON value for the
 * field. Anything that is not a finite number becomes `undefined`, which is how
 * an absent optional argument is represented everywhere else in this form.
 *
 * `NumberInput` emits a `number` only when the text both parses *and* is exactly
 * representable; otherwise it hands back the **raw string** (see its
 * `isValidNumber` guard). Two quite different situations produce a string, and
 * they are treated differently here:
 *
 * 1. **Mid-entry text** — `""` when cleared, plus `"1."`, `"1.50"`, and a lone
 *    `"-"`. These are parsed: `"1."` really does mean `1`. (Note that an
 *    exponent is *not* in this set — `NumberInput` masks input through
 *    `NumericFormat`, which rejects `e` outright, so `"1e"` can never be typed.)
 * 2. **Values JS cannot hold exactly** — anything at or beyond
 *    `Number.MAX_SAFE_INTEGER`. `Number("90071992547409910")` silently yields
 *    `90071992547409904`, so parsing here would send the server a number the
 *    user never entered. An inspector must not misreport what it transmits, so
 *    these report no value instead — which is also what this field did with such
 *    input before #1888, making it no regression. Preserving them properly needs
 *    an exact-serialization path down the whole `tools/call` chain, which is a
 *    separate concern from being able to type a decimal.
 */
function toNumericValue(raw: string | number): number | undefined {
  if (typeof raw === "number") {
    return Number.isFinite(raw) ? raw : undefined;
  }
  if (raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    return undefined;
  }
  // Case 2 above. The integer part is what overflows exact representation; the
  // fractional digits are bounded by the same guard and stay lossless.
  return Number.isSafeInteger(Math.trunc(parsed)) ? parsed : undefined;
}

/**
 * Parse editor text, reporting `undefined` for anything this client cannot
 * send.
 *
 * That covers text that is not JSON *yet* — the mid-edit state this field's
 * whole draft/value split exists for — and text that parses but does not
 * survive being written back out: `JSON.parse("1e400")` yields `Infinity`,
 * which `JSON.stringify` writes as `null`, and a whole number written out in
 * full that cannot be represented exactly is rounded. All three report no
 * value, so the field shows its error and `onValidityChange` blocks submission,
 * rather than sending a number the user never typed. Same guards, same reason,
 * as `parseJsonObjectDraft` and the raw-arguments editor above.
 *
 * The *reason* is `describeJsonDraftProblem`'s to give — this only answers
 * whether there is a value.
 */
function parseJsonDraft(text: string): unknown {
  // Empty text is not a *problem* — an untouched optional field is fine — but
  // it is not a value either, so it is excluded before the reason check rather
  // than by it. Missing that let `JSON.parse("")` throw.
  if (text.trim() === "" || describeJsonDraftProblem(text) !== null) {
    return undefined;
  }
  // Cannot throw: a reason of `null` means the text already parsed. Re-reading
  // it here rather than having the reason function return the value keeps one
  // set of rules, which is what stops the two from disagreeing.
  return JSON.parse(text);
}

/**
 * Why this draft cannot be sent, phrased for the field, or `null` when it can.
 *
 * Three different mistakes, and the field says which. Flattening them to "Not
 * valid JSON" misdiagnoses a document that parses perfectly well and happens to
 * hold a number this client cannot put on the wire — leaving the user reading a
 * message about syntax while looking at syntactically fine JSON, with no clue
 * what to change.
 *
 * Each ends with the same consequence, because it is the same one: an
 * unsendable draft reports no value, so the argument is omitted.
 */
function describeJsonDraftProblem(text: string): string | null {
  if (text.trim() === "") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return "Not valid JSON — this field will be omitted";
  }
  const serializable = checkSerializableDraft(parsed);
  if (serializable === "too-deep") {
    return "Nested too deeply to check — this cannot be submitted";
  }
  if (serializable === "unsendable") {
    return "Numbers must be finite — this field will be omitted";
  }
  const unsendable = findUnsendableNumberLiteral(text);
  if (unsendable !== null) {
    return `${unsendableNumberError(unsendable)} — this field will be omitted`;
  }
  const duplicate = findDuplicateObjectKey(text);
  if (duplicate !== null) {
    return `${duplicateKeyError(duplicate)} — this field will be omitted`;
  }
  return null;
}

/** Structural equality for the draft/value re-sync, via canonical JSON. */
function isSameJson(a: unknown, b: unknown): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  const left = compactJsonValue(a);
  // Two values that cannot be serialized cannot be called the same.
  return left !== null && left === compactJsonValue(b);
}

/**
 * How a field tells the enclosing `SchemaForm` whether the text it is holding
 * can be sent. Keyed by field name rather than closed over per field so the
 * reporter is referentially stable, which is what keeps the effect below from
 * re-subscribing on every render.
 */
type DraftValidityReporter = (fieldName: string, isValid: boolean) => void;

/**
 * Publish a field's draft validity to the enclosing `SchemaForm`.
 *
 * Reported from an effect rather than from the change handler because validity
 * also moves when the *parent* replaces the value — a cleared form or a loaded
 * example re-syncs the draft and makes invalid text valid again without the
 * user touching the field. Reporting during that render instead would mean
 * updating another component mid-render, which React rejects.
 *
 * The cleanup reports the field as valid again, so a field that goes away —
 * unmounted with the panel, or remounted under a new `resetKey` when the form
 * moves to another entity — cannot leave a stale draft blocking submission.
 */
function useDraftValidity(
  fieldName: string,
  isValid: boolean,
  onValidityChange: DraftValidityReporter,
): void {
  useEffect(() => {
    onValidityChange(fieldName, isValid);
    return () => onValidityChange(fieldName, true);
  }, [fieldName, isValid, onValidityChange]);
}

interface SchemaJsonFieldProps {
  fieldName: string;
  label: string;
  description?: string;
  withAsterisk: boolean;
  disabled: boolean;
  /**
   * The field's own entry in the form's values — **not** run through
   * `resolveValue`. A draft-holding field is handed the raw value and the
   * schema default separately; see `defaultValue` for why.
   */
  value: unknown;
  /** The schema `default`, used to seed the draft only. See `defaultValue`. */
  defaultValue: unknown;
  onChange: (value: unknown) => void;
  onValidityChange: DraftValidityReporter;
}

/**
 * A `JsonInput` that keeps the text the user is typing, not just the value it
 * currently parses to.
 *
 * This field used to drive the box straight off the parent's value and, when
 * the text failed `JSON.parse`, store the **raw text** back as the value — which
 * the next render re-`JSON.stringify`d, adding a layer of escaping per
 * keystroke. Typing `[` gave `"["`, then `"\"[\""`, and the field was unusable
 * within a few characters. That compounding escape is the original #1928
 * symptom, and it lived in this fallback rather than in the dispatch.
 *
 * Routing nullable fields to real widgets removed the common way of *landing*
 * here, but it did not fix the editor — and #2007's fix deliberately sends a
 * union of object shapes to it, so the editor itself has to be typeable. Hence
 * the same split `SchemaNumberInput` uses: the raw text is the source of truth
 * for what is *displayed*, while the parent only ever sees parsed JSON.
 *
 * While the text is mid-edit and does not parse, the parent is told
 * `undefined` rather than handed the text. An inspector must not report a value
 * it cannot send, and `undefined` is how "no value supplied" is spelled
 * everywhere else in this form.
 *
 * That leaves invalid text and an empty field indistinguishable *to the value*,
 * so the field reports the difference two other ways: it says so on itself via
 * `error`, and it reports draft validity up through `onValidityChange` so the
 * enclosing form's caller can disable Execute/Open App/Submit (#2020). Without
 * the second channel an **optional** field's invalid text is simply dropped
 * from a submission the user was allowed to make.
 */
function SchemaJsonField({
  fieldName,
  value,
  defaultValue,
  onChange,
  onValidityChange,
  ...inputProps
}: SchemaJsonFieldProps) {
  // `null` while the held value is nested too deeply to write out. The parent
  // keeps that value; the field shows an error and blocks submission until the
  // user replaces it, so what is sent never differs from what is shown.
  const [draft, setDraft] = useState<string | null>(() =>
    formatJsonValue(value === undefined ? defaultValue : value),
  );

  // Re-sync only when the parent's value genuinely diverges from what the draft
  // parses to, which leaves an external reset (a cleared form, a loaded
  // example) working while an in-progress `[` — whose parse is `undefined`,
  // matching the `undefined` we just emitted — is left alone.
  //
  // The value compared here is the field's *raw* entry, never `resolveValue`'s
  // default substitution (#2026). Unsendable text reports `undefined`, and a
  // defaulted field resolves that straight back to its default — a change from
  // the previous value, so comparing against the resolved one would rewrite the
  // draft to the default and revert the keystroke. Almost every edit passes
  // through an unsendable state, so a defaulted array or object argument would
  // be uneditable.
  //
  // Would be, not was: this is latent under today's seeding, where
  // `collectSchemaDefaults` assigns `fieldSchema.default` itself, so the
  // substitution returns the *same reference* and `useValueChange` never fires.
  // It goes live as soon as the value is a structurally-equal but distinct
  // object — parsed from the wire or a deep link, or a nested-object default,
  // which `collectSchemaDefaults` rebuilds per call. `SchemaNumberInput` has no
  // such accidental protection, since a number compares by value.
  //
  // Either way the default belongs to what the field *opens* with, seeded
  // above, not to what is re-imposed while it is being typed into.
  useValueChange(value, (next) => {
    if (draft === null || !isSameJson(parseJsonDraft(draft), next)) {
      setDraft(formatJsonValue(next));
    }
  });

  // Text that is present but yields no value would otherwise submit as absent
  // while the user is still looking at what they typed. Saying so on the field
  // keeps that from being silent; reporting it upward is what keeps it from
  // being submittable. The *reason* is carried through rather than flattened —
  // "not valid JSON" is a misdiagnosis of a document that parses fine and holds
  // a number this client cannot send.
  const draftProblem =
    draft === null
      ? JSON_TOO_DEEP_DRAFT_ERROR
      : describeJsonDraftProblem(draft);
  useDraftValidity(fieldName, draftProblem === null, onValidityChange);

  const handleDraftChange = (text: string) => {
    setDraft(text);
    onChange(parseJsonDraft(text));
  };

  return (
    <JsonEditor
      {...inputProps}
      ariaLabel={inputProps.label}
      value={draft ?? ""}
      error={draftProblem ?? undefined}
      minLines={4}
      maxLines={16}
      onChange={handleDraftChange}
    />
  );
}

interface SchemaConstFieldProps {
  fieldName: string;
  label: string;
  description?: string;
  disabled: boolean;
  isRequired: boolean;
  /** The one value the schema admits. */
  constValue: unknown;
  /** Whether the form's values currently hold this field. */
  isSupplied: boolean;
  onChange: (value: unknown) => void;
  onValidityChange: DraftValidityReporter;
}

/**
 * A field pinned to a single value. A constant that cannot be written out cannot
 * be sent either, so while the form holds one this blocks submission, as
 * `SchemaJsonField` does for a default it cannot show.
 */
function SchemaConstField({
  fieldName,
  label,
  description,
  disabled,
  isRequired,
  constValue,
  isSupplied,
  onChange,
  onValidityChange,
}: SchemaConstFieldProps) {
  const written =
    typeof constValue === "string" ? constValue : formatJsonValue(constValue);
  const constText = written ?? JSON_TOO_DEEP_NOTICE;
  const isUnsendable = isSupplied && written === null;
  const error = isUnsendable ? CONST_UNSENDABLE_ERROR : undefined;
  useDraftValidity(fieldName, !isUnsendable, onValidityChange);

  // An OPTIONAL pinned field is a yes/no, not a fixed answer: `const`
  // constrains the value if the property is there, and the schema is
  // equally happy without it. So it gets the one choice it has, clearable —
  // the user can opt in or leave it out, and cannot type anything else.
  if (!isRequired) {
    // Clearing the one choice leaves the property out altogether.
    const handleConstPick = (picked: string | null) =>
      onChange(picked === null ? undefined : constValue);
    return (
      <Select
        label={label}
        description={description}
        disabled={disabled}
        error={error}
        data={[{ value: constText, label: constText }]}
        clearable
        value={isSupplied ? constText : null}
        onChange={handleConstPick}
      />
    );
  }

  // Required: there is nothing to decide, so it is displayed and not
  // editable. The value itself is seeded by `collectSchemaDefaults`.
  return (
    <ConstTextInput
      label={label}
      description={description}
      disabled={disabled}
      error={error}
      value={constText}
    />
  );
}

/**
 * Whether a number field's draft is text that cannot be sent.
 *
 * Anything non-empty that `toNumericValue` declines is invalid: a half-typed
 * `"-"`, and — the case that matters — an integer past `MAX_SAFE_INTEGER`,
 * which is deliberately dropped rather than silently rounded (see
 * `toNumericValue`). Both would otherwise submit as an absent argument while
 * the text sits in the box.
 */
function hasInvalidNumericDraft(draft: string | number): boolean {
  if (typeof draft === "number") {
    return false;
  }
  return draft.trim() !== "" && toNumericValue(draft) === undefined;
}

interface SchemaNumberInputProps {
  fieldName: string;
  label: string;
  description?: string;
  withAsterisk: boolean;
  disabled: boolean;
  /**
   * Raw, not `resolveValue`-substituted — see `SchemaJsonFieldProps.value`.
   *
   * `null` is admitted alongside `undefined` because a nullable number schema
   * produces it — by way of parent state, never by clearing the box — and the
   * two are not interchangeable here: `undefined` means "no value supplied"
   * and takes `defaultValue`, while `null` is a value and displays empty.
   */
  value: number | null | undefined;
  /** The schema `default`, used to seed the draft only (#2026). May be `null`. */
  defaultValue: number | null | undefined;
  min?: number;
  max?: number;
  allowDecimal: boolean;
  onChange: (value: number | undefined) => void;
  onValidityChange: DraftValidityReporter;
}

/**
 * A `NumberInput` that keeps the text the user is typing, not just the number it
 * currently parses to.
 *
 * Driving `NumberInput` directly off the parent's numeric value makes a decimal
 * impossible to enter (#1888): typing `.` after `1` produces the unparseable
 * string `"1."`, the numeric value stays `1`, and the controlled `value` prop
 * immediately rewrites the box back to `"1"` — so the `.` vanishes and `1.5` can
 * never be reached. Trailing zeros (`"1.50"`) and a lone leading `"-"` fail the
 * same way.
 *
 * So the raw text is held here as the source of truth for what is *displayed*,
 * while the parent still only ever sees a `number | undefined`. The two are
 * re-synced only when the parent's value genuinely diverges from what the draft
 * parses to, which leaves an external reset (a cleared form, a loaded example)
 * working while an in-progress `"1."` — whose parse is `1`, matching the value we
 * just emitted — is left alone.
 *
 * That value comparison cannot see a reset to an *equal* value, so the caller is
 * additionally expected to vary this component's React key via `SchemaForm`'s
 * `resetKey` when it switches which entity the form edits. See the note on that
 * prop for the case it covers.
 */
function SchemaNumberInput({
  fieldName,
  value,
  defaultValue,
  onChange,
  onValidityChange,
  ...inputProps
}: SchemaNumberInputProps) {
  // `undefined` means "no value supplied", which is what the default is for.
  // An explicit `null` is a value, so it must not be overwritten by a non-null
  // default; it displays as the empty box `resolveValue` produced before.
  // Hence the `undefined` test rather than `??`, matching `SchemaJsonField`.
  //
  // Clearing the box does *not* produce that `null` — `toNumericValue("")`
  // reports `undefined`, which is the behavior the "passes undefined to
  // onChange when a number field is cleared" test pins. A `null` reaches this
  // field only from parent state: a value received from the server, restored
  // from a deep link, or written by a caller for a nullable schema.
  const [draft, setDraft] = useState<string | number>(
    (value === undefined ? defaultValue : value) ?? "",
  );

  // Compared against the raw value, never the default-substituted one, for the
  // reason spelled out on `SchemaJsonField` (#2026): clearing this box reports
  // no value, which a defaulted field resolved straight back to its default —
  // so the box refilled itself and the argument could not be emptied.
  useValueChange(value, (next) => {
    if (!Object.is(toNumericValue(draft), next)) {
      setDraft(next ?? "");
    }
  });

  // Same split as the JSON field: text this client cannot send reports no value,
  // so it has to say so on the field and report it upward, or the argument is
  // dropped from a submission the user was allowed to make (#2020).
  const invalidDraft = hasInvalidNumericDraft(draft);
  useDraftValidity(fieldName, !invalidDraft, onValidityChange);

  const handleDraftChange = (next: string | number) => {
    setDraft(next);
    onChange(toNumericValue(next));
  };

  return (
    <NumberInput
      {...inputProps}
      value={draft}
      error={
        invalidDraft ? "Not a number — this field will be omitted" : undefined
      }
      onChange={handleDraftChange}
    />
  );
}

// One row of an array-of-objects field (#2561): a bordered card holding the
// item's own sub-form, so where one item ends and the next begins is visible.
const ItemCard = Paper.withProps({ withBorder: true, p: "sm" });

// The row's header line — its ordinal on the left, its remove button on the
// right.
const ItemHeader = Group.withProps({
  justify: "space-between",
  wrap: "nowrap",
});

const ItemTitle = Text.withProps({ size: "xs", fw: 500, c: "dimmed" });

const RemoveItemButton = Button.withProps({
  variant: "subtle",
  color: "red",
  size: "compact-xs",
});

const AddItemButton = Button.withProps({ variant: "light", size: "xs" });

// Column holding the rows and the add button, below the field's own label.
const ItemList = Stack.withProps({ gap: "xs", mt: "xs" });

/**
 * Whether a value can be shown as rows of an array-of-objects field: absent,
 * `null` (a nullable array with no answer yet), or an array whose every member
 * is a plain object. Anything else — a scalar member, a nested array, a value
 * that is not an array at all — has no faithful row rendering, so the field
 * keeps its JSON editor rather than displaying something other than what would
 * be sent.
 */
function isObjectList(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return Array.isArray(value) && value.every(isJsonObject);
}

/**
 * Stable React keys for an array-of-objects field's rows, held alongside the
 * array rather than derived from the index. Index keys would hand a removed
 * row's local state — a half-typed number, an unparsed JSON draft — to the row
 * that slides up into its place.
 */
interface RowKeys {
  keys: number[];
  next: number;
}

/** Grow or shrink the row keys to match `length`, keeping the ones that stay. */
function fitRowKeys(state: RowKeys, length: number): RowKeys {
  if (state.keys.length === length) return state;
  if (state.keys.length > length) {
    return { ...state, keys: state.keys.slice(0, length) };
  }
  const added = Array.from(
    { length: length - state.keys.length },
    (_, offset) => state.next + offset,
  );
  return { keys: [...state.keys, ...added], next: state.next + added.length };
}

/**
 * One row's values with the item schema's defaults filled in where absent —
 * recursively into nested objects, and from the branch the row's values
 * select when the item is a union — then its constants applied. The same
 * seeding each row's own `SchemaForm` would otherwise do for itself on mount,
 * done here for every row at once (see {@link ObjectArrayField}).
 */
function seedItem(
  itemSchema: InspectorFormSchema,
  item: Record<string, unknown>,
  depth: number,
): Record<string, unknown> {
  return applySchemaConstants(
    itemSchema,
    seedSchemaValues(itemSchema, item, depth),
    depth,
  );
}

interface ObjectArrayFieldProps {
  fieldName: string;
  label: string;
  description?: string;
  withAsterisk: boolean;
  disabled: boolean;
  /** The field's value with its default resolved; see {@link isObjectList}. */
  value: unknown;
  /** The `items` schema, already known to be an object with properties. */
  itemSchema: InspectorFormSchema;
  minItems?: number;
  maxItems?: number;
  /** Prefix for each row's nested form `resetKey`. */
  resetKey?: string;
  /** The nesting level of each row's form; see `SchemaFormProps.depth`. */
  depth: number;
  onChange: (value: Record<string, unknown>[]) => void;
  onValidityChange: DraftValidityReporter;
}

/**
 * An array whose items are objects, edited as a list of rows (#2561).
 *
 * Before this, such a field fell through to the JSON editor, which shows
 * nothing of the item shape — no field names, types, required markers or
 * descriptions — although the schema carries all of them, and list-shaped
 * inputs are often a tool's most important argument. Each row is the same
 * indented sub-form a nested object field already renders, so every item gets
 * those labels for free.
 *
 * Rows are seeded with the item schema's defaults and constants here, for the
 * whole array at once, rather than left for each row's own form to seed on
 * mount: that seeding reports through a closure over the array as it was when
 * the row rendered, so two rows seeding in the same commit would each
 * overwrite the other's correction — leaving a row displaying a default the
 * submitted payload does not carry. Each row's form is handed its seeded
 * values, so it finds nothing to seed itself.
 *
 * `minItems`/`maxItems` gate the remove and add buttons, so the list cannot be
 * taken outside the length the schema states.
 */
function ObjectArrayField({
  fieldName,
  label,
  description,
  withAsterisk,
  disabled,
  value,
  itemSchema,
  minItems,
  maxItems,
  resetKey,
  depth,
  onChange,
  onValidityChange,
}: ObjectArrayFieldProps) {
  const items = Array.isArray(value)
    ? (value as Record<string, unknown>[])
    : [];
  const seededItems = items.map((item) => seedItem(itemSchema, item, depth));
  // Compared as JSON: `applySchemaConstants` returns a fresh object whenever
  // the schema pins a field, even when the value already matches.
  const seededJson = compactJsonValue(seededItems);
  // One that cannot be serialized counts as needing the seed: reporting it once
  // more is harmless, while skipping it would leave a displayed default out of
  // the arguments.
  const needsSeed =
    seededJson === null || seededJson !== compactJsonValue(items);

  // Report the seeded array upward when what needs seeding changes. An effect,
  // not a render-time call, because `onChange` belongs to the parent; read
  // through a ref so the parent's fresh closure each render is not a
  // dependency — the same shape `SchemaForm`'s own seeding uses.
  const latestSeed = useRef({ seededItems, onChange });
  useEffect(() => {
    latestSeed.current = { seededItems, onChange };
  });
  useEffect(() => {
    if (needsSeed) latestSeed.current.onChange(latestSeed.current.seededItems);
  }, [needsSeed, seededJson]);

  // Names each row's card after its visible "Item N" title, so a screen reader
  // announces which row a repeated "sku" or "quantity" control belongs to.
  const titleIdPrefix = useId();

  const [rowKeys, setRowKeys] = useState(() =>
    fitRowKeys({ keys: [], next: 0 }, items.length),
  );
  // An external change of length — a cleared form, a loaded example, the raw
  // JSON editor — re-fits the keys. The add and remove handlers fit them
  // themselves, so for those this finds nothing to do.
  useValueChange(items.length, (length) =>
    setRowKeys((previous) => fitRowKeys(previous, length)),
  );

  // Which rows hold a draft that cannot be sent. Keyed by row key, not index,
  // so removing a row above an invalid one cannot move the block onto the
  // wrong row.
  const [invalidRows, setInvalidRows] = useState<ReadonlySet<number>>(
    () => new Set(),
  );
  const reportRowValidity = useCallback((rowKey: number, invalid: boolean) => {
    setInvalidRows((previous) => {
      if (previous.has(rowKey) === invalid) return previous;
      const next = new Set(previous);
      if (invalid) next.add(rowKey);
      else next.delete(rowKey);
      return next;
    });
  }, []);
  useDraftValidity(fieldName, invalidRows.size === 0, onValidityChange);

  const RowCard = depth <= MAX_INDENTED_DEPTH ? ItemCard : Paper;

  const canAdd = maxItems === undefined || items.length < maxItems;
  const canRemove = minItems === undefined || items.length > minItems;

  function addItem() {
    setRowKeys((previous) => fitRowKeys(previous, items.length + 1));
    onChange([...seededItems, seedItem(itemSchema, {}, depth)]);
  }

  function removeItem(index: number) {
    setRowKeys((previous) => ({
      ...previous,
      keys: previous.keys.filter((_, position) => position !== index),
    }));
    onChange(seededItems.filter((_, position) => position !== index));
  }

  function updateItem(index: number, item: Record<string, unknown>) {
    onChange(
      seededItems.map((existing, position) =>
        position === index ? item : existing,
      ),
    );
  }

  return (
    // A wrapper rather than a bare label: it gives the field the same label,
    // required marker and description every other field has. Rendered as a
    // `div` because there is no single control for a `<label>` to point at.
    <Input.Wrapper
      label={label}
      description={description}
      withAsterisk={withAsterisk}
      labelElement="div"
    >
      <ItemList>
        {items.length === 0 && <FieldDescription>No items</FieldDescription>}
        {seededItems.map((item, index) => {
          // Undefined only in a render React is about to discard, between an
          // external length change and the re-fit above.
          /* v8 ignore next -- see above */
          const rowKey = rowKeys.keys[index] ?? -1 - index;
          const titleId = `${titleIdPrefix}-item-${rowKey}`;
          return (
            <RowCard key={rowKey} role="group" aria-labelledby={titleId}>
              <Stack gap="xs">
                <ItemHeader>
                  <ItemTitle id={titleId}>Item {index + 1}</ItemTitle>
                  <RemoveItemButton
                    aria-label={`Remove item ${index + 1} from ${label}`}
                    disabled={disabled || !canRemove}
                    onClick={() => removeItem(index)}
                  >
                    Remove
                  </RemoveItemButton>
                </ItemHeader>
                <SchemaForm
                  schema={itemSchema}
                  values={item}
                  onChange={(next) => updateItem(index, next)}
                  disabled={disabled}
                  resetKey={`${resetKey ?? ""}:${fieldName}[${rowKey}]`}
                  onValidityChange={(invalid) =>
                    reportRowValidity(rowKey, invalid)
                  }
                  // The outer switch already edits the whole array as JSON.
                  allowRawJson={false}
                  depth={depth}
                />
              </Stack>
            </RowCard>
          );
        })}
        <Group>
          <AddItemButton
            aria-label={`Add item to ${label}`}
            disabled={disabled || !canAdd}
            onClick={addItem}
          >
            Add item
          </AddItemButton>
        </Group>
      </ItemList>
    </Input.Wrapper>
  );
}

/**
 * What the raw-JSON editor's draft text currently means: the arguments object
 * to emit, or why it cannot be emitted.
 *
 * Empty text is `{}` rather than an error — clearing the box is how "send no
 * arguments" is spelled, and an empty editor wearing a red error would read as
 * broken. A non-object (`[1,2]`, `"a"`, `42`) is reported separately from text
 * that is not JSON at all, because they are different mistakes: the second is
 * usually mid-edit, the first is a shape the form cannot use however finished
 * it is.
 */
function parseRawArgumentsDraft(
  text: string,
  coercionSchema?: InspectorFormSchema,
): { ok: true; value: Record<string, unknown> } | { ok: false; error: string } {
  if (text.trim() === "") return { ok: true, value: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, error: "Not valid JSON — this cannot be submitted" };
  }
  if (!isJsonObject(parsed)) {
    return {
      ok: false,
      error: "Arguments must be a JSON object (`{ … }`)",
    };
  }
  // `JSON.parse` accepts numeric literals it cannot represent: `1e400` parses to
  // `Infinity`, which `JSON.stringify` then writes as `null`. Accepting it here
  // would show the user one value and send another — the one thing an inspector
  // must not do. Same guard, same reason, as `parseJsonObjectDraft`.
  const serializable = checkSerializableDraft(parsed);
  if (serializable === "too-deep") {
    return {
      ok: false,
      error: "Nested too deeply to check — this cannot be submitted",
    };
  }
  if (serializable === "unsendable") {
    return {
      ok: false,
      error:
        "Numbers must be finite — a value like `1e400` overflows and would be sent as null",
    };
  }
  // The quieter half of the same defect: a whole number past 2^53−1 parses to
  // the nearest double, so the draft shows digits the wire will not carry.
  const unsendable = findUnsendableNumberLiteral(text);
  if (unsendable !== null) {
    return { ok: false, error: unsendableNumberError(unsendable) };
  }
  const duplicate = findDuplicateObjectKey(text);
  if (duplicate !== null) {
    return { ok: false, error: duplicateKeyError(duplicate) };
  }
  // Last, because it is the only check that needs a *valid* object to run
  // against — and the only one that is about the schema rather than the JSON.
  // `callTool` retypes every string-valued argument to what the schema
  // declares, so a draft it would touch is one whose visible text is not what
  // the wire would carry; refuse it here instead, and say which value to
  // rewrite (#2171). Skipped entirely when no schema is supplied: only the
  // Tools and Apps forms feed `tools/call`, and an elicitation's values are
  // never converted, so imposing this there would block a submission for a
  // reason that is not true of it.
  if (coercionSchema) {
    const coerced = coercedArgumentNames(coercionSchema, parsed);
    if (coerced.length > 0) {
      return { ok: false, error: coercedArgumentsError(coerced) };
    }
  }
  return { ok: true, value: parsed };
}

interface RawArgumentsFieldProps {
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
  disabled: boolean;
  /** Mirrors {@link SchemaFormProps.onValidityChange} for this one editor. */
  onInvalidChange: (hasInvalidDraft: boolean) => void;
  /**
   * The tool `inputSchema` this draft's values will be sent against, when they
   * will be — see {@link SchemaFormProps.enforceToolArgumentTypes}. Undefined
   * turns the type check off.
   */
  coercionSchema?: InspectorFormSchema;
}

/**
 * The whole arguments object as one JSON document (#2151).
 *
 * v1 let a rendered form be flipped over to editing its arguments as JSON, and
 * v2 shipped without the escape hatch — so a value the widgets cannot express,
 * or a payload the user wants to paste in whole, had no route in.
 *
 * Same draft/value split as {@link SchemaJsonField}, and for the same reason:
 * the text is the source of truth for what is displayed, the parent only ever
 * sees a parsed object. Unlike `JsonObjectInput`, invalid text is **reported
 * upward** rather than quietly dropped — this editor sits in front of a commit
 * gesture (Execute / Open App / Submit), and #2020 says a draft that cannot be
 * sent must disable it rather than silently submitting the last value that
 * parsed.
 *
 * Note what this deliberately does *not* do: it never re-imposes the form's
 * defaults or a branch's fields on the text. Switching a root union prunes the
 * outgoing branch's values (#2123), and the pruned object is what arrives here
 * — so a round trip through JSON cannot resurrect them.
 */
function RawArgumentsField({
  values,
  onChange,
  disabled,
  onInvalidChange,
  coercionSchema,
}: RawArgumentsFieldProps) {
  // `null` while the values are nested too deeply to write out; see the same
  // state in `SchemaJsonField`.
  const [draft, setDraft] = useState(() => formatJsonValue(values));
  // Canonical JSON of the last object this editor emitted, so the re-sync below
  // can tell an external change from the parent echoing back our own — the
  // draft alone cannot, since invalid text parses to nothing and every parent
  // change would then look external. See `JsonObjectInput` for the long form.
  const [echoed, setEchoed] = useState(() => formatJsonValue(values));

  const parsed =
    draft === null
      ? { ok: false as const, error: JSON_TOO_DEEP_DRAFT_ERROR }
      : parseRawArgumentsDraft(draft, coercionSchema);

  useValueChange(formatJsonValue(values), (next) => {
    if (next === echoed) return;
    setDraft(next);
    setEchoed(next);
  });

  // An effect, not a render-time call: validity also moves when the *parent*
  // replaces the values, and reporting during that render would update another
  // component mid-render. The cleanup clears the block, so toggling back to the
  // widgets cannot leave submission disabled on text no longer on screen.
  useEffect(() => {
    onInvalidChange(!parsed.ok);
    return () => onInvalidChange(false);
  }, [parsed.ok, onInvalidChange]);

  const handleDraftChange = (text: string) => {
    setDraft(text);
    const next = parseRawArgumentsDraft(text, coercionSchema);
    if (!next.ok) return;
    setEchoed(formatJsonValue(next.value));
    onChange(next.value);
  };

  return (
    <JsonEditor
      ariaLabel="Arguments JSON"
      value={draft ?? ""}
      disabled={disabled}
      error={parsed.ok ? undefined : parsed.error}
      minLines={8}
      maxLines={24}
      onChange={handleDraftChange}
    />
  );
}

export interface SchemaFormProps {
  schema: InspectorFormSchema;
  values: Record<string, unknown>;
  onChange: (values: Record<string, unknown>) => void;
  disabled?: boolean;
  /**
   * Stable identity of whatever this form is editing — a tool name, a request
   * id. Pass it whenever the same mounted form is reused for a *different*
   * entity, which is the case for the Tools tab: `ToolDetailPanel` is not keyed
   * by tool, so selecting another tool re-renders the same field components.
   *
   * It exists because the number field's draft/value re-sync compares parsed
   * numbers, and so cannot detect a reset to an equal value. Type `-` (draft
   * `"-"`, value `undefined`), then switch to a tool with a same-named number
   * field and no default: the value is `undefined` on both sides, no divergence
   * is seen, and the stale `-` would otherwise be left in the box for the new
   * tool to continue from. Varying `resetKey` remounts the field instead, so no
   * in-progress text can outlive the entity it was typed into.
   *
   * Omit it when the form is mounted fresh per entity (the elicitation panels),
   * where unmounting already discards the draft. The schema object itself is no
   * substitute — callers rebuild it every render, so its identity is unstable.
   */
  resetKey?: string;
  /**
   * Called with `true` while any field is holding text that cannot be sent —
   * unparseable JSON, or a number this client cannot represent exactly. Both
   * report their value as `undefined`, which is indistinguishable from an empty
   * field once it reaches `values`, so a caller cannot derive this from the
   * values it already has (#2020).
   *
   * Gate the submit action on it: `hasMissingRequiredFields` covers a field with
   * *no* value, and this covers a field whose visible text produced none. An
   * empty optional field is unaffected — it stays valid and submittable.
   *
   * The callback is read through a ref, so an inline closure is fine — it is
   * called when the answer changes, not on every render.
   */
  onValidityChange?: (hasInvalidDraft: boolean) => void;
  /**
   * Whether to offer the "Edit as JSON" switch that flips the whole arguments
   * object over to a raw editor (#2151).
   *
   * Defaults to on. Passed `false` for a **nested** object field's form, where
   * a per-field switch would offer to edit a fragment of the payload the outer
   * switch already covers whole — and would put a second, narrower JSON editor
   * inside the first the moment both were on.
   */
  allowRawJson?: boolean;
  /**
   * Whether these values become `tools/call` arguments, and so are subject to
   * the string-to-declared-type conversion `InspectorClient.callTool` applies
   * (#2171).
   *
   * That conversion exists for the widgets, which hand every value over as
   * text: `"2"` against a numeric field has to become `2`. A **raw-JSON**
   * draft already carries its own types, so a value the conversion would touch
   * is one whose visible text is not what the wire would carry — and showing
   * one payload while sending another is the one thing an inspector must not
   * do. With this on, the raw editor refuses such a draft and names the value
   * to rewrite, exactly as the Edit-and-replay modal does for the same
   * conversion.
   *
   * Off by default, and deliberately opt-in rather than inferred from the
   * schema: an elicitation renders through this same form and its values are
   * never converted, so the check would be refusing those drafts for a reason
   * that is not true of them. Only the Tools and Apps panels pass it.
   *
   * Read against {@link SchemaFormProps.schema} — the tool's own `inputSchema`,
   * root composition included, which is what the client resolves the
   * conversion against too.
   */
  enforceToolArgumentTypes?: boolean;
  /**
   * How many forms this one is nested in. Set by the form itself for a nested
   * object or an array row; a caller leaves it out. A server chooses how deeply
   * a schema nests, so at {@link MAX_DEPTH} a field is shown as JSON rather
   * than as one more form.
   */
  depth?: number;
}

function getDefaultValue(fieldSchema: InspectorFormSchema): unknown {
  if (fieldSchema.default !== undefined) {
    return fieldSchema.default;
  }
  return undefined;
}

function resolveValue(
  value: unknown,
  fieldSchema: InspectorFormSchema,
): unknown {
  if (value !== undefined) {
    return value;
  }
  return getDefaultValue(fieldSchema);
}

export function SchemaForm({
  schema,
  values,
  onChange,
  disabled = false,
  resetKey,
  onValidityChange,
  allowRawJson = true,
  enforceToolArgumentTypes = false,
  depth = 0,
}: SchemaFormProps) {
  // Composition at the root of the schema, flattened before anything is
  // rendered (#2123). `allOf` is folded into `base`; a top-level `oneOf`/`anyOf`
  // becomes the branches a picker chooses between. Both are empty for the
  // ordinary object schema, where `base` is the schema itself.
  const { base, branches } = resolveRootUnion(schema);

  // Which alternative the form is currently showing. Held here because it is a
  // property of this rendering, not of the arguments: `values` carries what the
  // user typed, and nothing in it names a branch.
  const [branchIndex, setBranchIndex] = useState(
    () => selectBranchIndex(branches, values) ?? 0,
  );
  // The alternatives themselves, as a stable key. A tool refreshed in place
  // keeps its `resetKey`, so nothing else notices that the union underneath was
  // reordered or rewritten — and a numeric index then points at a different
  // branch than the one whose values are held, showing SMS while submitting
  // email. Re-derived from the values, which is where the answer actually is.
  // The whole resolved alternative, not just its label and field names: two
  // branches can share both while pinning different discriminators or typing a
  // field differently, and a reorder of those would otherwise go unnoticed.
  const branchesKey =
    compactJsonValue(branches.map((branch) => [branch.label, branch.schema])) ??
    JSON.stringify(
      branches.map((branch) => [
        branch.label,
        recordKey(branch.schema.properties ?? {}),
      ]),
    );
  useValueChange(branchesKey, () =>
    setBranchIndex(selectBranchIndex(branches, values) ?? 0),
  );

  // A form reused for another entity can be handed a shorter union, so the
  // index is clamped rather than trusted — `resetKey` resets it below, but a
  // caller that omits it (the elicitation panels mount fresh) supplies none.
  const activeBranch =
    branches.length > 0
      ? (branches[Math.min(branchIndex, branches.length - 1)] ?? null)
      : null;
  const effectiveSchema = withReadableKeywords(activeBranch?.schema ?? base);

  const properties = effectiveSchema.properties ?? {};
  const requiredFields = effectiveSchema.required ?? [];

  // The key the draft-holding fields are remounted by. Switching branches is a
  // reset for them too: two alternatives may declare the same name with the
  // same widget, and a half-typed `-` or an unparsed JSON draft would otherwise
  // survive into a field the switch was supposed to clear — with both parent
  // values `undefined`, nothing else tells them the entity changed.
  const draftKey =
    activeBranch === null
      ? resetKey
      : `${resetKey ?? ""}#${branches.indexOf(activeBranch)}`;

  // The names of fields currently holding unsendable text. Held here rather
  // than in each field because only the form sees them all, and only the form
  // knows when the last one cleared.
  const [invalidFields, setInvalidFields] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Whether the whole arguments object is being edited as JSON (#2151), and
  // whether that editor's text can be sent. Kept apart from `invalidFields`
  // rather than reported under a reserved name: field names come straight out
  // of a server's schema, so any sentinel this form invented could collide with
  // a real argument and clear a block the user cannot see.
  //
  // A root union whose alternatives are all declined resolves to a base with
  // nothing on it, so the form renders neither a picker nor a field — the user
  // is left staring at a switch they have to know to reach for in order to make
  // the call at all (#2224). Open the editor for them in that one case: the
  // arguments are still expressible, just not as fields. Seeded rather than
  // forced, so the switch keeps working; re-seeded during render (never in an
  // effect) because this form is reused across tools rather than remounted, and
  // a `useState` initializer would only ever see the first one.
  const hasDeclinedUnion =
    allowRawJson &&
    branches.length === 0 &&
    (schema.oneOf !== undefined || schema.anyOf !== undefined);
  const rawJsonFallback =
    hasDeclinedUnion && Object.keys(properties).length === 0;
  const { oneOf = [], anyOf = [] } = withReadableKeywords(schema);
  const isMissingUnionFields =
    hasDeclinedUnion &&
    [...oneOf, ...anyOf].some((member) => addsFields(member, properties));
  const [rawJsonMode, setRawJsonMode] = useState(rawJsonFallback);
  useValueChange(rawJsonFallback, (fallback) => {
    // One-way: a schema that stops needing the fallback does not close an
    // editor the user may have opened on purpose.
    if (fallback) setRawJsonMode(true);
  });
  const [rawJsonInvalid, setRawJsonInvalid] = useState(false);

  // Stable so `RawArgumentsField`'s reporting effect subscribes once rather
  // than per render — the same reason `reportFieldValidity` below is memoized.
  const reportRawJsonValidity = useCallback((invalid: boolean) => {
    setRawJsonInvalid(invalid);
  }, []);

  // The names of string fields the user has enlarged into a multiline text area
  // (#2042). One-way by design — see EnlargeButton — so a name only ever enters
  // this set.
  const [enlargedFields, setEnlargedFields] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  // Enlarging is a property of the field the user enlarged, not of the field
  // *name*, so it must not carry across to another entity's same-named field —
  // the same reasoning `resetKey` documents for the number field's draft. Reset
  // during render rather than in an effect so no frame paints the wrong shape.
  // Where the caret goes when a field's text area mounts, for the fields
  // enlarged by Enter (#2138). Absent for a field enlarged by the button, which
  // carries no position — see EnlargedStringField.
  // A Map rather than a plain object: the keys are field names straight out of
  // a server's schema, and on a bare record a field legitimately named
  // `constructor` or `toString` reads back an inherited function instead of
  // `undefined` — which would then be handed to setSelectionRange in place of
  // the documented end-of-value fallback.
  const [enlargeCarets, setEnlargeCarets] = useState<
    ReadonlyMap<string, number>
  >(() => new Map());

  useValueChange(resetKey, () => {
    setEnlargedFields(new Set());
    setEnlargeCarets(new Map());
    // Which branch is selected belongs to the entity it was chosen for, for the
    // same reason enlargement does — reset to whichever branch the new values
    // identify, so the visible selection cannot disagree with what would be
    // submitted, and to the first when they identify none.
    setBranchIndex(selectBranchIndex(branches, values) ?? 0);
  });

  // Stable so a field's reporting effect subscribes once, not per render. The
  // updater returns the previous set unchanged when nothing moved, which is
  // what makes a nested form's inline callback safe to call repeatedly.
  const reportFieldValidity = useCallback<DraftValidityReporter>(
    (fieldName, isValid) => {
      setInvalidFields((previous) => {
        if (previous.has(fieldName) === !isValid) {
          return previous;
        }
        const next = new Set(previous);
        if (isValid) {
          next.delete(fieldName);
        } else {
          next.add(fieldName);
        }
        return next;
      });
    },
    [],
  );

  // Report the schema's own fixed values upward once per entity, for a caller
  // that mounts the form with nothing seeded.
  //
  // A `const` field is rendered read-only, so the user cannot supply it — and a
  // required one then leaves submit disabled forever, on a value that was never
  // in doubt. Most callers seed through `collectSchemaDefaults` before mounting;
  // this covers the ones that do not, rather than making every caller
  // responsible for a value the form is already displaying.
  //
  // An effect, not a render-time update: `onChange` belongs to the parent, and
  // calling it during our render would update another component mid-render.
  // Only names absent from `values` are added, so a caller that has already
  // seeded them sees no call at all, and re-running cannot loop.
  // The fixed values themselves, as a stable key: callers rebuild the schema
  // object every render, so its identity says nothing, while this changes
  // exactly when what has to be seeded changes.
  const seedKey = recordKey(collectSchemaDefaults(effectiveSchema, {}, depth));

  const latestSeed = useRef({
    schema: effectiveSchema,
    values,
    onChange,
    depth,
  });
  // Written in an effect, not during render — the same shape the validity
  // reporter below uses, and what `react-hooks/refs` requires.
  useEffect(() => {
    latestSeed.current = { schema: effectiveSchema, values, onChange, depth };
  });
  useEffect(() => {
    const {
      schema: current,
      values: held,
      onChange: report,
      depth: level,
    } = latestSeed.current;
    const missing = Object.entries(
      collectSchemaDefaults(current, {}, level),
    ).filter(([name]) => !Object.hasOwn(held, name));
    // Constants are re-applied as well as seeded: an in-place schema change can
    // move a `const` the user cannot edit — the read-only field then displays
    // the new value while `values` still holds the old one, which is what would
    // be submitted. Ordinary defaults are only ever *added*, so an edited field
    // keeps what the user put there.
    const next = applySchemaConstants(
      current,
      missing.length > 0 ? { ...held, ...Object.fromEntries(missing) } : held,
      level,
    );
    const changed = Object.keys(next).some(
      (name) =>
        !Object.hasOwn(held, name) || !Object.is(next[name], held[name]),
    );
    if (changed) report(next);
    // Keyed by the entity and branch being edited, and by the fixed values
    // themselves: a tool refreshed in place keeps its `resetKey` and its branch
    // while its schema changes underneath, and a newly pinned field would
    // otherwise be rendered read-only and never seeded.
  }, [draftKey, seedKey]);

  // Read through a ref so the callback's identity is not a dependency. It has
  // to be one or the other, and a *stable* dependency is what this needs: a
  // nested form is handed a fresh closure every render, and re-running the
  // effect for that alone would toggle the parent's state (cleanup, then
  // re-report), re-render this form, and loop forever.
  const notifyValidity = useRef(onValidityChange);
  useEffect(() => {
    notifyValidity.current = onValidityChange;
  });

  // The cleanup mirrors the one in `useDraftValidity`: a form that is no longer
  // rendered holds no drafts, so an unmounted nested form must not leave the
  // outer one blocked. It runs in the same commit as the re-report, so the
  // transient `false` is never rendered.
  const hasInvalidDraft = invalidFields.size > 0 || rawJsonInvalid;
  useEffect(() => {
    notifyValidity.current?.(hasInvalidDraft);
    return () => notifyValidity.current?.(false);
  }, [hasInvalidDraft]);

  function handleFieldChange(fieldName: string, fieldValue: unknown) {
    onChange({ ...values, [fieldName]: fieldValue });
  }

  /**
   * Take the raw editor's object, and move the branch picker with it.
   *
   * Nothing in `values` names a branch, so the picker's index is held here and
   * is only ever re-derived when something says the values changed underneath
   * (`resetKey`, a rewritten union). Editing the discriminator in the raw
   * document is exactly that, and it has no other signal: without this, turning
   * `{"kind":"email"}` into `{"kind":"sms",…}` leaves the picker on Email, and
   * switching back to the widgets renders the Email branch over SMS values —
   * showing one shape while submitting another.
   *
   * The current branch is kept when the values identify none, rather than
   * snapping to the first: the user passes through that state every time they
   * clear the discriminator to retype it.
   */
  function handleRawArgumentsChange(next: Record<string, unknown>) {
    onChange(next);
    if (branches.length === 0) return;
    setBranchIndex(selectBranchIndex(branches, next) ?? branchIndex);
  }

  /**
   * Switch branches, and move `values` with the form.
   *
   * The fields the outgoing branch owned are dropped rather than left behind:
   * they are no longer rendered, so the user cannot see or clear them, and
   * submitting them would send the server arguments belonging to a shape the
   * call is not making. Whatever the base contributes is kept — it applies to
   * every branch — and the incoming branch's defaults (a discriminator `const`
   * among them) are seeded the way the initial ones were.
   */
  // The branch picker's option values are the branch indexes, as strings.
  function handleBranchSelect(value: string | null) {
    /* v8 ignore next -- Select only ever reports one of its own options */
    if (value !== null) handleBranchChange(Number(value));
  }

  function handleBranchChange(nextIndex: number) {
    const nextBranch = branches[nextIndex];
    /* v8 ignore next -- the Select's options are built from `branches` */
    if (!nextBranch) return;
    setBranchIndex(nextIndex);
    const nextProperties = nextBranch.schema.properties ?? {};
    // A value is carried unless it belonged to the outgoing branch's own shape:
    // a name **both** branches declare may be typed differently by each, so a
    // `3` typed into branch A's number field must not arrive in branch B's
    // checkbox. A name only the outgoing branch specialized still survives when
    // the incoming branch merely inherits the root's declaration — it is a root
    // argument there, and dropping it would erase a valid value. A field the
    // incoming branch pins to a `const` is never carried: the branches of a
    // discriminated union share the discriminator's *name* and disagree about
    // its value.
    const incoming = new Set(nextBranch.declaredFields);
    // `hasOwn` and `fromEntries`, never `values[name]` on its own or an
    // assignment: `constructor` is a legal argument name whose inherited value
    // would otherwise be read as one the user supplied, and `__proto__` is one
    // an assignment would drop into the legacy prototype setter.
    const carried = Object.fromEntries(
      Object.entries(nextProperties)
        .filter(
          ([name, fieldSchema]) =>
            // Own-property presence alone, `undefined` included: clearing a
            // number or JSON field leaves the name present with no value, and
            // that is the user's answer. Dropping it would let the defaults
            // below put the field's default back and undo the clear.
            Object.hasOwn(values, name) &&
            fieldSchema.const === undefined &&
            // Carried only where the incoming branch leaves the root's
            // declaration as it found it. Anything the incoming branch declares
            // itself is reset: it may type the name differently from wherever
            // the value was typed, so a `3` from a number field would otherwise
            // land in its checkbox.
            !incoming.has(name),
        )
        .map(([name]) => [name, values[name]]),
    );
    onChange({
      ...collectSchemaDefaults(nextBranch.schema, {}, depth),
      ...carried,
    });
  }

  /** The JSON editor, for a field no other widget can represent. */
  function renderJsonField(
    fieldName: string,
    fieldSchema: InspectorFormSchema,
  ) {
    // Seeding stopped at this level too, so the call goes out without whatever
    // defaults the schema has further down.
    const itemSchema = readFieldSchema(fieldSchema.items);
    const isPastNesting =
      depth >= MAX_DEPTH &&
      ((fieldSchema.type === "object" && declaresAnyFields(fieldSchema)) ||
        (fieldSchema.type === "array" &&
          itemSchema.type === "object" &&
          declaresAnyFields(itemSchema)));
    const description = isPastNesting
      ? [fieldSchema.description, DEFAULTS_NOT_FILLED_NOTE]
          .filter(Boolean)
          .join(" ")
      : fieldSchema.description;
    return (
      <SchemaJsonField
        // Holds local draft state, so — like the number field — it has to be
        // remounted when `resetKey` says the form moved to another entity.
        key={draftKey === undefined ? fieldName : `${draftKey}:${fieldName}`}
        fieldName={fieldName}
        label={fieldSchema.title ?? fieldName}
        description={description}
        withAsterisk={requiredFields.includes(fieldName)}
        disabled={disabled}
        // Raw and default kept apart, not pre-resolved (#2026).
        value={values[fieldName]}
        defaultValue={getDefaultValue(fieldSchema)}
        onChange={(val) => handleFieldChange(fieldName, val)}
        onValidityChange={reportFieldValidity}
      />
    );
  }

  function renderField(fieldName: string, rawSchema: InspectorFormSchema) {
    // Flatten a nullable union (`anyOf: [X, {type:"null"}]`, `type: [X,"null"]`)
    // before dispatching. Every branch below tests a single `type` string, so
    // without this an "optional and explicitly nullable" field — what Zod's
    // `.nullish()` emits — matches nothing and falls through to the raw-JSON
    // fallback, which is unusable for a value the user has to type (#1928).
    // Keywords of the wrong type are dropped with it, so everything read off
    // `fieldSchema` below has the type it is declared with.
    const fieldSchema = readFieldSchema(rawSchema);
    const isRequired = requiredFields.includes(fieldName);
    const label = fieldSchema.title ?? fieldName;
    const description = fieldSchema.description;
    const rawValue = resolveValue(values[fieldName], fieldSchema);

    // A field pinned to a single value, checked **before** any type dispatch.
    // `const` admits exactly one value, so every widget below it — the enum
    // select, the number box, the checkbox — would offer values the schema
    // forbids, and a schema carrying both `const` and `enum` would otherwise
    // reach the select and submit a sibling of the one legal answer. Rendered
    // read-only rather than editable for the same reason.
    //
    // Display only: the value that is *submitted* comes from `values`, seeded
    // from the same `const` by `collectSchemaDefaults`, so a non-string
    // constant keeps its type on the wire however it is shown here.
    if (fieldSchema.const !== undefined) {
      return (
        <SchemaConstField
          key={fieldName}
          fieldName={fieldName}
          label={label}
          description={description}
          disabled={disabled}
          isRequired={isRequired}
          constValue={fieldSchema.const}
          isSupplied={
            Object.hasOwn(values, fieldName) && values[fieldName] !== undefined
          }
          onChange={(val) => handleFieldChange(fieldName, val)}
          onValidityChange={reportFieldValidity}
        />
      );
    }

    // string with an enum whose members cannot be option values themselves
    const enumMembers: unknown[] | undefined = fieldSchema.enum;
    if (
      fieldSchema.type === "string" &&
      enumMembers &&
      !isOptionList(enumMembers)
    ) {
      const selected = indexOfMember(enumMembers, rawValue);
      if (selected >= 0 || fitsScalarWidget("string", rawValue)) {
        const handleMemberPick = (picked: string | null) =>
          handleFieldChange(
            fieldName,
            picked === null ? null : enumMembers[Number(picked)],
          );
        return (
          <EnumSelect
            key={fieldName}
            label={label}
            description={description}
            withAsterisk={isRequired}
            disabled={disabled}
            data={toIndexedOptions(enumMembers, fieldSchema.enumNames)}
            clearable={isClearable(fieldSchema)}
            value={selected >= 0 ? String(selected) : null}
            onChange={handleMemberPick}
          />
        );
      }
    }

    if (
      (fieldSchema.type === "string" ||
        fieldSchema.type === "number" ||
        fieldSchema.type === "integer" ||
        fieldSchema.type === "boolean") &&
      !fitsScalarWidget(fieldSchema.type, rawValue)
    ) {
      return renderJsonField(fieldName, fieldSchema);
    }

    // string with enum
    if (fieldSchema.type === "string" && fieldSchema.enum) {
      return (
        <EnumSelect
          key={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          data={toEnumData(fieldSchema.enum, fieldSchema.enumNames)}
          clearable={isClearable(fieldSchema)}
          value={(rawValue as string) ?? null}
          onChange={(val) => handleFieldChange(fieldName, val)}
        />
      );
    }

    // string with oneOf
    const oneOfData = fieldSchema.oneOf
      ? toConstOptions(fieldSchema.oneOf)
      : null;
    if (fieldSchema.type === "string" && oneOfData) {
      const data = oneOfData;
      return (
        <EnumSelect
          key={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          data={data}
          clearable={isClearable(fieldSchema)}
          value={(rawValue as string) ?? null}
          onChange={(val) => handleFieldChange(fieldName, val)}
        />
      );
    }

    // plain string
    if (fieldSchema.type === "string") {
      const clearButton = rawValue ? (
        <ClearButton onClick={() => handleFieldChange(fieldName, "")} />
      ) : null;
      const sharedProps = {
        label,
        description,
        withAsterisk: isRequired,
        disabled,
        value: (rawValue as string) ?? "",
        minLength: fieldSchema.minLength,
        maxLength: fieldSchema.maxLength,
        onChange: (
          event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>,
        ) => handleFieldChange(fieldName, event.currentTarget.value),
      };

      // Already enlarged: a text area, and no way back. The enlarge button is
      // gone rather than disabled — there is nothing left for it to do.
      if (enlargedFields.has(fieldName)) {
        return (
          <EnlargedStringField
            key={fieldName}
            {...sharedProps}
            caretAt={enlargeCarets.get(fieldName)}
            rightSectionWidth={ONE_ACTION_WIDTH}
            rightSection={clearButton}
          />
        );
      }

      const enlarge = () =>
        setEnlargedFields((previous) => new Set([...previous, fieldName]));

      // Enter both enlarges the field and enters the newline that was asked
      // for. Enlarging alone would consume the keystroke and leave the caret
      // where it was, so the next thing typed runs on from the last word — the
      // user pressed the key that means "new line" and got a reshaped box.
      //
      // The newline goes in at the field's own selection, exactly as it would
      // in a text area: split at the caret, and replace a selected range rather
      // than keeping it. Appending at the end instead would silently rewrite
      // the value whenever the caret was not already there — pressing Enter in
      // the middle of `abc|def` would produce `abcdef` with a trailing blank
      // line, which is not what any editor does and not what was asked for.
      //
      // A field with no room left for the newline is enlarged without one,
      // since the alternative is breaching a maxLength the schema states.
      const enlargeWithNewline = (input: HTMLInputElement) => {
        // The control's own value, not the form's. Two reasons, and the second
        // is the one that bites: it is the exact string the selection offsets
        // below index into, and it is always a string. `values` is a
        // `Record<string, unknown>` fed by whatever a server's schema declares,
        // so a non-string default on a string field (`default: 123`) arrives
        // here as a number — it renders as text, and would then throw on
        // `.slice`, turning a keystroke into a crashed panel.
        const current = input.value;
        // A control that cannot report a selection (`selectionStart` is null
        // for some input types) is treated as a caret at the end.
        const start = input.selectionStart ?? current.length;
        const end = input.selectionEnd ?? start;
        const next = `${current.slice(0, start)}\n${current.slice(end)}`;
        const fits =
          fieldSchema.maxLength === undefined ||
          countCodePoints(next) <= fieldSchema.maxLength;
        if (fits) handleFieldChange(fieldName, next);
        // The caret is recorded either way. The keyboard route always has a
        // real position, so dropping it when the newline does not fit would
        // send the caret to the end of a field the user was editing the middle
        // of — a second surprise on top of the newline they did not get.
        setEnlargeCarets((previous) =>
          new Map(previous).set(fieldName, fits ? start + 1 : start),
        );
        enlarge();
      };

      // The keyboard's way into multiline mode, now that the enlarge button is
      // out of the tab order (#2138). Enter is inert in this field — nothing
      // renders SchemaForm inside a `<form>`, so there is no implicit
      // submission to displace — and it is the very key a user presses trying
      // to enter the newline a single-line input swallows, which is what #2042
      // exists to fix. So the gesture that fails is the one that enlarges,
      // rather than a shortcut nobody would guess.
      //
      // Every condition below is load-bearing; none is incidental:
      //
      // - Shift+Enter is the other newline gesture, so it enlarges too.
      // - `isComposing` is the IME guard. Enter is also how a Japanese, Chinese
      //   or Korean input method commits the candidate being composed, and that
      //   keystroke means "accept this word", not "new line". Acting on it
      //   would enlarge the field and insert a stray newline every time such a
      //   user finished a word, making the field unusable for them.
      // - `keyCode === 229` is the same guard again, for WebKit. It is reported
      //   to fire `compositionend` *before* the committing keydown, which
      //   leaves `isComposing` already false by the time this runs; 229 is the
      //   pre-`isComposing` sentinel for "this key went to the IME" and is
      //   still set there. Kept despite `keyCode` being deprecated because
      //   nothing non-deprecated distinguishes that event, and it cannot misfire
      //   on a real Enter, which reports 13.
      // - The Ctrl/Cmd/Alt chords are deliberately left alone: those read as
      //   "submit" in a form, and a consumer binding one (run the tool) must
      //   not be overridden into enlarging a field instead.
      const handleEnlargeKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (
          event.key !== "Enter" ||
          event.nativeEvent.isComposing ||
          event.keyCode === IME_KEY_CODE ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey
        ) {
          return;
        }
        event.preventDefault();
        enlargeWithNewline(event.currentTarget);
      };

      return (
        <TextInput
          key={fieldName}
          {...sharedProps}
          rightSectionPointerEvents="auto"
          rightSectionWidth={clearButton ? TWO_ACTION_WIDTH : ONE_ACTION_WIDTH}
          onKeyDown={handleEnlargeKeyDown}
          // Announces that the field carries a shortcut at all. A keyboard user
          // no longer meets the button by tabbing, so without this the binding
          // is undiscoverable rather than merely unlabelled.
          aria-keyshortcuts="Enter"
          rightSection={
            <FieldActions>
              <EnlargeButton
                ariaLabel={`Enlarge ${label}`}
                disabled={disabled}
                onClick={enlarge}
              />
              {clearButton}
            </FieldActions>
          }
        />
      );
    }

    // number or integer
    if (fieldSchema.type === "number" || fieldSchema.type === "integer") {
      return (
        <SchemaNumberInput
          // The only field holding local state, so the only one that has to be
          // remounted when `resetKey` says the form moved to another entity.
          key={draftKey === undefined ? fieldName : `${draftKey}:${fieldName}`}
          fieldName={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          // Raw and default kept apart, not pre-resolved (#2026). Both admit
          // `null`, which a nullable number schema really produces.
          value={values[fieldName] as number | null | undefined}
          defaultValue={
            getDefaultValue(fieldSchema) as number | null | undefined
          }
          min={fieldSchema.minimum}
          max={fieldSchema.maximum}
          // An `integer` field rejects the decimal point outright rather than
          // accepting a value the schema forbids.
          allowDecimal={fieldSchema.type === "number"}
          onChange={(val) => handleFieldChange(fieldName, val)}
          onValidityChange={reportFieldValidity}
        />
      );
    }

    // boolean
    if (fieldSchema.type === "boolean") {
      return (
        <Checkbox
          key={fieldName}
          label={label}
          description={description}
          disabled={disabled}
          checked={(rawValue as boolean) ?? false}
          onChange={(event) =>
            handleFieldChange(fieldName, event.currentTarget.checked)
          }
        />
      );
    }

    // array of enum values (multi-select). Gated on the members being strings
    // for the same reason `toConstOptions` is: `MultiSelect` is string-valued,
    // so `items: { enum: [1, 2] }` would submit `["1"]` where the schema says
    // `[1]`. Reachable from a nullable array since the collapse landed, which
    // is what makes the guard load-bearing rather than theoretical.
    const items = withReadableKeywords(fieldSchema.items);
    const itemsEnum = items.enum;
    if (
      fieldSchema.type === "array" &&
      isStringEnum(itemsEnum) &&
      isOptionList(itemsEnum) &&
      fitsMultiSelect(rawValue)
    ) {
      const data = toEnumData(itemsEnum, items.enumNames);
      return (
        <EnumMultiSelect
          key={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          data={data}
          value={(rawValue as string[]) ?? []}
          onChange={(val) => handleFieldChange(fieldName, val)}
        />
      );
    }

    // array with items having anyOf
    const itemsAnyOfData = items.anyOf ? toConstOptions(items.anyOf) : null;
    if (
      fieldSchema.type === "array" &&
      itemsAnyOfData &&
      fitsMultiSelect(rawValue)
    ) {
      const data = itemsAnyOfData;
      return (
        <EnumMultiSelect
          key={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          data={data}
          value={(rawValue as string[]) ?? []}
          onChange={(val) => handleFieldChange(fieldName, val)}
        />
      );
    }

    // array of objects: a row per item, each its own sub-form (#2561). The
    // items schema is collapsed like a field's, so `items: X | null` qualifies.
    // A held value the rows cannot show faithfully keeps the JSON editor below.
    const itemSchema =
      fieldSchema.type === "array" && fieldSchema.items
        ? readFieldSchema(fieldSchema.items)
        : undefined;
    if (
      depth < MAX_DEPTH &&
      itemSchema?.type === "object" &&
      itemSchema.properties &&
      isObjectList(rawValue)
    ) {
      return (
        <ObjectArrayField
          // Holds row keys and row validity, so it remounts with the entity
          // like the other stateful fields.
          key={draftKey === undefined ? fieldName : `${draftKey}:${fieldName}`}
          fieldName={fieldName}
          label={label}
          description={description}
          withAsterisk={isRequired}
          disabled={disabled}
          value={rawValue}
          itemSchema={itemSchema}
          minItems={fieldSchema.minItems}
          maxItems={fieldSchema.maxItems}
          resetKey={draftKey}
          depth={depth + 1}
          onChange={(val) => handleFieldChange(fieldName, val)}
          onValidityChange={reportFieldValidity}
        />
      );
    }

    // nested object
    if (
      depth < MAX_DEPTH &&
      fieldSchema.type === "object" &&
      fieldSchema.properties
    ) {
      const FieldsStack = depth < MAX_INDENTED_DEPTH ? IndentedStack : Stack;
      return (
        <Stack key={fieldName} gap="sm">
          <FieldLabel>{label}</FieldLabel>
          {description && <FieldDescription>{description}</FieldDescription>}
          <FieldsStack gap="sm">
            <SchemaForm
              schema={fieldSchema}
              values={(rawValue as Record<string, unknown>) ?? {}}
              onChange={(nestedValues) =>
                handleFieldChange(fieldName, nestedValues)
              }
              disabled={disabled}
              // Sub-fields belong to the same entity, so they reset with it —
              // and to the branch it is being edited under, since two outer
              // alternatives can both carry this field and a nested form left
              // mounted across the switch would keep displaying the nested
              // branch chosen for the other one.
              resetKey={draftKey}
              // A nested form's invalid draft is the outer form's invalid draft,
              // so it reports through the same channel under this field's name.
              onValidityChange={(nestedInvalid) =>
                reportFieldValidity(fieldName, !nestedInvalid)
              }
              // The outer switch already edits this object as part of the whole
              // payload; a second one here would nest a JSON editor inside it.
              allowRawJson={false}
              depth={depth + 1}
            />
          </FieldsStack>
        </Stack>
      );
    }

    // fallback: JsonInput for complex schemas
    return renderJsonField(fieldName, fieldSchema);
  }

  return (
    <Stack gap="sm">
      {allowRawJson && (
        <Group justify="flex-end">
          <RawJsonSwitch
            checked={rawJsonMode}
            disabled={disabled}
            onChange={(event) => setRawJsonMode(event.currentTarget.checked)}
          />
        </Group>
      )}
      {activeBranch && branches.length > 1 && (
        <BranchSelect
          data={branches.map((branch, index) => ({
            value: String(index),
            label: branch.label,
          }))}
          value={String(branches.indexOf(activeBranch))}
          disabled={disabled}
          onChange={handleBranchSelect}
        />
      )}
      {rawJsonMode ? (
        // Keyed by the *entity* only, unlike the per-field editors, which are
        // keyed by entity and branch. This editor holds the whole arguments
        // object, which is not a per-branch thing: switching branches rewrites
        // `values`, and the re-sync below picks that up without a remount.
        // Keying it by branch too would remount it the moment an edit to the
        // discriminator moved the picker — reformatting the text the user was
        // typing and dropping their caret to the top.
        <RawArgumentsField
          key={resetKey ?? "raw-json"}
          values={values}
          onChange={handleRawArgumentsChange}
          disabled={disabled}
          onInvalidChange={reportRawJsonValidity}
          // The schema as the CLIENT resolves it — the whole `inputSchema`,
          // root composition and all — not the branch this form happens to be
          // rendering. `coercedArgumentNames` does its own branch selection
          // from the supplied values, the same way the conversion does.
          coercionSchema={enforceToolArgumentTypes ? schema : undefined}
        />
      ) : (
        <>
          {isMissingUnionFields && (
            <DeclinedUnionNote>{DECLINED_UNION_NOTE}</DeclinedUnionNote>
          )}
          {Object.entries(properties).map(([fieldName, fieldSchema]) =>
            renderField(fieldName, fieldSchema),
          )}
        </>
      )}
    </Stack>
  );
}
