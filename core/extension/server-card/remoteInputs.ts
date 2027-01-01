/**
 * The form a card remote's inputs become, and the config the filled form
 * resolves to (#3367). Shared by the Server Card import and the registry
 * `server.json` import, whose `remotes[]` entries have the same shape: before
 * this, a `server.json` remote dropped its `headers` and filled `{var}`
 * templates only from `default`.
 *
 * The mapping follows the spec's table (`specification/v2_server_cards.md`,
 * "Step 3"):
 *
 * | Card input           | Field                                               |
 * | -------------------- | --------------------------------------------------- |
 * | `isRequired`         | required; Add stays disabled until filled           |
 * | `isSecret`           | a password field, masked in the preview             |
 * | `choices`            | a select restricted to them (unless secret)         |
 * | `default`            | pre-filled                                          |
 * | `placeholder`        | placeholder text                                    |
 * | `value` (fixed)      | read-only, not a field                              |
 * | `format: number`     | a number field                                      |
 * | `format: boolean`    | a switch, sent as `"true"` / `"false"`              |
 * | `format: filepath`   | a text field plus a warning: a header has no file   |
 *
 * Which inputs are promptable, and how the filled values substitute, is the
 * SDK's: {@link requiredRemoteInputs} and {@link resolveRemote} (`sdkShim.ts`).
 * This module only shapes them for a form and turns the result into an
 * Inspector config.
 *
 * Pure and browser-safe.
 */

import { redactUrlQuery } from "../../mcp/fetchTracking.js";
import type {
  SseServerConfig,
  StreamableHttpServerConfig,
} from "../../mcp/types.js";
import {
  requiredRemoteInputs,
  resolveRemote,
  ServerCardError,
  type ServerCardInput,
  type ServerCardRemote,
} from "./sdkShim.js";

/** The control a field renders as. */
export type RemoteFieldControl =
  | "text"
  | "password"
  | "select"
  | "number"
  | "boolean";

/** One promptable input of a remote, ready for a form. */
export interface RemoteField {
  /** Key in the values map, and in {@link resolveRemote}'s `inputs`. */
  key: string;
  /** Where the input sits on the remote (`variables.region`, `headers.X-Key`). */
  path: string;
  /** What the field is for: a URL variable or an HTTP header. */
  section: RemoteSection;
  /** Field label: the variable or header name, with its header for a nested one. */
  label: string;
  control: RemoteFieldControl;
  required: boolean;
  /** Declared `isSecret`: entered masked and masked in the preview. */
  secret: boolean;
  description?: string;
  placeholder?: string;
  /** For a `select`: the only allowed values. */
  choices?: string[];
  /** Pre-filled value: the declared `default`. Empty when there is none. */
  initialValue: string;
}

/** An input whose value the card fixes; shown read-only, never a field. */
export interface FixedInput {
  name: string;
  /** The declared `value`, `{var}` references and all. */
  value: string;
}

/** Where a form shows an input: with the URL variables, or with the headers. */
type RemoteSection = "variable" | "header";

/**
 * A `{var}` the card fixes, with the section it belongs to (#3401): a header
 * template's variable sits with the headers, and so does a remote-level
 * variable that only a header references.
 */
export interface FixedVariable extends FixedInput {
  section: RemoteSection;
}

/** Everything a form needs to render one remote's inputs. */
export interface RemoteForm {
  fields: RemoteField[];
  /** Variables the card fixes. Not overridable: the resolver uses `value`. */
  fixedVariables: FixedVariable[];
  fixedHeaders: FixedInput[];
  /** Problems the form can show but not fix, such as a `filepath` header. */
  warnings: string[];
}

/** The control for an input's declaration. Also used for package arguments. */
export function controlFor(
  input: Pick<ServerCardInput, "choices" | "format">,
  secret: boolean,
): RemoteFieldControl {
  // Secret first: a select would show the chosen secret, and every offered
  // one, in clear text. `resolveRemote` still enforces the declared choices.
  if (secret) return "password";
  if (input.choices !== undefined && input.choices.length > 0) return "select";
  if (input.format === "number") return "number";
  if (input.format === "boolean") return "boolean";
  return "text";
}

function labelFor(path: string, key: string): string {
  // `headers.<name>.variables.<key>`: name the header the variable feeds.
  const nested = /^headers\.(.+)\.variables\./.exec(path);
  return nested?.[1] === undefined ? key : `${key} (in ${nested[1]})`;
}

/**
 * The section a fixed variable at `path` belongs to. A header's own variable
 * is a header's. A remote-level one fills every `{key}` in one flat namespace,
 * so it is a URL variable when the URL references it, and a header's when only
 * a header template does.
 */
function fixedSectionFor(
  remote: ServerCardRemote,
  path: string,
  key: string,
): RemoteSection {
  if (path.startsWith("headers.")) return "header";
  const reference = `{${key}}`;
  if (remote.url.includes(reference)) return "variable";
  const inHeader = (remote.headers ?? []).some(
    (header) => header.value?.includes(reference) === true,
  );
  return inHeader ? "header" : "variable";
}

/**
 * The form for `remote`: one field per promptable input, in the SDK's order
 * (URL variables, then headers and their nested variables), plus the headers
 * the card fixes.
 */
export function remoteForm(remote: ServerCardRemote): RemoteForm {
  const warnings: string[] = [];
  const fixedVariables: FixedVariable[] = [];
  // One flat namespace: a key declared secret anywhere is secret everywhere.
  const secret = secretKeys(remote);
  const seen = new Map<string, RemoteField>();
  const fields = requiredRemoteInputs(remote).flatMap(
    ({ key, path, input, required }): RemoteField[] => {
      // A key declared twice is one value: keep one field for it, required
      // if either declaration requires it.
      const earlier = seen.get(key);
      if (earlier !== undefined) {
        earlier.required ||= required;
        return [];
      }
      // A fixed `value` is not a prompt: an editable field would let the user
      // override it, and pre-filling the `default` would silently replace it.
      if (input.value !== undefined) {
        fixedVariables.push({
          name: labelFor(path, key),
          value: input.value,
          section: fixedSectionFor(remote, path, key),
        });
        return [];
      }
      if (input.format === "filepath" && path.startsWith("headers.")) {
        warnings.push(
          `${key} is declared as a file path, but a header has no file to read: enter the value itself.`,
        );
      }
      const field: RemoteField = {
        key,
        path,
        section: path.startsWith("variables.") ? "variable" : "header",
        label: labelFor(path, key),
        control: controlFor(input, secret.has(key)),
        required,
        secret: secret.has(key),
        ...(input.description === undefined
          ? {}
          : { description: input.description }),
        ...(input.placeholder === undefined
          ? {}
          : { placeholder: input.placeholder }),
        ...(input.choices === undefined || input.choices.length === 0
          ? {}
          : { choices: input.choices }),
        // A switch shows unchecked with no default, so submit what it shows.
        initialValue:
          input.default ?? (input.format === "boolean" ? "false" : ""),
      };
      seen.set(key, field);
      return [field];
    },
  );
  const fixedHeaders = (remote.headers ?? [])
    .filter((header) => header.value !== undefined)
    .map((header) => ({ name: header.name, value: header.value ?? "" }));
  return { fields, fixedVariables, fixedHeaders, warnings };
}

/** What the preview shows in place of a secret. */
const SECRET_URL_MASK = "********";

/**
 * The input keys whose value is secret. {@link resolveRemote} fills every
 * `{key}` from one flat namespace, so a secret declared anywhere (a URL
 * variable, a header, a header's nested variable) is secret wherever it is
 * referenced.
 */
function secretKeys(remote: ServerCardRemote): Set<string> {
  const keys = new Set<string>();
  for (const { key, input } of requiredRemoteInputs(remote)) {
    if (input.isSecret === true) keys.add(key);
  }
  for (const [name, input] of Object.entries(remote.variables ?? {})) {
    if (input.isSecret === true) keys.add(name);
  }
  return keys;
}

/**
 * The header names whose resolved value carries a secret: a header declared
 * `isSecret`, or a fixed one whose template references a secret key, declared
 * on the header itself or anywhere else on the remote. The preview masks
 * these.
 */
export function secretHeaderNames(remote: ServerCardRemote): Set<string> {
  const keys = secretKeys(remote);
  const names = new Set<string>();
  for (const header of remote.headers ?? []) {
    const referencesSecret = [...keys].some(
      (key) => header.value?.includes(`{${key}}`) === true,
    );
    // A promptable header is itself a key in the namespace, so a secret
    // declared under its name elsewhere fills it too.
    const sharesSecretKey = header.value === undefined && keys.has(header.name);
    if (header.isSecret === true || referencesSecret || sharesSecretKey) {
      names.add(header.name);
    }
  }
  return names;
}

/**
 * Every spelling of a secret value a run will send, longest first, for each
 * key the remote declares secret. A value is the one entered for the key or,
 * when none was, the declared `default`. A value the card fixes is public in
 * the card already, so it is left out unless an entered value overrides it.
 *
 * The spellings are the value itself, its two `encodeURI*` forms, its
 * `application/x-www-form-urlencoded` form (what query redaction writes back
 * when it re-serializes a query), and the exact text the resolver's URL
 * serialization made of it, which percent-encodes by URL component and so
 * matches none of the others in general (`a b[c]` becomes `a%20b[c]` in a
 * path).
 *
 * For masking text that may quote a resolved URL: a resolver diagnostic here,
 * and the CLI's error envelope once a `--server-card` run is connected
 * (#3394). Longest first, so a form that contains another is replaced whole.
 */
export function secretValueForms(
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
): string[] {
  const { all, byKey } = effectiveSecretValues(remote, inputs);
  const spelled = new Set<string>();
  for (const value of all) {
    spelled.add(value);
    spelled.add(encodeURI(value));
    spelled.add(encodeURIComponent(value));
    spelled.add(formEncoded(value));
  }
  for (const form of resolvedUrlForms(remote, inputs, byKey)) {
    spelled.add(form);
  }
  const forms = new Set<string>(spelled);
  for (const form of spelled) {
    // How query redaction re-serializes this text where it already sits in
    // a query: decoded, then form-encoded (`a%20b` is written back `a+b`).
    forms.add(new URLSearchParams(`k=${form}`).toString().slice(2));
  }
  forms.delete("");
  return [...forms].sort((a, b) => b.length - a.length);
}

/** `value` as `application/x-www-form-urlencoded` writes it. */
function formEncoded(value: string): string {
  return new URLSearchParams([["k", value]]).toString().slice(2);
}

/**
 * The secret values the run sends: `all` of them, a declaration's default
 * included wherever two declarations of one key differ, and `byKey`, the one
 * value per key that fills the URL.
 */
function effectiveSecretValues(
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
): { all: Set<string>; byKey: Map<string, string> } {
  const secret = secretKeys(remote);
  const all = new Set<string>();
  const byKey = new Map<string, string>();
  for (const { key, input } of requiredRemoteInputs(remote)) {
    if (!secret.has(key) || Object.hasOwn(inputs, key)) continue;
    if (input.value === undefined && input.default) {
      all.add(input.default);
      if (!byKey.has(key) || input === remote.variables?.[key]) {
        byKey.set(key, input.default);
      }
    }
  }
  for (const key of secret) {
    const value = inputs[key];
    if (!value) continue;
    all.add(value);
    byKey.set(key, value);
  }
  return { all, byKey };
}

/**
 * What the resolved URL contains in place of each secret in `values`: the URL
 * is resolved as sent, then again with one key set to a sentinel, and the
 * text the sentinel stands in for is read off the real URL. The sentinel pass
 * loosens that key's declaration (no `choices`, `default` or `format`), as
 * the display masking does, so the sentinel passes validation.
 */
function resolvedUrlForms(
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
  values: ReadonlyMap<string, string>,
): string[] {
  const urlOnly = { ...remote, headers: [] };
  let real: string;
  try {
    real = resolveRemote(urlOnly, inputs).url.href;
  } catch {
    // Nothing resolved, so nothing was sent: the raw forms cover any message.
    return [];
  }
  const forms: string[] = [];
  let wholeUrl = false;
  for (const key of values.keys()) {
    if (!remote.url.includes(`{${key}}`)) continue;
    const declared = remote.variables?.[key];
    const variables =
      declared === undefined
        ? remote.variables
        : { ...remote.variables, [key]: { isSecret: true } };
    let sentinel: string;
    try {
      sentinel = resolveRemote(
        { ...urlOnly, ...(variables && { variables }) },
        { ...inputs, [key]: SECRET_SENTINEL },
      ).url.href;
    } catch {
      // The sentinel cannot stand in where the value sits (a whole endpoint,
      // a scheme and host, a port).
      wholeUrl = true;
      continue;
    }
    const found = textBetween(real, sentinel.split(SECRET_SENTINEL));
    // Normalization moved the text around the value (a Punycode host, a
    // `..` path segment), or the value changed the URL's structure (its own
    // `?`, `#`, `&` or `=`), which query redaction can then split apart.
    if (found === undefined || found.some((form) => /[?#&=]/.test(form))) {
      wholeUrl = true;
    }
    forms.push(...(found ?? []));
  }
  if (wholeUrl) {
    // The URL is built from the secret in a way no part of it isolates, so
    // mask it whole, as written and as query redaction rewrites it.
    forms.push(real, redactUrlQuery(real));
  }
  return forms;
}

/**
 * The texts that fill the gaps between `pieces` in `whole`, when `whole` is
 * the pieces joined by them; `undefined` when it is not. Every gap is tried
 * at one length first (one URL component, one encoding); when that does not
 * rebuild `whole`, the gaps are found by searching for each next piece.
 */
function textBetween(
  whole: string,
  pieces: readonly string[],
): string[] | undefined {
  const gaps = pieces.length - 1;
  if (gaps === 0) return undefined;
  const fixed = pieces.reduce((sum, piece) => sum + piece.length, 0);
  const each = (whole.length - fixed) / gaps;
  if (Number.isInteger(each) && each > 0) {
    const found: string[] = [];
    let at = (pieces[0] ?? "").length;
    for (const piece of pieces.slice(1)) {
      found.push(whole.slice(at, at + each));
      at += each + piece.length;
    }
    if (rebuilds(whole, pieces, found)) return found;
  }
  const found: string[] = [];
  let at = (pieces[0] ?? "").length;
  for (const [index, piece] of pieces.slice(1).entries()) {
    const last = index === gaps - 1;
    const next = last ? whole.length - piece.length : whole.indexOf(piece, at);
    if (next < at) return undefined;
    found.push(whole.slice(at, next));
    at = next + piece.length;
  }
  return rebuilds(whole, pieces, found) ? found : undefined;
}

/** Whether `pieces` joined by `gaps` is `whole`. */
function rebuilds(
  whole: string,
  pieces: readonly string[],
  gaps: readonly string[],
): boolean {
  return (
    pieces.map((piece, index) => piece + (gaps[index] ?? "")).join("") === whole
  );
}

/** `text` with each of `forms` replaced by the secret mask. */
export function maskSecretValues(
  text: string,
  forms: readonly string[],
): string {
  let masked = text;
  for (const form of forms) masked = masked.split(form).join(SECRET_URL_MASK);
  return masked;
}

/**
 * `message` with every secret value masked. A resolver diagnostic can quote
 * the substituted URL (an invalid-URL error, say), which would otherwise show
 * a masked field's value in clear text.
 */
function redactSecrets(
  message: string,
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
): string {
  return maskSecretValues(message, secretValueForms(remote, inputs));
}

/**
 * Stands in for a secret during the display resolution. Lowercase letters only,
 * so neither percent-encoding nor host normalization alters it.
 */
const SECRET_SENTINEL = "inspectorsecretvalue";

/**
 * `href`, with the value of every secret URL variable masked, for display
 * only. The remote is resolved a second time with a sentinel for each secret,
 * so the masking follows the SDK's own substitution and encoding instead of
 * guessing them. Each secret declaration is loosened for that pass (no
 * `choices`, `default` or `format`), so the sentinel passes validation.
 * A secret the card fixes is public in the card already, so only an entered
 * or defaulted value is masked, including an entered value that overrides a
 * fixed one.
 */
function maskSecretVariables(
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
  href: string,
): string {
  const secret = secretKeys(remote);
  const variables: Record<string, ServerCardInput> = {};
  const masked: Record<string, string> = { ...inputs };
  let any = false;
  // A secret declared on a header still fills a `{key}` in the URL (one flat
  // namespace), so mask an undeclared URL reference to one as well.
  for (const key of secret) {
    if (Object.hasOwn(remote.variables ?? {}, key)) continue;
    if (!remote.url.includes(`{${key}}`) || !inputs[key]) continue;
    masked[key] = SECRET_SENTINEL;
    any = true;
  }
  for (const [name, input] of Object.entries(remote.variables ?? {})) {
    const entered = Object.hasOwn(inputs, name);
    const value = entered ? inputs[name] : input.default;
    if (
      !secret.has(name) ||
      // A fixed value is public only while nothing overrides it: a header's
      // nested variable of the same key is promptable, and an entered value
      // wins over the fixed one in the SDK's flat namespace.
      (input.value !== undefined && !entered) ||
      value === undefined ||
      value === ""
    ) {
      variables[name] = input;
      continue;
    }
    any = true;
    variables[name] = {
      ...(input.description === undefined
        ? {}
        : { description: input.description }),
      isSecret: true,
    };
    masked[name] = SECRET_SENTINEL;
  }
  if (!any) return href;
  try {
    // Without headers: only the URL is read, and a header's own requirements
    // must not fail a display of the URL.
    return resolveRemote({ ...remote, variables, headers: [] }, masked)
      .url.href.split(SECRET_SENTINEL)
      .join(SECRET_URL_MASK);
  } catch {
    // The sentinel cannot stand in everywhere a real value can (a secret
    // scheme-and-host, or a port). Show the template, which reveals nothing,
    // rather than block Add over a display-only failure.
    return remote.url;
  }
}

/** A remote resolved to what the import saves. */
export type RemoteResolution =
  | {
      ok: true;
      config: SseServerConfig | StreamableHttpServerConfig;
      /** The URL to show: `config.url` with secret variable values masked. */
      displayUrl: string;
      /** Header values to save on the server's settings. */
      headers: Record<string, string>;
    }
  | {
      ok: false;
      /** Every required input still empty, by key. */
      missing: string[];
      message: string;
      /**
       * The URL to show meanwhile: resolved from the URL's own variables with
       * secret values masked, or the template when even that cannot resolve.
       * Never the defaults-substituted URL, which would show a secret default.
       */
      displayUrl: string;
    };

/**
 * Resolves `remote` with the form's `values`. An empty value counts as not
 * entered, so a field the user cleared falls back to the declared default and
 * a required one is reported missing rather than saved as `""`.
 */
export function resolveRemoteImport(
  remote: ServerCardRemote,
  values: Readonly<Record<string, string>>,
): RemoteResolution {
  const inputs: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== "") inputs[key] = value;
  }
  try {
    const resolved = resolveRemote(remote, inputs);
    return {
      ok: true,
      config: { type: resolved.type, url: resolved.url.href },
      displayUrl: maskSecretVariables(remote, inputs, resolved.url.href),
      headers: resolved.headers,
    };
  } catch (error) {
    /* v8 ignore next -- resolveRemote throws only ServerCardError */
    if (!(error instanceof ServerCardError)) throw error;
    return {
      ok: false,
      missing: error.missing?.map((entry) => entry.key) ?? [],
      message: redactSecrets(error.message, remote, inputs),
      displayUrl: pendingDisplayUrl(remote, inputs),
    };
  }
}

/**
 * The URL to show while the remote does not resolve: a missing or invalid
 * header must not hide the URL, but the URL shown still masks every secret.
 */
function pendingDisplayUrl(
  remote: ServerCardRemote,
  inputs: Readonly<Record<string, string>>,
): string {
  try {
    const href = resolveRemote({ ...remote, headers: [] }, inputs).url.href;
    return maskSecretVariables(remote, inputs, href);
  } catch {
    // The URL's own inputs are incomplete or invalid: the template reveals
    // nothing.
    return remote.url;
  }
}
