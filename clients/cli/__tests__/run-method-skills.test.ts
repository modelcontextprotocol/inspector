import { describe, it, expect, vi } from "vitest";
import { runMethod } from "@inspector/core/cli/handlers/run-method.js";
import {
  skillVerificationEnvelopeCode,
  skillVerificationExitCode,
  summarizeSkillVerification,
} from "@inspector/core/cli/handlers/skills-verify.js";
import { EXIT_CODES } from "@inspector/core/cli/error-handler.js";
import type { InspectorClient } from "@inspector/core/mcp/index.js";
import type { SkillEntry } from "@inspector/core/extension/skills/schemas.js";
import { sha256Digest } from "@inspector/core/extension/skills/conformance.js";
import type { SkillVerifyReport } from "@inspector/core/extension/skills/verification.js";
import {
  partialMock,
  type PartialMock,
} from "@inspector/core/__tests__/partialMock.js";

/**
 * The three SEP-2640 methods the CLI gained in #2248, plus `--verify`.
 *
 * The store's cursor walk and the verification checks are covered where they
 * live (`managedSkillsState.test.ts`, `skillsVerification.test.ts`); what these
 * pin is the dispatcher's own decisions — which method reaches which client
 * call, what shape leaves as a result, and when the report sets a non-zero exit
 * code.
 */
const SKILL_MD = "---\nname: demo\ndescription: A demo\n---\n\n# Demo\n";

async function cleanEntry(): Promise<SkillEntry> {
  const bytes = new TextEncoder().encode(SKILL_MD);
  return {
    uri: "skill://demo/SKILL.md",
    frontmatter: { name: "demo", description: "A demo" },
    resources: [
      {
        uri: "skill://demo/SKILL.md",
        digest: await sha256Digest(bytes),
        size: bytes.byteLength,
      },
    ],
  };
}

function mockClient(
  overrides: PartialMock<InspectorClient> = {},
): InspectorClient {
  return partialMock<InspectorClient>({
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getStatus: vi.fn().mockReturnValue("connected"),
    getSkillsExtension: vi.fn().mockReturnValue({ directoryRead: true }),
    listSkills: vi.fn().mockResolvedValue({ skills: [] }),
    getSkill: vi.fn(),
    getSkillResult: vi.fn(),
    readResourceDirectory: vi.fn(),
    readResource: vi.fn().mockResolvedValue({
      result: { contents: [{ uri: "skill://demo/SKILL.md", text: SKILL_MD }] },
    }),
    ...overrides,
  });
}

describe("runMethod skills dispatch (#2248)", () => {
  it("returns the walked list for skills/list", async () => {
    const entry = await cleanEntry();
    const client = mockClient({
      listSkills: vi.fn().mockResolvedValue({ skills: [entry] }),
    });
    const outcome = await runMethod(client, { method: "skills/list" });
    expect(outcome).toEqual({
      kind: "result",
      result: { skills: [entry] },
      appInfo: undefined,
    });
  });

  it("rejects skills/list with a usage exit code when the server declares no extension", async () => {
    // The store answers "no extension" with an empty list, which is right for
    // a UI that must render something and wrong for a CLI: "no skills" and
    // "does not serve skills" are answers a script has to tell apart.
    const client = mockClient({
      getSkillsExtension: vi.fn().mockReturnValue(undefined),
    });
    await expect(runMethod(client, { method: "skills/list" })).rejects.toThrow(
      /does not declare/i,
    );
    await expect(
      runMethod(client, { method: "skills/list" }),
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.USAGE });
  });

  it("rejects skills/get too when the server declares no extension", async () => {
    // Declaring the extension commits a server to BOTH methods, so gating one
    // and not the other is inconsistent with the thing being checked — and an
    // undeclared server's -32601 is indistinguishable to a script from the
    // -32602 a declared server returns for a URI it does not serve.
    const client = mockClient({
      getSkillsExtension: vi.fn().mockReturnValue(undefined),
      getSkillResult: vi.fn(),
    });
    await expect(
      runMethod(client, { method: "skills/get", uri: "skill://x/SKILL.md" }),
    ).rejects.toMatchObject({ exitCode: EXIT_CODES.USAGE });
    expect(client.getSkillResult).not.toHaveBeenCalled();
  });

  it("keeps the { skill } envelope on skills/get", async () => {
    // The client unwraps it for callers that want the entry; a CLI whose
    // contract is "print the result" must not quietly reshape the wire form.
    const entry = await cleanEntry();
    const client = mockClient({
      getSkillResult: vi.fn().mockResolvedValue({ skill: entry }),
    });
    const outcome = await runMethod(client, {
      method: "skills/get",
      uri: entry.uri,
    });
    expect(outcome).toMatchObject({ result: { skill: entry } });
  });

  it("prints the whole skills/get envelope, not just the entry", async () => {
    // SEP-2640 leaves it open whether this result carries `ttlMs`/`cacheScope`,
    // so a server may send them — and unwrapping to the entry discarded exactly
    // those, from a path whose contract is "print the result" (Copilot).
    const entry = await cleanEntry();
    const envelope = {
      skill: entry,
      resultType: "complete",
      ttlMs: 60,
      cacheScope: "public",
    };
    const client = mockClient({
      getSkillResult: vi.fn().mockResolvedValue(envelope),
    });
    const outcome = await runMethod(client, {
      method: "skills/get",
      uri: entry.uri,
    });
    expect(outcome).toMatchObject({ result: envelope });
  });

  it("requires --uri for skills/get", async () => {
    await expect(
      runMethod(mockClient(), { method: "skills/get" }),
    ).rejects.toThrow(/URI is required/);
  });

  it("requires --uri for resources/directory/read", async () => {
    await expect(
      runMethod(mockClient(), { method: "resources/directory/read" }),
    ).rejects.toThrow(/URI is required/);
  });

  it("returns one page of resources/directory/read and forwards the cursor", async () => {
    // One page, not a walk: the SEP says the listing is not recursive and the
    // client descends, so aggregating here would present a subtree as a
    // directory.
    const page = { resources: [], nextCursor: "2" };
    const readResourceDirectory = vi.fn().mockResolvedValue(page);
    const client = mockClient({ readResourceDirectory });
    const outcome = await runMethod(client, {
      method: "resources/directory/read",
      uri: "skill://demo",
      cursor: "1",
    });
    expect(readResourceDirectory).toHaveBeenCalledWith(
      "skill://demo",
      "1",
      undefined,
    );
    expect(outcome).toMatchObject({ result: page });
  });

  it("--verify emits one NDJSON report per skill with no exit code when clean", async () => {
    const entry = await cleanEntry();
    const client = mockClient({
      listSkills: vi.fn().mockResolvedValue({ skills: [entry] }),
    });
    const outcome = await runMethod(client, {
      method: "skills/list",
      verify: true,
    });
    expect(outcome.kind).toBe("ndjson");
    if (outcome.kind !== "ndjson") throw new Error("unreachable");
    expect(outcome.lines).toHaveLength(1);
    expect((outcome.lines[0] as SkillVerifyReport).ok).toBe(true);
    expect(outcome.summary).toMatch(/no conformance errors/);
    expect(outcome.exitCode).toBeUndefined();
  });

  it("--verify sets the skills exit code when a skill fails", async () => {
    const entry = await cleanEntry();
    const client = mockClient({
      listSkills: vi.fn().mockResolvedValue({ skills: [entry] }),
      readResource: vi.fn().mockResolvedValue({
        result: {
          contents: [{ uri: entry.uri, text: "totally different bytes" }],
        },
      }),
    });
    const outcome = await runMethod(client, {
      method: "skills/list",
      verify: true,
    });
    if (outcome.kind !== "ndjson") throw new Error("unreachable");
    expect(outcome.exitCode).toBe(EXIT_CODES.SKILL_NONCONFORMANT);
    // Its own code, not SCHEMA_UNPORTABLE — an unportable tool schema and a
    // tampered skill digest are different CI failures.
    expect(EXIT_CODES.SKILL_NONCONFORMANT).not.toBe(
      EXIT_CODES.SCHEMA_UNPORTABLE,
    );
  });

  it("exits 8, not 7, when the walk was only truncated", async () => {
    // SEP-2640 states the read limits as SHOULD NOT and lets hosts support
    // more, so exiting `SKILL_NONCONFORMANT` would call a conforming server
    // nonconformant — while exiting 0 would report success for entries nobody
    // fetched (Copilot).
    const md = "---\nname: many\ndescription: Big\n---\n\n# many\n";
    const enc = new TextEncoder();
    const selfDigest = await sha256Digest(enc.encode(md));
    const bodyDigest = await sha256Digest(enc.encode("x"));
    const entry: SkillEntry = {
      uri: "skill://many/SKILL.md",
      frontmatter: { name: "many", description: "Big" },
      resources: Array.from({ length: 600 }, (_, i) =>
        i === 0
          ? {
              uri: "skill://many/SKILL.md",
              digest: selfDigest,
              size: enc.encode(md).byteLength,
            }
          : { uri: `skill://many/f${i}.md`, digest: bodyDigest, size: 1 },
      ),
    };
    const client = mockClient({
      listSkills: vi.fn().mockResolvedValue({ skills: [entry] }),
      readResource: vi.fn(async (uri: string) => ({
        result: {
          contents: [{ uri, text: uri.endsWith("/SKILL.md") ? md : "x" }],
        },
      })),
    });
    const outcome = await runMethod(client, {
      method: "skills/list",
      verify: true,
    });
    if (outcome.kind !== "ndjson") throw new Error("unreachable");
    expect(outcome.exitCode).toBe(EXIT_CODES.SKILL_INCOMPLETE);
    expect(EXIT_CODES.SKILL_INCOMPLETE).not.toBe(
      EXIT_CODES.SKILL_NONCONFORMANT,
    );
  });

  it("exits 13 and never says Verified over an empty catalog (#2986)", async () => {
    // `allSkillsVerified([])` is vacuously true, so a server whose skills were
    // all dropped at load used to pass the gate with "Verified 0 skills".
    const outcome = await runMethod(mockClient(), {
      method: "skills/list",
      verify: true,
    });
    if (outcome.kind !== "ndjson") throw new Error("unreachable");
    expect(outcome.lines).toEqual([]);
    expect(outcome.exitCode).toBe(EXIT_CODES.SKILL_CATALOG_EMPTY);
    expect(outcome.summary).toBe(
      "No skills to verify: skills/list returned an empty catalog, so nothing was checked.",
    );
  });

  describe("a dynamic skill (#2405)", () => {
    const dynamicEntry: SkillEntry = {
      uri: "skill://demo/SKILL.md",
      frontmatter: { name: "demo", description: "A demo" },
      resources: "dynamic",
    };

    it("reports unverifiable and exits 0 by default", async () => {
      // `"dynamic"` is a conforming wire form, so the default run still
      // succeeds — but the report and the headline no longer say "verified"
      // for a skill nothing was hashed of.
      const client = mockClient({
        listSkills: vi.fn().mockResolvedValue({ skills: [dynamicEntry] }),
      });
      const outcome = await runMethod(client, {
        method: "skills/list",
        verify: true,
      });
      if (outcome.kind !== "ndjson") throw new Error("unreachable");
      const report = outcome.lines[0] as SkillVerifyReport;
      expect(report.ok).toBe(true);
      expect(report.outcome).toBe("unverifiable");
      expect(outcome.summary).not.toMatch(/^Verified/);
      expect(outcome.exitCode).toBeUndefined();
    });

    it("exits 9 under --require-digests, for skills/list and skills/get", async () => {
      const client = mockClient({
        listSkills: vi.fn().mockResolvedValue({ skills: [dynamicEntry] }),
        getSkillResult: vi.fn().mockResolvedValue({ skill: dynamicEntry }),
      });
      const listed = await runMethod(client, {
        method: "skills/list",
        verify: true,
        requireDigests: true,
      });
      const got = await runMethod(client, {
        method: "skills/get",
        uri: dynamicEntry.uri,
        verify: true,
        requireDigests: true,
      });
      if (listed.kind !== "ndjson" || got.kind !== "ndjson")
        throw new Error("unreachable");
      expect(listed.exitCode).toBe(EXIT_CODES.SKILL_UNVERIFIABLE);
      expect(got.exitCode).toBe(EXIT_CODES.SKILL_UNVERIFIABLE);
    });
  });

  it("--verify works on a single skills/get", async () => {
    const entry = await cleanEntry();
    const client = mockClient({
      getSkillResult: vi.fn().mockResolvedValue({ skill: entry }),
    });
    const outcome = await runMethod(client, {
      method: "skills/get",
      uri: entry.uri,
      verify: true,
    });
    expect(outcome.kind).toBe("ndjson");
    if (outcome.kind !== "ndjson") throw new Error("unreachable");
    expect(outcome.lines).toHaveLength(1);
  });
});

describe("summarizeSkillVerification (#2248)", () => {
  const report = (
    over: Partial<SkillVerifyReport> = {},
  ): SkillVerifyReport => ({
    uri: "skill://demo/SKILL.md",
    name: "demo",
    conformance: [],
    frontmatter: [],
    files: [{ uri: "skill://demo/SKILL.md", status: "verified" }],
    ok: true,
    outcome: "verified",
    ...over,
  });

  it("reports a clean run with singular wording for one skill", () => {
    expect(summarizeSkillVerification([report()])).toBe(
      "Verified 1 skill and 1 file: no conformance errors.",
    );
  });

  it("pluralizes for more than one", () => {
    expect(summarizeSkillVerification([report(), report()])).toBe(
      "Verified 2 skills and 2 files: no conformance errors.",
    );
  });

  it("counts failures and digest mismatches separately", () => {
    // A skill can fail on a conformance error with no mismatched file at all,
    // so collapsing the two counts would misreport the cause.
    const failed = report({
      ok: false,
      outcome: "failed",
      files: [{ uri: "skill://demo/SKILL.md", status: "mismatch" }],
    });
    expect(summarizeSkillVerification([report(), failed])).toBe(
      "1 of 2 skills failed verification (1 digest/size mismatch across 2 files).",
    );
  });

  it("reports a failure with no mismatched file", () => {
    const failed = report({ ok: false, outcome: "failed", files: [] });
    expect(summarizeSkillVerification([failed])).toBe(
      "1 of 1 skill failed verification (0 digest/size mismatch across 0 files).",
    );
  });

  it("does not claim a truncated walk verified", () => {
    // An `incomplete` report keeps `ok: true` — nothing checked was wrong —
    // so a summary branching on `ok` printed "no conformance errors" one line
    // before the run exited SKILL_INCOMPLETE (Copilot).
    const cut = report({
      outcome: "incomplete",
      incomplete: "Stopped after 2 of 9 manifest entries.",
    });
    expect(summarizeSkillVerification([cut])).toBe(
      "Checked 1 skill and 1 file: no conformance errors in what was read." +
        " 1 of 1 skill could not be fully checked: the read bounds stopped the walk.",
    );
  });

  it("does not say Verified when a skill advertised no digests (#2405)", () => {
    const dynamic = report({ outcome: "unverifiable", files: [] });
    expect(summarizeSkillVerification([dynamic])).toBe(
      "Checked 1 skill and 0 files: no conformance errors." +
        ' 1 of 1 skill advertised no digests (resources: "dynamic"), so its integrity was not checked.',
    );
    expect(summarizeSkillVerification([report(), dynamic, dynamic])).toBe(
      "Checked 3 skills and 1 file: no conformance errors." +
        ' 2 of 3 skills advertised no digests (resources: "dynamic"), so their integrity was not checked.',
    );
  });

  it("reports a mixed catalog on both counts", () => {
    // The louder verdict must not hide the quieter one: a caller told only
    // about the failure would think the rest of the catalog was cleared.
    const failed = report({
      ok: false,
      outcome: "failed",
      files: [{ uri: "skill://demo/SKILL.md", status: "mismatch" }],
    });
    const cut = report({ outcome: "incomplete", incomplete: "Stopped." });
    expect(summarizeSkillVerification([report(), failed, cut])).toBe(
      "1 of 3 skills failed verification (1 digest/size mismatch across 3 files)." +
        " 1 of 3 skills could not be fully checked: the read bounds stopped the walk.",
    );
  });
});

describe("skillVerificationExitCode (#2405)", () => {
  const withOutcome = (
    outcome: SkillVerifyReport["outcome"],
  ): SkillVerifyReport => ({
    uri: "skill://demo/SKILL.md",
    name: "demo",
    conformance: [],
    frontmatter: [],
    files: [],
    ok: outcome !== "failed",
    outcome,
  });

  it.each<
    [string, SkillVerifyReport["outcome"][], boolean, number | undefined]
  >([
    ["all verified", ["verified"], true, undefined],
    // #2986: no reports is not "all verified", with or without the flag.
    ["empty catalog, default", [], false, EXIT_CODES.SKILL_CATALOG_EMPTY],
    [
      "empty catalog, --require-digests",
      [],
      true,
      EXIT_CODES.SKILL_CATALOG_EMPTY,
    ],
    ["unverifiable, default", ["verified", "unverifiable"], false, undefined],
    [
      "unverifiable, --require-digests",
      ["verified", "unverifiable"],
      true,
      EXIT_CODES.SKILL_UNVERIFIABLE,
    ],
    // Precedence: a louder verdict is never masked by a quieter one.
    [
      "incomplete outranks unverifiable",
      ["unverifiable", "incomplete"],
      true,
      EXIT_CODES.SKILL_INCOMPLETE,
    ],
    [
      "failed outranks everything",
      ["unverifiable", "incomplete", "failed"],
      true,
      EXIT_CODES.SKILL_NONCONFORMANT,
    ],
  ])("%s", (_label, outcomes, requireDigests, expected) => {
    expect(
      skillVerificationExitCode(outcomes.map(withOutcome), requireDigests),
    ).toBe(expected);
  });

  it("is a code of its own", () => {
    expect(
      new Set([
        EXIT_CODES.SKILL_NONCONFORMANT,
        EXIT_CODES.SKILL_INCOMPLETE,
        EXIT_CODES.SKILL_UNVERIFIABLE,
        EXIT_CODES.SKILL_CATALOG_EMPTY,
      ]).size,
    ).toBe(4);
  });
});

describe("skillVerificationEnvelopeCode (#2986)", () => {
  it.each([
    [EXIT_CODES.SKILL_NONCONFORMANT, "skills_nonconformant"],
    [EXIT_CODES.SKILL_INCOMPLETE, "skills_incomplete"],
    [EXIT_CODES.SKILL_UNVERIFIABLE, "skills_unverifiable"],
    [EXIT_CODES.SKILL_CATALOG_EMPTY, "skills_empty"],
  ])("maps exit %i to %s", (exitCode, code) => {
    expect(skillVerificationEnvelopeCode(exitCode)).toBe(code);
  });
});
