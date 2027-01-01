import { StrictMode, useState } from "react";
import { describe, it, expect, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import type { SkillEntry } from "@inspector/core/extension/skills/schemas";
import {
  sha256Digest,
  textToBytes,
} from "@inspector/core/extension/skills/conformance";
import {
  act,
  renderWithMantine,
  screen,
  waitFor,
  within,
} from "../../../test/renderWithMantine";
import {
  SkillsScreen,
  type SkillsScreenProps,
  type SkillsUiState,
} from "./SkillsScreen";
import { EMPTY_SKILLS_UI } from "../screenUiState";
import { getAceText } from "../../../test/aceEditor";
import { nestedObject } from "../../../test/fixtures/nestedJson";
import { MAX_JSON_FORMAT_DEPTH } from "../../../utils/jsonFormat";

const REF_TEXT = "# Column rules\n";
// A real SKILL.md carries frontmatter, and the screen now splits it out of the
// served bytes (#2263) — so the fixture has to have some, or the Frontmatter
// section it drives would never render here.
const SELF_TEXT = "---\nname: data-analysis\n---\n\n# data-analysis\n";
const NOTES_TEXT = "different\n";
// Computed once at module load so each fixture's advertised digest really is
// the digest of the bytes the fake read returns — a hard-coded constant would
// make the "verified" test pass for the wrong reason if the encoder changed.
const REF_DIGEST = await sha256Digest(textToBytes(REF_TEXT));
const SELF_DIGEST = await sha256Digest(textToBytes(SELF_TEXT));

type Frontmatter = { name: string; description: string };

/**
 * The `SKILL.md` a given frontmatter implies.
 *
 * Every fixture's served file is built from the very frontmatter its entry
 * advertises, so the two agree by construction. SEP-2640 requires that match
 * field for field and #2248 added the check that enforces it — hand-writing
 * the file instead would report a frontmatter discrepancy in every fixture
 * here, drowning the tests that are actually about one. Same discipline, and
 * the same reason, as `skillMd` in `test-servers/src/skills.ts`.
 */
function skillMdFor(fm: Frontmatter): string {
  return `---\nname: ${fm.name}\ndescription: ${fm.description}\n---\n\n# ${fm.name}\n`;
}

/** The entry's own SKILL.md manifest row: derived text, and its real digest. */
async function selfEntry(uri: string, fm: Frontmatter) {
  const text = skillMdFor(fm);
  return {
    uri,
    digest: await sha256Digest(textToBytes(text)),
    size: textToBytes(text).byteLength,
  };
}

const CLEAN_FM: Frontmatter = {
  name: "data-analysis",
  description: "Analyze a CSV and summarize its columns",
};
const TAMPERED_FM: Frontmatter = {
  name: "tampered",
  description: "Bad digest",
};
const DYNAMIC_FM: Frontmatter = {
  name: "dynamic-report",
  description: "Generated files",
};
const MISMATCHED_FM: Frontmatter = {
  name: "right-name",
  description: "Name disagreement",
};

// Every manifest lists the skill's own SKILL.md: a manifest is the complete
// file set, so one that omits it is a `manifest-missing-self` error and no
// fixture here would be "clean".
const CLEAN_SKILL: SkillEntry = {
  uri: "skill://data-analysis/SKILL.md",
  frontmatter: CLEAN_FM,
  resources: [
    await selfEntry("skill://data-analysis/SKILL.md", CLEAN_FM),
    {
      uri: "skill://data-analysis/reference.md",
      digest: REF_DIGEST,
      size: textToBytes(REF_TEXT).byteLength,
    },
  ],
};

const TAMPERED_SKILL: SkillEntry = {
  uri: "skill://tampered/SKILL.md",
  frontmatter: TAMPERED_FM,
  resources: [
    await selfEntry("skill://tampered/SKILL.md", TAMPERED_FM),
    {
      // A well-formed digest of bytes the fake read does not return, and a
      // size that agrees — so the failure reported is a *digest* mismatch and
      // not the cheaper size cross-check.
      uri: "skill://tampered/notes.md",
      digest: `sha256:${"b".repeat(64)}`,
      size: textToBytes(NOTES_TEXT).byteLength,
    },
  ],
};

const DYNAMIC_SKILL: SkillEntry = {
  uri: "skill://dynamic-report/SKILL.md",
  frontmatter: DYNAMIC_FM,
  resources: "dynamic",
};

const MISMATCHED_SKILL: SkillEntry = {
  uri: "skill://wrong-folder/SKILL.md",
  frontmatter: MISMATCHED_FM,
  resources: [await selfEntry("skill://wrong-folder/SKILL.md", MISMATCHED_FM)],
};

// Two skills sharing a name, and otherwise **fully conforming** — SEP-2640
// requires only that the segment before /SKILL.md equal `frontmatter.name`,
// which multi-segment paths satisfy while still sharing a final segment. Their
// manifests list their own SKILL.md and their served files are derived from
// their frontmatter, so the collision is genuinely their ONLY finding; a
// fixture with an incidental `manifest-missing-self` would make the tests below
// pass for the wrong reason.
const ACME_REPORTS_FM: Frontmatter = {
  name: "reports",
  description: "Build the weekly report from the acme ledger",
};
const GLOBEX_REPORTS_FM: Frontmatter = {
  name: "reports",
  description: "Build the weekly report from the globex ledger",
};
const ACME: SkillEntry = {
  uri: "skill://acme/reports/SKILL.md",
  frontmatter: ACME_REPORTS_FM,
  resources: [
    await selfEntry("skill://acme/reports/SKILL.md", ACME_REPORTS_FM),
  ],
};
const GLOBEX: SkillEntry = {
  uri: "skill://globex/reports/SKILL.md",
  frontmatter: GLOBEX_REPORTS_FM,
  resources: [
    await selfEntry("skill://globex/reports/SKILL.md", GLOBEX_REPORTS_FM),
  ],
};

const ALL_SKILLS = [
  CLEAN_SKILL,
  TAMPERED_SKILL,
  DYNAMIC_SKILL,
  MISMATCHED_SKILL,
];

/** Everything `readFixtureFile` can serve a `SKILL.md` for. */
const SERVED_SKILLS = [...ALL_SKILLS, ACME, GLOBEX];

/** The many-row fixture's frontmatter, shared with the stub that serves it. */
const MANY_FM: Frontmatter = { name: "many", description: "Many rows" };

/**
 * A `resources/read` that serves the fixture bytes for any known URI. A skill's
 * own `SKILL.md` comes from {@link skillMdFor}, so it agrees with the entry's
 * advertised frontmatter by construction; a test that needs a disagreement
 * supplies its own entry.
 */
const readFixtureFile = vi.fn(async (uri: string) => {
  if (uri === "skill://data-analysis/reference.md") return { text: REF_TEXT };
  if (uri === "skill://tampered/notes.md") return { text: NOTES_TEXT };
  // Every fixture, not only the four in the default catalog — the collision
  // pair is served here too, or it would be handed another skill's SKILL.md and
  // report a frontmatter mismatch that the fixture never meant to demonstrate.
  const owner = SERVED_SKILLS.find((skill) => skill.uri === uri);
  return {
    text: owner ? skillMdFor(owner.frontmatter as Frontmatter) : SELF_TEXT,
    mimeType: "text/markdown",
  };
});

/**
 * Let the reads a render or a released promise started run to completion
 * inside `act`. Selecting a skill kicks off its SKILL.md read (and whatever a
 * test resolves by hand); left alone, those land after the test body returns,
 * where React reports them as unwrapped updates (#2507). Settling first also
 * means an assertion sees the screen those reads produce, not the frame before.
 */
async function settle(): Promise<void> {
  await act(() => new Promise<void>((r) => setTimeout(r, 0)));
}

const baseProps: SkillsScreenProps = {
  sessionKey: "session-1",
  skills: ALL_SKILLS,
  pageCount: 2,
  ui: EMPTY_SKILLS_UI,
  onUiChange: vi.fn(),
  onRefreshList: vi.fn(),
  onReadSkillFile: readFixtureFile,
  // Echoes back the very entry `skills/list` advertised, so the default is the
  // agreeing case; tests that care about a disagreement override it.
  onGetSkill: vi.fn(async (uri: string) => {
    const found = ALL_SKILLS.find((skill) => skill.uri === uri);
    if (!found) throw new Error(`Unknown skill uri: ${uri}`);
    return found;
  }),
};

// SkillsScreen is controlled: the selection and the sidebar search live in the
// parent (App) as one `ui` object so they persist across tab navigation
// (#1417). This host holds that state so clicking a skill actually selects it.
function ControlledSkillsScreen(props: Partial<SkillsScreenProps> = {}) {
  const [ui, setUi] = useState<SkillsUiState>({
    ...EMPTY_SKILLS_UI,
    ...props.ui,
  });
  return (
    <SkillsScreen
      {...baseProps}
      {...props}
      ui={ui}
      onUiChange={(next) => {
        setUi(next);
        props.onUiChange?.(next);
      }}
    />
  );
}

// Mantine puts a Badge's colour on the ROOT as CSS custom properties, while
// `getByText` matches the inner label span — so the colour has to be read from
// the enclosing root rather than from the matched node.
function badgeStyle(text: RegExp): string {
  const root = screen.getByText(text).closest(".mantine-Badge-root");
  return root?.getAttribute("style") ?? "";
}

describe("SkillsScreen", () => {
  it("renders the empty state until a skill is selected", () => {
    renderWithMantine(<SkillsScreen {...baseProps} />);
    expect(
      screen.getByText("Select a skill to view details"),
    ).toBeInTheDocument();
  });

  it("exposes the readiness contract the headless tab smoke keys off", () => {
    renderWithMantine(<SkillsScreen {...baseProps} />);
    const root = screen.getByTestId("skills-screen");
    expect(root).toHaveAttribute("data-skill-count", "4");
    expect(root).toHaveAttribute("data-skill-page-count", "2");
  });

  it("says the list was empty without claiming there are no skills", () => {
    // SEP-2640 lets a server return an empty or partial catalog and says an
    // empty result is not proof it has none — an unlisted skill is still
    // fetchable by URI — so "No skills" would be the tool asserting something
    // the protocol explicitly does not.
    renderWithMantine(<SkillsScreen {...baseProps} skills={[]} />);
    expect(screen.getByText("No skills listed")).toBeInTheDocument();
    expect(screen.queryByText("No skills")).not.toBeInTheDocument();
  });

  it("renders a load failure above the list", () => {
    renderWithMantine(
      <SkillsScreen {...baseProps} loadError={new Error("nope")} />,
    );
    expect(screen.getByText("Could not load skills")).toBeInTheDocument();
    expect(screen.getByText("nope")).toBeInTheDocument();
  });

  it("filters the sidebar by name and by URI", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.type(screen.getByLabelText("Search skills"), "wrong-folder");
    // The matching skill's *name* is `right-name`, so a hit here proves the URI
    // is searched too and not just the display name.
    expect(screen.getByText("right-name")).toBeInTheDocument();
    expect(screen.queryByText("data-analysis")).not.toBeInTheDocument();
  });

  it("calls onRefreshList when Refresh is clicked", async () => {
    const user = userEvent.setup();
    const onRefreshList = vi.fn();
    renderWithMantine(
      <SkillsScreen {...baseProps} onRefreshList={onRefreshList} />,
    );
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(onRefreshList).toHaveBeenCalled();
  });

  it("collapses Conformance for a clean entry, and still reports it on expand", async () => {
    // A clean entry opens collapsed (#2263): the header badge already says
    // "0 error(s), 0 warning(s)", so an expanded "Conforms" panel is only
    // taking space the file viewer could use. The verdict is still there.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    const control = screen.getByRole("button", { name: /Conformance/ });
    expect(control).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("No structural issues")).not.toBeInTheDocument();

    await user.click(control);
    expect(screen.getByText("No structural issues")).toBeInTheDocument();
    expect(screen.queryByTestId("skill-issues")).not.toBeInTheDocument();
  });

  it("collapses Conformance for a clean skill selected BEFORE mount", async () => {
    // `useValueChange` deliberately does not fire on the first render, so the
    // auto-collapse it drives cannot cover a screen that mounts with a skill
    // already chosen — a restored `SkillsUiState` does exactly that. The
    // initialiser has to apply the same rule, or the behaviour only starts
    // working after some later selection change (#2263).
    renderWithMantine(
      <SkillsScreen
        {...baseProps}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await settle();
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("opens Conformance for a skill WITH findings selected before mount", async () => {
    renderWithMantine(
      <SkillsScreen
        {...baseProps}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: MISMATCHED_SKILL.uri }}
      />,
    );
    await settle();
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("opens Conformance for an entry that has findings", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("right-name"));
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(screen.getByTestId("skill-issues")).toBeInTheDocument();
  });

  it("re-opens Conformance when switching from a clean entry to a broken one", async () => {
    // The section tracks the signal rather than latching: a user who lands on a
    // clean skill and then picks a broken one must not have the findings hidden
    // behind a click.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await user.click(screen.getByText("right-name"));
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("reports a digest mismatch in Conformance, with its own red badge", async () => {
    // `tampered-notes` is structurally clean but serves bytes that do not match
    // its manifest, so its Conformance section starts collapsed — pressing
    // Verify has to open it, or the verdict lands where nobody can see it
    // (#2263). The mismatch count is a separate badge because it is a RUNTIME
    // result: folding it into "N error(s)" would make that number change
    // meaning after a click.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("tampered"));
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.queryByText(/mismatch\(es\)/)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    expect(await screen.findByText("Digest mismatch")).toBeInTheDocument();

    const conformance = screen.getByRole("button", { name: /Conformance/ });
    expect(conformance).toHaveAttribute("aria-expanded", "true");
    // The alert renders inside Conformance, not beside the manifest table.
    expect(conformance.closest(".mantine-Accordion-item")).toContainElement(
      screen.getByText("Digest mismatch"),
    );
    expect(badgeStyle(/1 mismatch\(es\)/)).toContain("red");
  });

  it("a stale Verify all batch does not reopen Conformance on another skill", async () => {
    // `verifyRow` is called once per row by every "Verify all" worker as it
    // advances, so a batch begun on one skill keeps calling it after the user
    // has moved on. The keyed writes discard those results, but an open-state
    // update is not keyed to a manifest — so opening the section from inside
    // `verifyRow` let obsolete work mutate the current pane (#2263).
    const user = userEvent.setup();
    // Held open so the batch is still in flight when the selection changes.
    const releases: (() => void)[] = [];
    // Each URI gets the file its OWN entry implies, so the frontmatter check
    // stays silent and this test measures only the open-state invariant it is
    // about. A stub serving one skill's text for every URI produces a genuine
    // mismatch, which now reveals Conformance by design.
    const onReadSkillFile = vi.fn(
      (uri: string) =>
        new Promise<{ text: string }>((resolve) => {
          const fm = uri.startsWith("skill://many/") ? MANY_FM : CLEAN_FM;
          releases.push(() => resolve({ text: skillMdFor(fm) }));
        }),
    );
    // More rows than the concurrency cap, so workers keep pulling.
    const manyRows: SkillEntry = {
      ...CLEAN_SKILL,
      uri: "skill://many/SKILL.md",
      frontmatter: MANY_FM,
      resources: Array.from({ length: 10 }, (_, i) => ({
        uri: i === 0 ? "skill://many/SKILL.md" : `skill://many/f${i}.md`,
        digest: SELF_DIGEST,
        size: textToBytes(SELF_TEXT).byteLength,
      })),
    };
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[manyRows, CLEAN_SKILL]}
        onReadSkillFile={onReadSkillFile}
      />,
    );
    await user.click(screen.getByText("many"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));

    // Switch to a clean skill and collapse Conformance deliberately.
    await user.click(
      within(screen.getByTestId("skills-screen")).getAllByText(
        "data-analysis",
      )[0],
    );
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Conformance/ }),
      ).toHaveAttribute("aria-expanded", "false"),
    );

    // Let the abandoned batch's workers advance. They must not reopen it.
    for (const release of releases) release();
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalled());
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("bounds every server-controlled string in the fixed header", async () => {
    // The header sits beside an accordion whose flex-basis is 0, so anything
    // unbounded here is subtracted from the sections rather than resisted by
    // them. This has been the same bug three times over (#2263) — the viewer's
    // content-sized basis, the `skills/get` region, the description — so this
    // asserts the *class* is closed rather than chasing one more instance.
    const user = userEvent.setup();
    const hostile: SkillEntry = {
      uri: `skill://${"very-long-segment/".repeat(40)}SKILL.md`,
      frontmatter: {
        name: "x".repeat(300),
        // SEP-2640 permits 1,024 characters here.
        description: "word ".repeat(400).trim(),
      },
      resources: [
        {
          uri: `skill://${"very-long-segment/".repeat(40)}SKILL.md`,
          digest: SELF_DIGEST,
          size: textToBytes(SELF_TEXT).byteLength,
        },
      ],
    };
    renderWithMantine(<ControlledSkillsScreen skills={[hostile]} />);
    await user.click(screen.getAllByText("x".repeat(300))[0]);

    // The *geometric* bound is a CSS concern and belongs in a real browser —
    // `HostileHeader` in the stories asserts the header cannot starve the
    // accordion. What is worth pinning here is the contract that makes
    // clamping safe: the full value stays reachable on a `title`, so nothing
    // is actually hidden from the user.
    // Two captions legitimately carry it: the header's URI and the Skill
    // Resource control's file name, which for the skill's own SKILL.md is the
    // same URI.
    expect(screen.getAllByTitle(hostile.uri).length).toBeGreaterThanOrEqual(1);
    expect(
      screen.getByTitle(hostile.frontmatter.description as string),
    ).toBeInTheDocument();
    // And the header still shows all three, rather than dropping any.
    const detail = screen.getByTestId("skill-detail");
    expect(detail.textContent).toContain("xxxx");
    expect(detail.textContent).toContain("skill://very-long-segment");
    expect(detail.textContent).toContain("word word");
  });

  it("badges a warning-only entry yellow, not green", async () => {
    // Green reads as "nothing to see", which would hide the only signal the
    // section carries for an entry whose findings are all warnings (#2263).
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("dynamic-report"));
    // `dynamic-resources` is a warning, and the only finding on this fixture.
    const style = badgeStyle(/0 error\(s\), 1 warning\(s\)/);
    expect(style).toContain("yellow");
    expect(style).not.toContain("green");
  });

  it("badges a clean entry green and a broken one red", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    expect(badgeStyle(/0 error\(s\), 0 warning\(s\)/)).toContain("green");

    await user.click(screen.getByText("right-name"));
    expect(badgeStyle(/1 error\(s\), 0 warning\(s\)/)).toContain("red");
  });

  it("shows the name/path mismatch as a distinct, named finding", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("right-name"));
    const issues = screen.getByTestId("skill-issues");
    expect(within(issues).getByText("name-path-mismatch")).toBeInTheDocument();
  });

  it("states the dynamic case once, in Conformance, with no Resources section", async () => {
    // A dynamic skill has no manifest, so an empty Resources section whose only
    // content explains its own emptiness is redundant with the conformance
    // finding — the fact is stated once, in prose, in Conformance (#2263).
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("dynamic-report"));

    const conformance = screen.getByRole("button", { name: /Conformance/ });
    expect(conformance.closest(".mantine-Accordion-item")).toContainElement(
      screen.getByText("Dynamic resources"),
    );
    // The section, its header and its table are all gone — not merely empty.
    expect(
      screen.queryByRole("button", { name: /Resources/ }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("skill-manifest")).not.toBeInTheDocument();
    // And the terse finding is not repeated beside the prose banner.
    expect(screen.queryByText("dynamic-resources")).not.toBeInTheDocument();
    // It still counts toward the warning total, because it is still a finding.
    expect(
      screen.getByText(/0 error\(s\), 1 warning\(s\)/),
    ).toBeInTheDocument();

    // "Verify all" has nothing to verify, so it is disabled rather than a
    // button that silently does nothing.
    expect(screen.getByRole("button", { name: /Verify all/ })).toBeDisabled();
  });

  it("expand-all stays satisfiable for a dynamic skill", async () => {
    // The toggle compares against the sections that actually render; leaving
    // `resources` in that list would make "expand all" unreachable here.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("dynamic-report"));
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    expect(
      screen.getByRole("button", { name: "Collapse all" }),
    ).toBeInTheDocument();
  });

  it("verifies a file whose bytes match its digest", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    await waitFor(() =>
      expect(screen.getAllByText("verified")).toHaveLength(2),
    );
  });

  it("reports a digest mismatch loudly, with both digests", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("tampered"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    expect(await screen.findByText("Digest mismatch")).toBeInTheDocument();
    expect(
      screen.getByText(`expected sha256:${"b".repeat(64)}`),
    ).toBeInTheDocument();
  });

  it("verifies a single file from its own row button", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    // Addressed by its accessible name, which carries the URI — every row's
    // visible text is just "Verify", so that name is what tells a
    // screen-reader user (and this test) which file the button checks.
    await user.click(
      screen.getByRole("button", {
        name: "Verify skill://data-analysis/reference.md",
      }),
    );
    expect(await screen.findByText("verified")).toBeInTheDocument();
  });

  it("reports a failed read as a read failure, not a mismatch", async () => {
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn().mockRejectedValue(new Error("403"));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    // One alert per file in the manifest — both reads failed.
    await waitFor(() =>
      expect(screen.getAllByText("Could not read file")).toHaveLength(2),
    );
    // Three, not two: the same rejecting read also serves the SKILL.md the
    // viewer loads on selection (#2263), so the message appears once per
    // manifest row plus once in the viewer.
    expect(screen.getAllByText("403")).toHaveLength(3);
  });

  it("wraps a non-Error read rejection", async () => {
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn().mockRejectedValue("plain string");
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    // Three: one per manifest row, plus the viewer's own auto-loaded SKILL.md
    // read, which the same mock rejects (#2263).
    await waitFor(() =>
      expect(screen.getAllByText("plain string")).toHaveLength(3),
    );
  });

  it("titles a size disagreement a size mismatch, not a digest one", async () => {
    // `verifySkillResource` catches a size disagreement BEFORE hashing, so
    // there is no `actualDigest` — labelling it "Digest mismatch" would render
    // "actual undefined" and hide the real failure.
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [{ uri: "skill://data-analysis/SKILL.md", size: 9999 }],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    expect(await screen.findByText("Size mismatch")).toBeInTheDocument();
    expect(screen.queryByText("Digest mismatch")).not.toBeInTheDocument();
    // The alert states both lengths; the manifest row also shows the declared
    // one, hence `getAllByText`.
    expect(screen.getAllByText(/9999 bytes/).length).toBeGreaterThan(0);
  });

  it("gives duplicated manifest URIs their own row and their own verdict", async () => {
    // The conformance checker reports `duplicate-resource` rather than
    // collapsing the rows, so the verdicts must not collapse either: the two
    // entries declare different digests and only one of them is right.
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [
              await selfEntry("skill://data-analysis/SKILL.md", CLEAN_FM),
              {
                uri: "skill://data-analysis/SKILL.md",
                digest: `sha256:${"d".repeat(64)}`,
                size: textToBytes(skillMdFor(CLEAN_FM)).byteLength,
              },
            ],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    // One row verifies and the other does not — a shared key would have made
    // both show whichever landed last.
    expect(await screen.findByText("verified")).toBeInTheDocument();
    expect(screen.getByText("mismatch")).toBeInTheDocument();
  });

  it("renders a base64 SKILL.md preview instead of a blank one", async () => {
    // `onReadSkillFile` supports blob content, and verification reads it
    // correctly; dropping it in the viewer would paint an empty box for a
    // file the screen had just checked.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn().mockResolvedValue({
      blob: btoa("# from a blob\n"),
      mimeType: "text/markdown",
    });
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("from a blob"));
  });

  it("keeps the newest verdict when two verifications of one row overlap", async () => {
    // Same row, same manifest — so the manifest key cannot tell these apart.
    // Without a per-row attempt token the older read finishing last would
    // overwrite the newer verdict and leave the UI reporting stale bytes.
    const user = userEvent.setup();
    const resolvers: ((value: { text: string }) => void)[] = [];
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen
        onReadSkillFile={onReadSkillFile}
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [
              {
                uri: "skill://data-analysis/SKILL.md",
                digest: SELF_DIGEST,
                size: textToBytes(SELF_TEXT).byteLength,
              },
            ],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    // Selecting the skill already issued the viewer's own SKILL.md read
    // (#2263), so the two clicks below are the reads AFTER that one.
    const base = resolvers.length;
    const rowVerify = screen.getByRole("button", {
      name: "Verify skill://data-analysis/SKILL.md",
    });
    await user.click(rowVerify);
    await user.click(rowVerify);
    expect(resolvers).toHaveLength(base + 2);

    // The SECOND read answers first with the matching bytes, then the first
    // read answers with bytes that would verify as a mismatch.
    resolvers[base + 1]({ text: SELF_TEXT });
    expect(await screen.findByText("verified")).toBeInTheDocument();
    resolvers[base]({ text: "stale bytes\n" });
    // Still the newer verdict.
    expect(await screen.findByText("verified")).toBeInTheDocument();
    expect(screen.queryByText("mismatch")).not.toBeInTheDocument();
  });

  it("disables Verify all while a batch is running", async () => {
    // The concurrency cap is per invocation, so a second click would start a
    // second pool of four rather than reusing the first.
    const user = userEvent.setup();
    const pending: ((value: { text: string }) => void)[] = [];
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          pending.push(resolve);
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const verifyAll = screen.getByRole("button", { name: /Verify all/ });
    await user.click(verifyAll);
    expect(verifyAll).toBeDisabled();
    // Release every read the batch started; the button frees only once the
    // whole batch settles, not once the first file does.
    await waitFor(() => expect(pending.length).toBeGreaterThan(0));
    for (const resolve of pending) resolve({ text: SELF_TEXT });
    await waitFor(() => expect(verifyAll).not.toBeDisabled());
  });

  it("renders every duplicate finding rather than collapsing them", async () => {
    // Three identical URIs produce two `duplicate-resource` findings with the
    // same code and URI. A key built from those alone would make React drop
    // the extras — hiding findings in exactly the malformed input this view is
    // for.
    const user = userEvent.setup();
    const dup = {
      uri: "skill://data-analysis/SKILL.md",
      digest: SELF_DIGEST,
      size: textToBytes(SELF_TEXT).byteLength,
    };
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[{ ...CLEAN_SKILL, resources: [dup, dup, dup] }]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    const issues = screen.getByTestId("skill-issues");
    expect(within(issues).getAllByText("duplicate-resource")).toHaveLength(2);
  });

  it("fetches the selected entry through skills/get and reports a match", async () => {
    // The acceptance criterion this exists for: `skills/get` is one of the two
    // methods the extension requires, and a server author's handler is only
    // exercisable if something actually calls it.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue(CLEAN_SKILL);
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(onGetSkill).toHaveBeenCalledWith(CLEAN_SKILL.uri);
    expect(
      await screen.findByText("skills/get matches skills/list"),
    ).toBeInTheDocument();
    // The verdict is a conformance statement, so it renders inside the
    // Conformance section (#2263) — and that section auto-collapses for a clean
    // entry, so the fetch has to open it or the answer would be invisible.
    const conformance = screen.getByRole("button", { name: /Conformance/ });
    expect(conformance).toHaveAttribute("aria-expanded", "true");
    expect(conformance.closest(".mantine-Accordion-item")).toContainElement(
      screen.getByTestId("skills-get-result"),
    );
  });

  it("re-reads the viewer's SKILL.md on a skills/get fetch (#2516)", async () => {
    // The automatic read fires once per manifest, so a server that changed the
    // file after the selection was never re-asked: the viewer kept the first
    // `resources/read` until a reconnect.
    const user = userEvent.setup();
    let served = "# first\n";
    const onReadSkillFile = vi.fn(async () => ({
      text: served,
      mimeType: "text/markdown",
    }));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("first"));

    served = "# second\n";
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    await waitFor(() => expect(viewer).toHaveTextContent("second"));
    expect(onReadSkillFile).toHaveBeenCalledTimes(2);
    expect(onReadSkillFile).toHaveBeenLastCalledWith(CLEAN_SKILL.uri);
    await settle();
  });

  it("re-reads the supporting file the viewer shows on a skills/get fetch (#2516)", async () => {
    // The fetch refreshes whatever the reader is looking at, not the SKILL.md
    // they navigated away from.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn((uri: string) => readFixtureFile(uri));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", {
        name: "skill://data-analysis/reference.md",
      }),
    );
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(2));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(3));
    expect(onReadSkillFile).toHaveBeenLastCalledWith(
      "skill://data-analysis/reference.md",
    );
    await settle();
  });

  it("treats key and manifest order as immaterial when matching", async () => {
    // The manifest is a set and JSON key order carries no meaning, so a server
    // that enumerates either differently is not inconsistent — a
    // `JSON.stringify` comparison would have called it one.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue({
      resources: [...CLEAN_SKILL.resources].reverse(),
      frontmatter: {
        description: CLEAN_SKILL.frontmatter.description,
        name: CLEAN_SKILL.frontmatter.name,
      },
      uri: CLEAN_SKILL.uri,
    });
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(
      await screen.findByText("skills/get matches skills/list"),
    ).toBeInTheDocument();
  });

  it("shows a fetched entry past the depth bound compact", async () => {
    const user = userEvent.setup();
    const entry = {
      ...CLEAN_SKILL,
      frontmatter: {
        ...CLEAN_SKILL.frontmatter,
        metadata: nestedObject(MAX_JSON_FORMAT_DEPTH + 1),
      },
    };
    renderWithMantine(
      <ControlledSkillsScreen onGetSkill={vi.fn().mockResolvedValue(entry)} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(getAceText(await screen.findByTestId("skills-get-result"))).toBe(
      JSON.stringify(entry),
    );
  });

  it("reports a skills/get entry that differs from the listing", async () => {
    // Shown, but not called an error: `skills/get` is a fresh snapshot, so a
    // skill that genuinely changed since the listing legitimately differs.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue({
      ...CLEAN_SKILL,
      frontmatter: { ...CLEAN_SKILL.frontmatter, description: "different" },
    });
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(
      await screen.findByText("skills/get returned a different snapshot"),
    ).toBeInTheDocument();
    // The fetched entry is rendered beside the verdict so the difference is
    // inspectable rather than merely asserted. (Its JSON goes through
    // `ContentViewer`'s highlighter, which splits tokens across elements, so
    // the presence of the block is what is pinned here — the copy above is
    // what states the finding.)
    expect(screen.getByTestId("skills-get-result")).toBeInTheDocument();
  });

  it("calls a non-conforming skills/get entry invalid, not a new snapshot", async () => {
    // A fresh snapshot excuses a CHANGE; it does not excuse a violation. An
    // entry missing a digest is invalid whether or not the skill moved on.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue({
      ...CLEAN_SKILL,
      resources: [{ uri: "skill://data-analysis/SKILL.md" }],
    });
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    const result = await screen.findByTestId("skills-get-result");
    expect(result).toHaveAttribute("data-verdict", "invalid");
    expect(result).toHaveTextContent("missing-digest");
  });

  it("calls a skills/get answer for a different uri invalid", async () => {
    // Answering with another skill is never a valid refresh of the one asked
    // for, however much that other skill may have changed.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue(TAMPERED_SKILL);
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    const result = await screen.findByTestId("skills-get-result");
    expect(result).toHaveAttribute("data-verdict", "invalid");
    expect(result).toHaveTextContent("different URI");
  });

  it("reports a failed skills/get", async () => {
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockRejectedValue(new Error("-32602"));
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(await screen.findByText("skills/get failed")).toBeInTheDocument();
    expect(screen.getByText("-32602")).toBeInTheDocument();
  });

  it("discards a skills/get that resolves after the selection moved on", async () => {
    const user = userEvent.setup();
    let release: ((value: SkillEntry) => void) | undefined;
    const onGetSkill = vi.fn(
      () =>
        new Promise<SkillEntry>((resolve) => {
          release = resolve;
        }),
    );
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    await user.click(screen.getByText("tampered"));
    release?.(CLEAN_SKILL);
    expect(screen.queryByTestId("skills-get-result")).not.toBeInTheDocument();
  });

  it("frees Verify all for a newly selected skill while the old batch is hung", async () => {
    // A global flag would leave the new skill's button disabled until the
    // previous skill's reads settled — forever, if one of them hangs.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(
      () => new Promise<{ text: string }>(() => {}),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    expect(screen.getByRole("button", { name: /Verify all/ })).toBeDisabled();
    await user.click(screen.getByText("tampered"));
    expect(
      screen.getByRole("button", { name: /Verify all/ }),
    ).not.toBeDisabled();
  });

  it("keeps the newest SKILL.md preview when two reads overlap", async () => {
    // Same skill, same manifest — the key cannot order these, so without an
    // attempt token the older read finishing last would replace the newer
    // preview with stale content.
    const user = userEvent.setup();
    const resolvers: ((value: { text: string }) => void)[] = [];
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    // Past the viewer's own read for the selection (#2263).
    const base = resolvers.length;
    const view = screen.getByRole("button", {
      name: "skill://data-analysis/reference.md",
    });
    await user.click(view);
    await user.click(view);
    expect(resolvers).toHaveLength(base + 2);

    const viewer = screen.getByTestId("skill-resource-viewer");
    resolvers[base + 1]({ text: "# newest\n" });
    await waitFor(() => expect(viewer).toHaveTextContent("newest"));
    resolvers[base]({ text: "# stale\n" });
    expect(viewer).not.toHaveTextContent("stale");
  });

  it("keeps the newest skills/get result when two fetches overlap", async () => {
    const user = userEvent.setup();
    const resolvers: ((value: SkillEntry) => void)[] = [];
    const onGetSkill = vi.fn(
      () =>
        new Promise<SkillEntry>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    const fetchButton = screen.getByRole("button", {
      name: /Fetch with skills\/get/,
    });
    await user.click(fetchButton);
    await user.click(fetchButton);
    expect(resolvers).toHaveLength(2);

    // The newer fetch matches; the older one, landing last, would otherwise
    // overwrite it with a "different snapshot" verdict.
    resolvers[1](CLEAN_SKILL);
    expect(
      await screen.findByText("skills/get matches skills/list"),
    ).toBeInTheDocument();
    resolvers[0]({
      ...CLEAN_SKILL,
      frontmatter: { ...CLEAN_SKILL.frontmatter, description: "stale" },
    });
    expect(
      screen.getByText("skills/get matches skills/list"),
    ).toBeInTheDocument();
  });

  it("drops the skills/get verdict when a refresh changes only metadata", async () => {
    // The manifest is untouched, so a manifest-only invalidation key would
    // leave "matches" on screen even though it was computed against the
    // previous entry — and that comparison covers `frontmatter` too.
    const user = userEvent.setup();
    const onGetSkill = vi.fn().mockResolvedValue(CLEAN_SKILL);
    const { rerender } = renderWithMantine(
      <SkillsScreen
        {...baseProps}
        skills={[CLEAN_SKILL]}
        onGetSkill={onGetSkill}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: /Fetch with skills\/get/ }),
    );
    expect(
      await screen.findByText("skills/get matches skills/list"),
    ).toBeInTheDocument();

    rerender(
      <SkillsScreen
        {...baseProps}
        skills={[
          {
            ...CLEAN_SKILL,
            frontmatter: {
              ...CLEAN_SKILL.frontmatter,
              description: "reworded since the fetch",
            },
          },
        ]}
        onGetSkill={onGetSkill}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await settle();
    expect(screen.queryByTestId("skills-get-result")).not.toBeInTheDocument();
  });

  it("keeps Verify all disabled per skill while batches on other skills run", async () => {
    // A → *start B's batch too* → back to A. That middle step is the one that
    // matters: with a single slot instead of a map, starting B's batch
    // overwrote A's, so A's button read as free and a second pool of workers
    // could be started on top of A's first — doubling the concurrency cap the
    // button exists to hold.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(
      () => new Promise<{ text: string }>(() => {}),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    const verifyAll = () => screen.getByRole("button", { name: /Verify all/ });

    await user.click(screen.getByText("data-analysis"));
    await user.click(verifyAll());
    expect(verifyAll()).toBeDisabled();

    // B is free to run its own batch, and does.
    await user.click(screen.getByText("tampered"));
    expect(verifyAll()).not.toBeDisabled();
    await user.click(verifyAll());
    expect(verifyAll()).toBeDisabled();

    // Returning to A still finds A's own batch in flight.
    await user.click(screen.getByText("data-analysis"));
    expect(verifyAll()).toBeDisabled();
  });

  it("discards a verification that lands after the session changed", async () => {
    // This screen stays mounted across a disconnect, so content alone does not
    // tell server A's entry from an identical-looking one on server B. Without
    // the session in the key, A's in-flight read would land and report
    // `verified` for a file that was never read from B.
    const user = userEvent.setup();
    let release: ((value: { text: string }) => void) | undefined;
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          release = resolve;
        }),
    );
    const { rerender } = renderWithMantine(
      <SkillsScreen
        {...baseProps}
        sessionKey="server-a:1"
        onReadSkillFile={onReadSkillFile}
        skills={[CLEAN_SKILL]}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Verify all/ }));

    // Same entry, different session.
    rerender(
      <SkillsScreen
        {...baseProps}
        sessionKey="server-b:2"
        onReadSkillFile={onReadSkillFile}
        skills={[CLEAN_SKILL]}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    release?.({ text: SELF_TEXT });
    await settle();
    expect(screen.queryByText("verified")).not.toBeInTheDocument();
    // ...and the batch guard did not carry over either.
    expect(
      screen.getByRole("button", { name: /Verify all/ }),
    ).not.toBeDisabled();
  });

  it("keeps the selection when a refresh canonicalizes the skill's URI", async () => {
    // The selection is stored as the URI the list gave us, so a server that
    // re-spells it must not empty the detail pane for the same skill.
    renderWithMantine(
      <SkillsScreen
        {...baseProps}
        skills={[CLEAN_SKILL]}
        ui={{
          ...EMPTY_SKILLS_UI,
          selectedSkillUri: "skill://data-analysis/%53KILL.md",
        }}
      />,
    );
    await settle();
    expect(screen.getByTestId("skill-detail")).toBeInTheDocument();
    expect(
      screen.queryByText("Select a skill to view details"),
    ).not.toBeInTheDocument();
  });

  it("rejects an older preview read even when it resolves FIRST", async () => {
    // The ordering hole: recording an attempt only when it settles leaves a
    // window where the older request is still considered current. Claiming it
    // before the request goes out is what makes the older callback stale
    // immediately, whatever order the two resolve in.
    const user = userEvent.setup();
    const resolvers: ((value: { text: string }) => void)[] = [];
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    // Past the viewer's own read for the selection (#2263).
    const base = resolvers.length;
    const view = screen.getByRole("button", {
      name: "skill://data-analysis/reference.md",
    });
    await user.click(view);
    await user.click(view);
    expect(resolvers).toHaveLength(base + 2);

    const viewer = screen.getByTestId("skill-resource-viewer");
    // The OLDER read answers first, while the newer one is still in flight.
    resolvers[base]({ text: "# stale\n" });
    expect(viewer).not.toHaveTextContent("stale");
    resolvers[base + 1]({ text: "# newest\n" });
    await waitFor(() => expect(viewer).toHaveTextContent("newest"));
  });

  it("rejects an older skills/get even when it resolves FIRST", async () => {
    const user = userEvent.setup();
    const resolvers: ((value: SkillEntry) => void)[] = [];
    const onGetSkill = vi.fn(
      () =>
        new Promise<SkillEntry>((resolve) => {
          resolvers.push(resolve);
        }),
    );
    renderWithMantine(<ControlledSkillsScreen onGetSkill={onGetSkill} />);
    await user.click(screen.getByText("data-analysis"));
    const fetchButton = screen.getByRole("button", {
      name: /Fetch with skills\/get/,
    });
    await user.click(fetchButton);
    await user.click(fetchButton);
    expect(resolvers).toHaveLength(2);

    // The older fetch answers first with a differing entry; it must not
    // publish a verdict while the newer one is pending.
    resolvers[0]({
      ...CLEAN_SKILL,
      frontmatter: { ...CLEAN_SKILL.frontmatter, description: "stale" },
    });
    expect(screen.queryByTestId("skills-get-result")).not.toBeInTheDocument();
    resolvers[1](CLEAN_SKILL);
    expect(
      await screen.findByText("skills/get matches skills/list"),
    ).toBeInTheDocument();
  });

  it("shows the skill's own SKILL.md as soon as it is selected", async () => {
    // No button to press (#2263): the viewer opens on the skill's own file, so
    // selecting it is the whole interaction.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("data-analysis"));
    expect(
      screen.queryByRole("button", { name: /View SKILL.md/ }),
    ).not.toBeInTheDocument();
  });

  it("heads the viewer with the displayed file, not the section's purpose", async () => {
    // The heading is static so it does not change shape as the file changes;
    // the file name sits beside it (#2263).
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    // The heading lives on the section's control (it is the collapsible
    // section's own header), so it is queried at screen level rather than
    // inside the panel.
    const control = within(
      screen.getByRole("button", { name: /Skill Resource/ }),
    );
    expect(control.getByText("Skill Resource")).toBeInTheDocument();
    expect(control.getByText("SKILL.md")).toBeInTheDocument();
  });

  it("swaps the displayed file when a manifest URI is clicked", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("data-analysis"));

    await user.click(
      screen.getByRole("button", {
        name: "skill://data-analysis/reference.md",
      }),
    );
    await waitFor(() => expect(viewer).toHaveTextContent("Column rules"));
    // The section header follows the file, and the previous contents are gone.
    expect(
      within(screen.getByRole("button", { name: /Skill Resource/ })).getByText(
        "reference.md",
      ),
    ).toBeInTheDocument();
    expect(viewer).not.toHaveTextContent("data-analysis");
  });

  it("shows the frontmatter of the file on display, and hides the section when it has none", async () => {
    // Both halves come from one split (#2263), so the section can never show
    // one file's frontmatter beside another file's body — and the viewer never
    // repeats what the section is already showing.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(async (uri: string) =>
      uri.endsWith("reference.md")
        ? { text: "# Ref\n\nNo frontmatter here.\n" }
        : { text: "---\nname: data-analysis\n---\n\n# The body\n" },
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("The body"));
    // Shown once, in its own section — not again in the viewer.
    expect(
      screen.getByRole("button", { name: /Frontmatter/ }),
    ).toBeInTheDocument();
    expect(viewer).not.toHaveTextContent("name: data-analysis");

    // reference.md has no frontmatter, so the section goes away entirely
    // rather than lingering with SKILL.md's fields.
    await user.click(
      screen.getByRole("button", {
        name: "skill://data-analysis/reference.md",
      }),
    );
    await waitFor(() =>
      expect(viewer).toHaveTextContent("No frontmatter here"),
    );
    expect(
      screen.queryByRole("button", { name: /Frontmatter/ }),
    ).not.toBeInTheDocument();
  });

  it("lets a .md suffix outrank a generic declared MIME", async () => {
    // Servers routinely serve SKILL.md as `text/plain`. Letting that outrank
    // the suffix meant the file was not recognised as markdown, so its YAML
    // stayed in the viewer and the Frontmatter section disappeared — for a
    // perfectly valid skill.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(async () => ({
      text: "---\nname: data-analysis\n---\n\n# The body\n",
      mimeType: "text/plain",
    }));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() => expect(viewer).toHaveTextContent("The body"));
    expect(
      screen.getByRole("button", { name: /Frontmatter/ }),
    ).toBeInTheDocument();
    expect(viewer).not.toHaveTextContent("name: data-analysis");
  });

  it("keeps a SPECIFIC declared MIME over the suffix", async () => {
    // The converse: a server that says `text/csv` for a `.md` URI knows its own
    // resource, so the declaration wins and nothing is split.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(async () => ({
      text: "---\na,b\n---\n1,2\n",
      mimeType: "text/csv",
    }));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Frontmatter/ }),
      ).not.toBeInTheDocument(),
    );
  });

  it("does not treat an untyped supporting resource as markdown", async () => {
    // SEP-2640 expects a manifest to carry supporting scripts, examples and
    // assets with types of their own. A markdown fallback is right for the
    // skill's OWN SKILL.md and wrong for the rest: an extensionless, untyped
    // blob would be decoded and rendered as markdown rather than as binary.
    const user = userEvent.setup();
    const asset: SkillEntry = {
      uri: "skill://assets/SKILL.md",
      frontmatter: { name: "assets", description: "Has a typeless blob" },
      resources: [
        { uri: "skill://assets/SKILL.md", digest: SELF_DIGEST, size: 1 },
        // No suffix and no mimeType — nothing says what this is.
        { uri: "skill://assets/payload", digest: SELF_DIGEST, size: 1 },
      ],
    };
    const onReadSkillFile = vi.fn(async (uri: string) =>
      uri.endsWith("payload")
        ? { blob: btoa("---\nnot: frontmatter\n---\n\nbinary-ish") }
        : { text: SELF_TEXT, mimeType: "text/markdown" },
    );
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[asset]}
        onReadSkillFile={onReadSkillFile}
      />,
    );
    await user.click(screen.getByText("assets"));
    await user.click(
      screen.getByRole("button", { name: "skill://assets/payload" }),
    );
    // Not split, so no Frontmatter section is invented for it...
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /Frontmatter/ }),
      ).not.toBeInTheDocument(),
    );
  });

  it("marks the row whose file the viewer is showing", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    const self = screen.getByRole("button", {
      name: "skill://data-analysis/SKILL.md",
    });
    const other = screen.getByRole("button", {
      name: "skill://data-analysis/reference.md",
    });
    // The skill's own file is what the viewer opens on, so its row is current.
    expect(self).toHaveAttribute("aria-current", "true");
    expect(other).not.toHaveAttribute("aria-current");

    await user.click(other);
    await waitFor(() => expect(other).toHaveAttribute("aria-current", "true"));
    expect(self).not.toHaveAttribute("aria-current");
  });

  it("reports a failed SKILL.md read", async () => {
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn().mockRejectedValue(new Error("gone"));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    expect(
      await screen.findByText("Could not read this resource"),
    ).toBeInTheDocument();
    expect(screen.getByText("gone")).toBeInTheDocument();
  });

  it("wraps a non-Error SKILL.md rejection", async () => {
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn().mockRejectedValue("bare");
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    expect(await screen.findByText("bare")).toBeInTheDocument();
  });

  it("keeps the sections independently collapsible", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    // Everything starts open; `right-name` has a finding, so Conformance is
    // open here too rather than auto-collapsed.
    await user.click(screen.getByText("right-name"));
    for (const name of [/Conformance/, /Resources/, /Frontmatter/]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    }

    // Collapsing one leaves the others alone — `multiple`, not a single-open
    // accordion.
    await user.click(screen.getByRole("button", { name: /Conformance/ }));
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(screen.getByRole("button", { name: /Resources/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("expand-all covers sections that are not visible yet", async () => {
    // `sectionIds` holds only what renders at this instant, and "expand all"
    // used to write exactly that — so a section absent at the moment of the
    // click (Frontmatter, while the read is still in flight; Resources, on a
    // dynamic skill) was DROPPED from the open set, and arrived collapsed with
    // the control offering to expand all over again (#2263).
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    // Start on the dynamic skill, which renders no Resources section at all.
    await user.click(screen.getByText("dynamic-report"));
    // Settle the auto-read before touching the toggle, so the click lands on a
    // known state rather than racing the section set.
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Collapse all|Expand all/ }),
      ).toBeInTheDocument(),
    );
    const toggle = () =>
      screen.getByRole("button", { name: /Collapse all|Expand all/ });
    if (toggle().getAttribute("aria-label") === "Collapse all") {
      await user.click(toggle());
    }
    await user.click(screen.getByRole("button", { name: "Expand all" }));

    // Switch to a static skill WITH findings, so the clean-entry collapse rule
    // does not overlap with what this test is about. Scoped to the sidebar:
    // with every section expanded, the skill's own name also appears in the
    // detail pane's frontmatter block.
    await user.click(
      within(screen.getByTestId("skills-screen")).getAllByText("right-name")[0],
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Resources/ })).toHaveAttribute(
        "aria-expanded",
        "true",
      ),
    );
    expect(screen.getByRole("button", { name: /Frontmatter/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    // And the control agrees that everything is open.
    expect(
      screen.getByRole("button", { name: "Collapse all" }),
    ).toBeInTheDocument();
  });

  it("toggles every section at once from the header control", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    const ALL = [/Conformance/, /Resources/, /Frontmatter/, /Skill Resource/];
    await user.click(screen.getByText("right-name"));
    // The shared `ListToggle` element, whose labels are "Expand all" /
    // "Collapse all". Everything starts open, so it offers to collapse first.
    await user.click(screen.getByRole("button", { name: "Collapse all" }));
    for (const name of ALL) {
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-expanded",
        "false",
      );
    }

    // And back the other way from the same control.
    await user.click(screen.getByRole("button", { name: "Expand all" }));
    for (const name of ALL) {
      expect(screen.getByRole("button", { name })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
    }
  });

  it("drops verification results when the selection changes", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    await waitFor(() =>
      expect(screen.getAllByText("verified")).toHaveLength(2),
    );

    // A verdict belongs to the skill it was computed for; carrying it across a
    // selection change would attribute one skill's result to another.
    await user.click(screen.getByText("tampered"));
    expect(screen.queryByText("verified")).not.toBeInTheDocument();
    expect(screen.getAllByText("—")).toHaveLength(2);
  });

  it("issues exactly one automatic read per selection within a mount", async () => {
    // The app renders under StrictMode, which deliberately replays effects, so
    // without a guard one selection fires two identical `resources/read` calls
    // — and in a protocol inspector a phantom request in the Protocol panel is
    // worse than a wasted round trip: the tool misreports the conversation
    // (#2263). The scope is deliberately one MOUNT: a `ScreenStage` remount
    // mints a fresh ref and reads again, which is correct, because the preview
    // bytes are local state and died with the same unmount.
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(async () => ({ text: SELF_TEXT }));
    // Mounted with the skill ALREADY selected — a restored `SkillsUiState`.
    //
    // ⚠️ This pins the CONTRACT (one automatic read per selection) rather than
    // guarding it: this environment does not double-invoke mount effects, so
    // the test passes with or without `autoReadKey`. Do not read a pass here as
    // evidence the duplicate-read defect is fixed; that is only observable in a
    // real dev-mode browser. The reappearance test below IS a guard.
    renderWithMantine(
      <StrictMode>
        <ControlledSkillsScreen
          onReadSkillFile={onReadSkillFile}
          ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
        />
      </StrictMode>,
    );
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(1));

    // A genuine selection change is a different manifest, so it reads once more.
    await user.click(screen.getAllByText("tampered")[0]);
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(2));
  });

  it("re-reads when the selected entry leaves the list and comes back", async () => {
    // A refresh in flight (or a disconnect) can empty `skills` while the
    // selection persists. The render invalidates the preview, so the viewer is
    // blank — and when the IDENTICAL entry returns its `manifestKey` matches
    // what the guard still holds. Without clearing the guard on the way out,
    // the read is skipped and the viewer stays permanently empty (#2263).
    const onReadSkillFile = vi.fn(async () => ({
      text: "---\nname: data-analysis\n---\n\nreloaded-body\n",
    }));
    const selectedUi = {
      ...EMPTY_SKILLS_UI,
      selectedSkillUri: CLEAN_SKILL.uri,
    };
    const { rerender } = renderWithMantine(
      <ControlledSkillsScreen
        onReadSkillFile={onReadSkillFile}
        ui={selectedUi}
      />,
    );
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.getByTestId("skill-resource-viewer")).toHaveTextContent(
        "reloaded-body",
      ),
    );

    rerender(
      <ControlledSkillsScreen
        onReadSkillFile={onReadSkillFile}
        skills={[]}
        ui={selectedUi}
      />,
    );
    rerender(
      <ControlledSkillsScreen
        onReadSkillFile={onReadSkillFile}
        ui={selectedUi}
      />,
    );

    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.getByTestId("skill-resource-viewer")).toHaveTextContent(
        "reloaded-body",
      ),
    );
  });

  it("re-points the viewer at the newly selected skill's own file", async () => {
    const user = userEvent.setup();
    const onReadSkillFile = vi.fn(async (uri: string) => ({
      text: `contents of ${uri}\n`,
    }));
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    const viewer = screen.getByTestId("skill-resource-viewer");
    await waitFor(() =>
      expect(viewer).toHaveTextContent("contents of skill://data-analysis"),
    );

    // The previous skill's contents must not survive the switch: the viewer
    // follows the selection rather than holding whatever was last read.
    await user.click(screen.getByText("tampered"));
    // Re-queried, not reused: the accordion is keyed by the manifest so that a
    // skill change gives every panel a fresh scroll container (#2263), which
    // means the node captured above is detached and frozen on the old content.
    await waitFor(() =>
      expect(screen.getByTestId("skill-resource-viewer")).toHaveTextContent(
        "contents of skill://tampered/SKILL.md",
      ),
    );
    expect(screen.getByTestId("skill-resource-viewer")).not.toHaveTextContent(
      "contents of skill://data-analysis",
    );
  });

  it("renders an em dash for a manifest entry with no size or digest", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [{ uri: "skill://data-analysis/SKILL.md" }],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    const manifest = screen.getByTestId("skill-manifest");
    // Three em dashes in the single row: the size cell, the digest cell, and
    // the not-yet-run verification badge — which stays distinct from
    // "unverifiable" so an absent digest is never mistaken for an unrun check.
    expect(within(manifest).getAllByText("—")).toHaveLength(3);
  });

  it("truncates a long digest but shows a short one whole", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [
              { uri: "skill://data-analysis/SKILL.md", digest: "sha256:short" },
            ],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    expect(screen.getByText("sha256:short")).toBeInTheDocument();
  });

  it("reports a file with no advertised digest as unverifiable, not verified", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [{ uri: "skill://data-analysis/SKILL.md" }],
          },
        ]}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    expect(await screen.findByText("unverifiable")).toBeInTheDocument();
  });

  it("drops verdicts when a refresh replaces the manifest for the same skill", async () => {
    // The selection never changes, so keying invalidation on the URI alone
    // would leave a green `verified` badge attached to a digest the refresh
    // replaced — the UI vouching for content it has never checked.
    const user = userEvent.setup();
    const { rerender } = renderWithMantine(
      <SkillsScreen
        {...baseProps}
        skills={[CLEAN_SKILL]}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    await waitFor(() =>
      expect(screen.getAllByText("verified")).toHaveLength(2),
    );

    rerender(
      <SkillsScreen
        {...baseProps}
        skills={[
          {
            ...CLEAN_SKILL,
            resources: [
              {
                uri: "skill://data-analysis/SKILL.md",
                digest: `sha256:${"c".repeat(64)}`,
                size: 1,
              },
            ],
          },
        ]}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: CLEAN_SKILL.uri }}
      />,
    );
    await settle();
    expect(screen.queryByText("verified")).not.toBeInTheDocument();
  });

  it("discards a verification that resolves after the selection moved on", async () => {
    // A read still in flight when the user switches skills must not write its
    // verdict into the newly selected skill's rows.
    const user = userEvent.setup();
    let release: ((value: { text: string }) => void) | undefined;
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          release = resolve;
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Verify all/ }));
    await user.click(screen.getByText("tampered"));
    release?.({ text: SELF_TEXT });
    await settle();
    // Nothing from the abandoned read reaches the new selection's rows.
    expect(screen.queryByText("verified")).not.toBeInTheDocument();
    expect(screen.queryByText("mismatch")).not.toBeInTheDocument();
  });

  it("discards a SKILL.md read that resolves after the selection moved on", async () => {
    const user = userEvent.setup();
    let release: ((value: { text: string }) => void) | undefined;
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((resolve) => {
          release = resolve;
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    // `release` now holds the resolver for the SECOND skill's auto-read; the
    // first skill's is stranded, which is the point — resolving the older one
    // must not publish into the newer selection.
    const stale = release;
    await user.click(screen.getByText("tampered"));
    stale?.({ text: "# from the abandoned skill\n" });
    await settle();
    expect(screen.getByTestId("skill-resource-viewer")).not.toHaveTextContent(
      "abandoned",
    );
  });

  it("discards a failed SKILL.md read that resolves after the selection moved on", async () => {
    const user = userEvent.setup();
    let fail: ((err: Error) => void) | undefined;
    const onReadSkillFile = vi.fn(
      () =>
        new Promise<{ text: string }>((_resolve, reject) => {
          fail = reject;
        }),
    );
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    // The abandoned skill's own read, stranded by the selection change below.
    const stale = fail;
    await user.click(screen.getByText("tampered"));
    stale?.(new Error("too late"));
    await settle();
    expect(screen.queryByText("too late")).not.toBeInTheDocument();
  });
});

/**
 * The Directory section (`resources/directory/read`, SEP-2640, #2248).
 *
 * Gated on the CALLBACK's presence, not on a boolean beside it: the SEP makes
 * calling the method against a server that has not declared `directoryRead` a
 * MUST NOT, and an absent callback is that rule expressed in the type.
 */
describe("SkillsScreen directory browsing (#2248)", () => {
  const ROOT = "skill://data-analysis";
  const CHILD_FILE = {
    uri: "skill://data-analysis/reference.md",
    name: "reference.md",
    mimeType: "text/markdown",
  };
  const CHILD_DIR = {
    uri: "skill://data-analysis/templates",
    name: "templates",
    mimeType: "inode/directory",
  };
  const NESTED = {
    uri: "skill://data-analysis/templates/invoice.md",
    name: "invoice.md",
    mimeType: "text/markdown",
  };

  function directoryReader(
    pages: Record<string, { resources: unknown[]; nextCursor?: string }>,
  ) {
    return vi.fn(async (uri: string, cursor?: string) => {
      const page = pages[cursor === undefined ? uri : `${uri}#${cursor}`];
      if (!page) throw new Error(`no page for ${uri} ${cursor ?? ""}`);
      return page as never;
    });
  }

  it("starts collapsed, since its content needs a round trip nobody has made", async () => {
    // Open, it would hold a button and an empty frame — advertising content
    // that is not there while taking height from the sections that have some.
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={directoryReader({ [ROOT]: { resources: [] } })}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    expect(screen.getByRole("button", { name: /Directory/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    // Still reachable, and the other sections are unaffected.
    expect(screen.getByRole("button", { name: /Resources/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("renders no Directory section when the server did not declare directoryRead", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    expect(
      screen.queryByRole("button", { name: /Directory/ }),
    ).not.toBeInTheDocument();
  });

  it("reads on a click, never on selection", async () => {
    // Every round trip on this screen is asked for — the same posture "Fetch
    // entry" takes.
    const user = userEvent.setup();
    const onReadResourceDirectory = directoryReader({
      [ROOT]: { resources: [CHILD_FILE] },
    });
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={onReadResourceDirectory}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    expect(onReadResourceDirectory).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByTestId("skill-directory")).toBeInTheDocument(),
    );
    expect(onReadResourceDirectory).toHaveBeenCalledWith(ROOT, undefined);
    expect(
      within(screen.getByTestId("skill-directory")).getByText(
        "skill://data-analysis/reference.md",
      ),
    ).toBeInTheDocument();
  });

  /**
   * Open the Directory section on the clean skill and read its root.
   *
   * Shared because the descend/ascend assertions below would otherwise each
   * repeat four sequential `userEvent` clicks inside one 5s budget — enough to
   * make them the first thing to time out when the suite runs under load,
   * which is a property of the test rather than of the screen.
   */
  async function openRoot(
    user: ReturnType<typeof userEvent.setup>,
    reader: ReturnType<typeof directoryReader>,
  ) {
    renderWithMantine(
      <ControlledSkillsScreen onReadResourceDirectory={reader} />,
    );
    await user.click(screen.getByText("data-analysis"));
    // Directory starts collapsed — see `DEFAULT_OPEN_SECTIONS`.
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByTestId("skill-directory")).toBeInTheDocument(),
    );
  }

  it("descends into a child directory", async () => {
    const user = userEvent.setup();
    await openRoot(
      user,
      directoryReader({
        [ROOT]: { resources: [CHILD_FILE, CHILD_DIR] },
        [CHILD_DIR.uri]: { resources: [NESTED] },
      }),
    );
    // A directory child is labelled as one and descends rather than opening in
    // the viewer; the listing is not recursive, so this is a second call.
    await user.click(
      screen.getByRole("button", { name: `Open directory ${CHILD_DIR.uri}` }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId("skill-directory")).getByText(NESTED.uri),
      ).toBeInTheDocument(),
    );
  });

  it("offers Up only below the skill root, and returns to it", async () => {
    // Ascent is bounded by the root: this section browses the selected skill's
    // tree, and walking above it would leave every other section's subject
    // behind.
    const user = userEvent.setup();
    await openRoot(
      user,
      directoryReader({
        [ROOT]: { resources: [CHILD_FILE, CHILD_DIR] },
        [CHILD_DIR.uri]: { resources: [NESTED] },
      }),
    );
    expect(
      screen.queryByRole("button", { name: "Up" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: `Open directory ${CHILD_DIR.uri}` }),
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Up" })).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Up" }));
    await waitFor(() =>
      expect(
        within(screen.getByTestId("skill-directory")).getByText(CHILD_FILE.uri),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Up" }),
    ).not.toBeInTheDocument();
  });

  it("opens a file child in the viewer rather than descending", async () => {
    const user = userEvent.setup();
    const onReadResourceDirectory = directoryReader({
      [ROOT]: { resources: [CHILD_FILE] },
    });
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={onReadResourceDirectory}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByTestId("skill-directory")).toBeInTheDocument(),
    );
    readFixtureFile.mockClear();
    await user.click(
      screen.getByRole("button", { name: `View ${CHILD_FILE.uri}` }),
    );
    await waitFor(() =>
      expect(readFixtureFile).toHaveBeenCalledWith(CHILD_FILE.uri),
    );
  });

  it("pages manually, accumulating children rather than replacing them", async () => {
    // The cursor belongs to the client per the SEP, and this screen is what a
    // server author uses to see their own pagination work — auto-walking it
    // would hide the behaviour under test.
    const user = userEvent.setup();
    const onReadResourceDirectory = directoryReader({
      [ROOT]: { resources: [CHILD_FILE], nextCursor: "1" },
      [`${ROOT}#1`]: { resources: [CHILD_DIR] },
    });
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={onReadResourceDirectory}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Load more" }),
      ).toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      const table = within(screen.getByTestId("skill-directory"));
      expect(table.getByText(CHILD_FILE.uri)).toBeInTheDocument();
      expect(table.getByText(CHILD_DIR.uri)).toBeInTheDocument();
    });
    expect(
      screen.queryByRole("button", { name: "Load more" }),
    ).not.toBeInTheDocument();
  });

  it("marks a child the manifest declares as listed", async () => {
    const user = userEvent.setup();
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [CHILD_FILE] } }),
    );
    const table = within(screen.getByTestId("skill-directory"));
    expect(table.getByText("listed")).toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-directory-unlisted"),
    ).not.toBeInTheDocument();
  });

  it("flags a child the entry does not declare, without merging the two views", async () => {
    // SEP-2640: a directory read is "a live observation" and hosts "MUST NOT
    // treat the directory result as extending the manifest". The Inspector is
    // not a host and does not refuse the read — what it must not do is present
    // the child as one of the skill's files without saying where it came from.
    const user = userEvent.setup();
    const STRAY = {
      uri: "skill://data-analysis/added-later.md",
      name: "added-later.md",
      mimeType: "text/markdown",
    };
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [CHILD_FILE, STRAY] } }),
    );
    const table = within(screen.getByTestId("skill-directory"));
    expect(table.getByText("listed")).toBeInTheDocument();
    expect(table.getByText("not listed")).toBeInTheDocument();
    const banner = screen.getByTestId("skill-directory-unlisted");
    expect(banner).toHaveTextContent(/1 file here that the held/);
    // The recovery path the SEP names, rather than "read error".
    expect(banner).toHaveTextContent(/skills\/get/);
  });

  it("gives a subdirectory no listed/unlisted verdict", async () => {
    // A manifest lists files, so a directory is not a missing entry — a "not
    // listed" chip on one would report a defect that is not there.
    const user = userEvent.setup();
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [CHILD_DIR] } }),
    );
    expect(
      within(screen.getByTestId("skill-directory")).queryByText("not listed"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-directory-unlisted"),
    ).not.toBeInTheDocument();
  });

  it("gives a dynamic skill's children no verdict either", async () => {
    // `"dynamic"` advertises no manifest, so there is nothing for a child to be
    // missing from — and a directory read is the only way its files are
    // discoverable at all, which is the case the method exists for.
    const user = userEvent.setup();
    const reader = directoryReader({
      "skill://dynamic-report": {
        resources: [
          {
            uri: "skill://dynamic-report/generated.md",
            name: "generated.md",
            mimeType: "text/markdown",
          },
        ],
      },
    });
    renderWithMantine(
      <ControlledSkillsScreen onReadResourceDirectory={reader} />,
    );
    await user.click(screen.getByText("dynamic-report"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByTestId("skill-directory")).toBeInTheDocument(),
    );
    expect(
      within(screen.getByTestId("skill-directory")).queryByText("not listed"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByTestId("skill-directory-unlisted"),
    ).not.toBeInTheDocument();
  });

  it("refuses to navigate a child outside the skill root", async () => {
    // A server can return a child pointing anywhere; descending into one
    // leaves the selected skill's tree, and "Up" only compares against
    // `skillRoot`, so the walk could then continue outside it entirely
    // (Copilot). The row is still SHOWN — a child outside the skill is itself
    // the finding — but it is not a link.
    const user = userEvent.setup();
    const STRAY = {
      uri: "skill://other-skill/notes.md",
      name: "notes.md",
      mimeType: "text/markdown",
    };
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [CHILD_FILE, STRAY] } }),
    );
    const table = within(screen.getByTestId("skill-directory"));
    expect(table.getByText(/outside this skill/)).toBeInTheDocument();
    expect(
      table.queryByRole("button", { name: `View ${STRAY.uri}` }),
    ).not.toBeInTheDocument();
    // The legitimate sibling is unaffected.
    expect(
      table.getByRole("button", { name: `View ${CHILD_FILE.uri}` }),
    ).toBeInTheDocument();
  });

  it("refuses a child that is not a DIRECT child of the directory read", async () => {
    // `resources/directory/read` answers with the directory's direct children.
    // A grandchild, or the directory itself echoed back, is still inside the
    // root — so it passed the containment check and was rendered as though the
    // server had said it lives here (Copilot). The row is shown, because that
    // is the finding, but it is not a link.
    const user = userEvent.setup();
    const GRANDCHILD = {
      uri: "skill://data-analysis/templates/invoice.md",
      name: "invoice.md",
      mimeType: "text/markdown",
    };
    await openRoot(
      user,
      directoryReader({
        [ROOT]: { resources: [CHILD_FILE, GRANDCHILD, CHILD_DIR] },
        // The second page lists the directory ITSELF alongside its child.
        [CHILD_DIR.uri]: { resources: [CHILD_DIR, NESTED] },
      }),
    );
    const table = () => within(screen.getByTestId("skill-directory"));
    expect(table().getByText(/not a direct child/)).toBeInTheDocument();
    // Named for what is wrong with it — it is inside the skill, so calling it
    // "outside this skill" would send the reader after the wrong defect.
    expect(table().queryByText(/outside this skill/)).not.toBeInTheDocument();
    expect(
      table().queryByRole("button", { name: `View ${GRANDCHILD.uri}` }),
    ).not.toBeInTheDocument();
    // The real direct children are unaffected.
    expect(
      table().getByRole("button", { name: `View ${CHILD_FILE.uri}` }),
    ).toBeInTheDocument();

    // …and the same holds one level down, where the offender is the directory
    // being read. Left navigable it would be a link back to the page you are
    // already on.
    await user.click(
      screen.getByRole("button", { name: `Open directory ${CHILD_DIR.uri}` }),
    );
    await waitFor(() =>
      expect(table().getByText(NESTED.uri)).toBeInTheDocument(),
    );
    expect(table().getByText(/not a direct child/)).toBeInTheDocument();
    expect(
      table().queryByRole("button", {
        name: `Open directory ${CHILD_DIR.uri}`,
      }),
    ).not.toBeInTheDocument();
  });

  it("names a skill root echoed back among its own children as not a direct child (#2295)", async () => {
    // The root is path-less (`skill://data-analysis`), which
    // `normalizeSkillUri` used to reject — so the containment check failed and
    // the row read "outside this skill" while being the skill itself.
    const user = userEvent.setup();
    const ROOT_SELF = {
      uri: ROOT,
      name: "data-analysis",
      mimeType: "inode/directory",
    };
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [CHILD_FILE, ROOT_SELF] } }),
    );
    const table = within(screen.getByTestId("skill-directory"));
    expect(table.getByText(/not a direct child/)).toBeInTheDocument();
    expect(table.queryByText(/outside this skill/)).not.toBeInTheDocument();
    expect(
      table.queryByRole("button", { name: `Open directory ${ROOT}` }),
    ).not.toBeInTheDocument();
    expect(
      table.getByRole("button", { name: `View ${CHILD_FILE.uri}` }),
    ).toBeInTheDocument();
  });

  it("navigates on the normalized URI, so Up cannot walk into a `..` segment", async () => {
    // Containment was decided on the normalized URI while navigation sent and
    // stored the raw one, so for `skill://root/a/../templates` the first Up
    // produced `skill://root/a/..` and a second walked into `skill://root/a`
    // — a directory the check never validated (Copilot).
    const user = userEvent.setup();
    const DOTTED_DIR = {
      uri: "skill://data-analysis/nested/../templates",
      name: "templates",
      mimeType: "inode/directory",
    };
    const reader = directoryReader({
      [ROOT]: { resources: [DOTTED_DIR] },
      // Keyed by the NORMALIZED URI: that is what must be sent.
      "skill://data-analysis/templates": { resources: [NESTED] },
    });
    await openRoot(user, reader);
    await user.click(
      screen.getByRole("button", { name: `Open directory ${DOTTED_DIR.uri}` }),
    );
    await waitFor(() =>
      expect(reader).toHaveBeenCalledWith(
        "skill://data-analysis/templates",
        undefined,
      ),
    );
    await user.click(screen.getByRole("button", { name: "Up" }));
    // One hop, straight back to the root — not to `skill://data-analysis/nested`.
    await waitFor(() => expect(reader).toHaveBeenCalledWith(ROOT, undefined));
    expect(reader.mock.calls.map((call) => call[0])).not.toContain(
      "skill://data-analysis/nested",
    );
  });

  it("refuses a sibling whose path merely starts with the same characters", async () => {
    // The reason the check appends a separator: a bare `startsWith(skillRoot)`
    // would accept `skill://data-analysis-other/...` as a child of
    // `skill://data-analysis`.
    const user = userEvent.setup();
    const LOOKALIKE = {
      uri: "skill://data-analysis-other/notes.md",
      name: "other.md",
      mimeType: "text/markdown",
    };
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [LOOKALIKE] } }),
    );
    expect(
      within(screen.getByTestId("skill-directory")).getByText(
        /outside this skill/,
      ),
    ).toBeInTheDocument();
  });

  it("accepts a `..` segment that resolves back inside the root", async () => {
    // Worth pinning, because the intuition is wrong: `..` cannot escape the
    // AUTHORITY. `skill://data-analysis/../x.md` normalizes to
    // `skill://data-analysis/x.md`, which really is inside this skill — so
    // rejecting it would refuse a legitimate child. Containment is decided on
    // the normalized URI precisely so this resolves before it is compared.
    const user = userEvent.setup();
    const RESOLVES_INSIDE = {
      uri: "skill://data-analysis/nested/../notes.md",
      name: "notes.md",
      mimeType: "text/markdown",
    };
    await openRoot(
      user,
      directoryReader({ [ROOT]: { resources: [RESOLVES_INSIDE] } }),
    );
    const table = within(screen.getByTestId("skill-directory"));
    expect(table.queryByText(/outside this skill/)).not.toBeInTheDocument();
    expect(
      table.getByRole("button", { name: `View ${RESOLVES_INSIDE.uri}` }),
    ).toBeInTheDocument();
  });

  it("says an empty directory is empty", async () => {
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={directoryReader({ [ROOT]: { resources: [] } })}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByText("This directory is empty.")).toBeInTheDocument(),
    );
  });

  it("renders a read failure without losing the section", async () => {
    const user = userEvent.setup();
    const onReadResourceDirectory = vi.fn(async () => {
      throw new Error("-32602 Not a directory resource");
    });
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={
          onReadResourceDirectory as SkillsScreenProps["onReadResourceDirectory"]
        }
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await waitFor(() =>
      expect(screen.getByText(/Not a directory resource/)).toBeInTheDocument(),
    );
    expect(
      screen.getByRole("button", { name: /Directory/ }),
    ).toBeInTheDocument();
  });

  it("keeps the pages already shown when Load more fails, and can retry", async () => {
    // Replacing the state outright made the table vanish and stranded the
    // reader with no way back to that page short of restarting at the root.
    const user = userEvent.setup();
    let fail = true;
    const onReadResourceDirectory = vi.fn(
      async (_uri: string, cursor?: string) => {
        if (cursor === undefined) {
          return { resources: [CHILD_FILE], nextCursor: "1" } as never;
        }
        if (fail) {
          fail = false;
          throw new Error("page two exploded");
        }
        return { resources: [CHILD_DIR] } as never;
      },
    );
    await openRoot(user, onReadResourceDirectory as never);
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() =>
      expect(screen.getByText(/page two exploded/)).toBeInTheDocument(),
    );
    // The first page is still on screen…
    expect(
      within(screen.getByTestId("skill-directory")).getByText(CHILD_FILE.uri),
    ).toBeInTheDocument();
    // …and the cursor survived, so the same page can be retried.
    await user.click(screen.getByRole("button", { name: "Load more" }));
    await waitFor(() => {
      const table = within(screen.getByTestId("skill-directory"));
      expect(table.getByText(CHILD_FILE.uri)).toBeInTheDocument();
      expect(table.getByText(CHILD_DIR.uri)).toBeInTheDocument();
    });
  });

  it("drops a listing when the selection changes mid-read", async () => {
    // A read still in flight when the user switches skills must not land
    // afterwards and paint one skill's tree under another's name.
    const user = userEvent.setup();
    let release: ((value: unknown) => void) | undefined;
    const onReadResourceDirectory = vi.fn(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }) as never,
    );
    renderWithMantine(
      <ControlledSkillsScreen
        onReadResourceDirectory={onReadResourceDirectory}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Directory/ }));
    await user.click(screen.getByRole("button", { name: "Read directory" }));
    await user.click(screen.getByText("right-name"));
    release?.({ resources: [CHILD_FILE] });
    await waitFor(() =>
      expect(screen.queryByTestId("skill-directory")).not.toBeInTheDocument(),
    );
  });

  it.each([
    ["no /SKILL.md suffix", "not-a-uri"],
    // Ends with the suffix and so LOOKS addressable, but does not parse. The
    // identity fallback returned the raw string here, producing the "root"
    // `not a uri` and enabling a directory request built from a URI the
    // conformance checks had already rejected (Copilot).
    ["unparseable but suffixed", "not a uri/SKILL.md"],
    ["relative, not a full URI", "demo/SKILL.md"],
  ])(
    "renders no Directory section for a malformed skill URI (%s)",
    async (_label, uri) => {
      const user = userEvent.setup();
      const odd: SkillEntry = {
        uri,
        frontmatter: { name: "odd", description: "d" },
        resources: [],
      };
      renderWithMantine(
        <ControlledSkillsScreen
          skills={[odd]}
          onReadResourceDirectory={directoryReader({})}
        />,
      );
      await user.click(screen.getByText("odd"));
      expect(
        screen.queryByRole("button", { name: /Directory/ }),
      ).not.toBeInTheDocument();
    },
  );

  it("renders no Directory section for a skill whose URI is malformed", async () => {
    // There is no root to browse, and `malformed-uri` already reports it in
    // Conformance.
    const user = userEvent.setup();
    const odd: SkillEntry = {
      uri: "not-a-uri",
      frontmatter: { name: "odd", description: "d" },
      resources: [],
    };
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[odd]}
        onReadResourceDirectory={directoryReader({})}
      />,
    );
    await user.click(screen.getByText("odd"));
    expect(
      screen.queryByRole("button", { name: /Directory/ }),
    ).not.toBeInTheDocument();
  });
});

describe("SkillsScreen name collisions (#2248)", () => {
  it("reports the collision on both entries, each naming the other", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen skills={[ACME, GLOBEX]} />);
    await user.click(screen.getByText(ACME.uri));
    // Stated as a banner at the top of Conformance, not as a bare code in the
    // findings list — it changes how everything under it should be read.
    const banner = screen.getByTestId("skill-name-collision");
    expect(banner).toHaveTextContent("skill://globex/reports/SKILL.md");
    expect(banner).not.toHaveTextContent("skill://acme/reports/SKILL.md");
    // …and it is NOT also repeated in the list, which would read as two
    // findings for one fact.
    expect(screen.queryByTestId("skill-issues")).not.toBeInTheDocument();
  });

  it("states it on the other entry too, naming the first", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen skills={[ACME, GLOBEX]} />);
    await user.click(screen.getByText(GLOBEX.uri));
    expect(screen.getByTestId("skill-name-collision")).toHaveTextContent(
      "skill://acme/reports/SKILL.md",
    );
  });

  it("counts it as a warning, not an error", async () => {
    // The server did nothing wrong — the obligation is on the consumer — so an
    // error badge would tell a conforming author their catalog is invalid.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen skills={[ACME, GLOBEX]} />);
    await user.click(screen.getByText(ACME.uri));
    // The count carries through the header badge like every other finding, and
    // the badge is yellow — green would read as "nothing to see" for something
    // meant to be noticed, red would call a conforming server broken.
    const control = screen.getByRole("button", { name: /Conformance/ });
    expect(control).toHaveTextContent("0 error(s), 1 warning(s)");
    const style = badgeStyle(/warning\(s\)/);
    expect(style).toContain("yellow");
    expect(style).not.toContain("red");
  });

  it("opens Conformance for a skill whose only finding is the collision", async () => {
    // Selected before mount, so this exercises `initialOpenSections` rather
    // than the `useValueChange` path — the entry is otherwise clean, so
    // `checkSkillConformance` alone would have collapsed the section while the
    // badge said there was something to see.
    renderWithMantine(
      <SkillsScreen
        {...baseProps}
        skills={[ACME, GLOBEX]}
        ui={{ ...EMPTY_SKILLS_UI, selectedSkillUri: ACME.uri }}
      />,
    );
    await settle();
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
  });

  it("computes collisions over the whole catalog, not the filtered view", async () => {
    // A finding that disappeared because the sidebar search excluded the other
    // half would depend on what the reader typed.
    const user = userEvent.setup();
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[ACME, GLOBEX]}
        ui={{ ...EMPTY_SKILLS_UI, search: "acme" }}
      />,
    );
    await user.click(screen.getByText(ACME.uri));
    expect(screen.getByTestId("skill-name-collision")).toBeInTheDocument();
  });

  it("badges the collision in the sidebar, before either is selected", async () => {
    // The collision is a property of the LISTING, so `checkSkillConformance`
    // on one entry cannot see it — and a sidebar computed from that alone
    // showed both colliding rows as clean until one was clicked, which is
    // exactly when a reader most needs to be told two rows share a name
    // (Copilot). Nothing is selected here on purpose.
    renderWithMantine(<ControlledSkillsScreen skills={[ACME, GLOBEX]} />);
    const rows = [ACME, GLOBEX].map((skill) =>
      screen.getByText(skill.uri).closest(".mantine-NavLink-root"),
    );
    for (const row of rows) {
      expect(row).not.toBeNull();
      // One finding, badged — a warning, so yellow rather than the red that
      // would call a conforming server broken.
      const badge = row?.querySelector(".mantine-Badge-root");
      expect(badge).not.toBeNull();
      expect(badge).toHaveTextContent("1");
      expect(badge?.getAttribute("style") ?? "").toContain("yellow");
    }
  });

  it("says nothing when the names are distinct", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Conformance/ }));
    expect(screen.getByText("No structural issues")).toBeInTheDocument();
  });
});

describe("SkillsScreen frontmatter cross-check (#2248)", () => {
  it("reports a listing whose frontmatter disagrees with the served SKILL.md", async () => {
    // The violation no digest can catch — the digest is over the bytes served
    // and says nothing about whether the listing described them honestly.
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: {
        name: "data-analysis",
        description: "Not what the file says",
      },
    };
    renderWithMantine(<ControlledSkillsScreen skills={[lying]} />);
    await user.click(screen.getByText("data-analysis"));
    // No click to expand: a frontmatter finding reveals the section itself.
    await waitFor(() =>
      expect(
        screen.getByTestId("skill-frontmatter-issues"),
      ).toBeInTheDocument(),
    );
    // Scoped to the findings block: the skill's own description is rendered in
    // the header too, so an unscoped match would pass on the wrong element.
    expect(
      within(screen.getByTestId("skill-frontmatter-issues")).getByText(
        /Not what the file says/,
      ),
    ).toBeInTheDocument();
  });

  it("still checks a SKILL.md the server typed as something other than markdown", async () => {
    // The check was gated on the DISPLAY mime, so a server labelling its
    // SKILL.md `text/plain` skipped a mandatory comparison while the report
    // still read as clean (Copilot). It runs against the fetched bytes now.
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: {
        name: "data-analysis",
        description: "Not what the file says",
      },
    };
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[lying]}
        onReadSkillFile={vi.fn(async () => ({
          text: skillMdFor(CLEAN_FM),
          mimeType: "text/plain",
        }))}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    // No click to expand: a frontmatter finding reveals the section itself.
    await waitFor(() =>
      expect(
        screen.getByTestId("skill-frontmatter-issues"),
      ).toBeInTheDocument(),
    );
  });

  it("checks a SKILL.md served as a base64 blob", async () => {
    // Same gap by its other door: a blob never produced `previewParts`.
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: { name: "data-analysis", description: "Disagrees" },
    };
    renderWithMantine(
      <ControlledSkillsScreen
        skills={[lying]}
        onReadSkillFile={vi.fn(async () => ({
          blob: btoa(skillMdFor(CLEAN_FM)),
          mimeType: "application/octet-stream",
        }))}
      />,
    );
    await user.click(screen.getByText("data-analysis"));
    // No click to expand: a frontmatter finding reveals the section itself.
    await waitFor(() =>
      expect(
        screen.getByTestId("skill-frontmatter-issues"),
      ).toBeInTheDocument(),
    );
  });

  it("reveals Conformance when a frontmatter finding arrives", async () => {
    // A structurally clean entry opens collapsed, and the frontmatter findings
    // arrive later from the SKILL.md read — so the alerts explaining a
    // mandatory verification failure sat behind a click the reader had no
    // reason to make (Copilot).
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: { name: "data-analysis", description: "Disagrees" },
    };
    renderWithMantine(<ControlledSkillsScreen skills={[lying]} />);
    await user.click(screen.getByText("data-analysis"));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Conformance/ }),
      ).toHaveAttribute("aria-expanded", "true"),
    );
    expect(screen.getByTestId("skill-frontmatter-issues")).toBeInTheDocument();
  });

  it("leaves a clean entry's Conformance collapsed", async () => {
    // The reveal must not fire when there is nothing to reveal, or it undoes
    // the auto-collapse it sits next to.
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    await waitFor(() =>
      expect(readFixtureFile).toHaveBeenCalledWith(CLEAN_SKILL.uri),
    );
    expect(screen.getByRole("button", { name: /Conformance/ })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("does not let a later preview overwrite a verification's own bytes", async () => {
    // The digest verdict on screen was computed from the verification's fetch;
    // replacing only the text would let the frontmatter findings describe
    // different bytes, recreating the mixed-fetch verdict this state exists to
    // prevent (Copilot).
    const user = userEvent.setup();
    let served = skillMdFor({ ...CLEAN_FM, description: "As verified" });
    const onReadSkillFile = vi.fn(async (uri: string) => {
      if (uri === "skill://data-analysis/reference.md") {
        return { text: REF_TEXT };
      }
      return { text: served, mimeType: "text/markdown" };
    });
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(
      screen.getByRole("button", {
        name: "Verify skill://data-analysis/SKILL.md",
      }),
    );
    await waitFor(() =>
      expect(
        within(screen.getByTestId("skill-frontmatter-issues")).getByText(
          /As verified/,
        ),
      ).toBeInTheDocument(),
    );

    // The server changes, and the reader re-opens the file in the viewer. The
    // verification's text must survive, since its digest verdict still shows.
    served = skillMdFor({ ...CLEAN_FM, description: "Changed after" });
    await user.click(
      screen.getByRole("button", { name: "skill://data-analysis/SKILL.md" }),
    );
    await waitFor(() => expect(onReadSkillFile).toHaveBeenCalledTimes(3));
    expect(
      within(screen.getByTestId("skill-frontmatter-issues")).getByText(
        /As verified/,
      ),
    ).toBeInTheDocument();
  });

  it("keeps a frontmatter finding when the reader opens another file", async () => {
    // The check ran off whatever the viewer was showing, so opening a
    // supporting file made `showingSkillMd` false and silently dropped the
    // finding AND its error count — erasing an observed conformance failure
    // because the reader browsed a second file, with the skill unchanged
    // (Copilot).
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: { name: "data-analysis", description: "Disagrees" },
    };
    renderWithMantine(<ControlledSkillsScreen skills={[lying]} />);
    await user.click(screen.getByText("data-analysis"));
    await waitFor(() =>
      expect(
        screen.getByTestId("skill-frontmatter-issues"),
      ).toBeInTheDocument(),
    );

    // Open a supporting file: the finding is about the SKILL, not the view.
    await user.click(
      screen.getByRole("button", {
        name: "skill://data-analysis/reference.md",
      }),
    );
    await waitFor(() =>
      expect(readFixtureFile).toHaveBeenCalledWith(
        "skill://data-analysis/reference.md",
      ),
    );
    expect(screen.getByTestId("skill-frontmatter-issues")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Conformance/ }),
    ).toHaveTextContent("1 error(s)");
  });

  it("counts frontmatter findings in the Conformance badge", async () => {
    // The findings render inside this section, so counting only the static
    // listing issues left the badge saying `0 error(s)` above a red
    // `frontmatter-mismatch` — the section contradicting its own output.
    const user = userEvent.setup();
    const lying: SkillEntry = {
      ...CLEAN_SKILL,
      frontmatter: { name: "data-analysis", description: "Disagrees" },
    };
    renderWithMantine(<ControlledSkillsScreen skills={[lying]} />);
    await user.click(screen.getByText("data-analysis"));
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Conformance/ }),
      ).toHaveTextContent("1 error(s), 0 warning(s)"),
    );
  });

  it("prefers the bytes verification read over the preview read", async () => {
    // The two verdicts came from separate `resources/read` calls, so a resource
    // that changed between them could pair a verified digest with a frontmatter
    // verdict computed for different bytes (Copilot). After Verify, the
    // frontmatter check reads what the verification hashed.
    const user = userEvent.setup();
    let served = skillMdFor(CLEAN_FM); // agrees with the listing…
    const onReadSkillFile = vi.fn(async (uri: string) => {
      if (uri === "skill://data-analysis/reference.md")
        return { text: REF_TEXT };
      return { text: served, mimeType: "text/markdown" };
    });
    renderWithMantine(
      <ControlledSkillsScreen onReadSkillFile={onReadSkillFile} />,
    );
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Conformance/ }));
    await waitFor(() =>
      expect(screen.getByText("No structural issues")).toBeInTheDocument(),
    );

    // …and then the server starts serving something else.
    served = skillMdFor({ ...CLEAN_FM, description: "Changed underneath" });
    await user.click(
      screen.getByRole("button", {
        name: "Verify skill://data-analysis/SKILL.md",
      }),
    );
    await waitFor(() =>
      expect(
        screen.getByTestId("skill-frontmatter-issues"),
      ).toBeInTheDocument(),
    );
    expect(
      within(screen.getByTestId("skill-frontmatter-issues")).getByText(
        /Changed underneath/,
      ),
    ).toBeInTheDocument();
  });

  it("reports nothing when the served frontmatter agrees", async () => {
    const user = userEvent.setup();
    renderWithMantine(<ControlledSkillsScreen />);
    await user.click(screen.getByText("data-analysis"));
    await user.click(screen.getByRole("button", { name: /Conformance/ }));
    await waitFor(() =>
      expect(screen.getByText("No structural issues")).toBeInTheDocument(),
    );
    expect(
      screen.queryByTestId("skill-frontmatter-issues"),
    ).not.toBeInTheDocument();
  });
});
