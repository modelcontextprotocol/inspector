/**
 * Walks the composable test server's consent page the way a browser would and
 * returns what its redirect carries. Shared by the CLI's interactive OAuth
 * suite and mcpdo's mid-session step-up suite.
 */

export async function completeOAuthAuthorization(
  authorizationUrl: URL,
): Promise<{ code: string; iss?: string; state?: string }> {
  let response = await fetch(authorizationUrl.toString(), {
    redirect: "manual",
  });

  // Local composable test AS shows an HTML consent page on GET; approve via POST.
  if (response.status === 200) {
    const body = new URLSearchParams(authorizationUrl.searchParams);
    response = await fetch(
      `${authorizationUrl.origin}${authorizationUrl.pathname}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
        redirect: "manual",
      },
    );
  }

  if (response.status !== 302 && response.status !== 301) {
    throw new Error(
      `Expected redirect (302/301), got ${response.status}: ${await response.text()}`,
    );
  }
  const location = response.headers.get("location");
  if (!location) {
    throw new Error("Missing Location header");
  }
  const redirect = new URL(location, authorizationUrl.origin);
  const code = redirect.searchParams.get("code");
  if (!code) {
    throw new Error("Missing authorization code");
  }
  const iss = redirect.searchParams.get("iss") ?? undefined;
  // The loopback listener only acts on a callback echoing the flow's state
  // (#2847), exactly as a real browser redirect does.
  const state = redirect.searchParams.get("state") ?? undefined;
  return { code, ...(iss ? { iss } : {}), ...(state ? { state } : {}) };
}
