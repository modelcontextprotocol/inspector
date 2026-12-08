import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, beforeEach } from "@jest/globals";
import "@testing-library/jest-dom";
import DeprecationBanner from "../DeprecationBanner";

const DISMISSED_KEY = "mcp-inspector-v1-eol-notice-dismissed";
const OLD_DISMISSED_KEY = "mcp-inspector-v1-deprecation-dismissed";

describe("DeprecationBanner", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("states the v1 end-of-life date", () => {
    render(<DeprecationBanner />);
    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent(
      "v1 is deprecated and reaches end of life on January 1, 2027.",
    );
    expect(banner).toHaveTextContent(
      "no fixes of any kind, including security",
    );
  });

  it("is still shown to a user who dismissed the pre-end-of-life notice", () => {
    localStorage.setItem(OLD_DISMISSED_KEY, "true");
    render(<DeprecationBanner />);
    expect(screen.getByRole("status")).toBeInTheDocument();
  });

  it("stays hidden once dismissed", () => {
    const { unmount } = render(<DeprecationBanner />);
    fireEvent.click(
      screen.getByRole("button", { name: "Dismiss deprecation notice" }),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(localStorage.getItem(DISMISSED_KEY)).toBe("true");

    unmount();
    render(<DeprecationBanner />);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
