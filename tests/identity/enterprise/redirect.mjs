import assert from "node:assert/strict";

function decodeAttribute(value) {
  return value
    .replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (_, number) =>
      String.fromCodePoint(
        number[0].toLowerCase() === "x" ? Number.parseInt(number.slice(1), 16) : Number(number),
      ),
    )
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

const redirectStatuses = new Set([302, 303, 307, 308]);

function readHiddenSAMLForm(html, acs) {
  const action = html.match(/<form\b[^>]*\baction="([^"]+)"/)?.[1];
  assert(action && decodeAttribute(action) === acs, "Unexpected SAML form destination");
  const fields = new URLSearchParams();
  for (const [input] of html.matchAll(/<input\b[^>]+>/g)) {
    const name = input.match(/\bname="([^"]+)"/)?.[1];
    const value = input.match(/\bvalue="([^"]*)"/)?.[1];
    if (name && value !== undefined) fields.set(name, decodeAttribute(value));
  }
  const assertion = fields.get("SAMLResponse");
  assert(assertion && fields.has("RelayState"), "Missing SAML response");
  const xml = Buffer.from(assertion, "base64").toString("utf8");
  assert(
    [...xml.matchAll(/<(?:\w+:)?Signature\b/g)].length === 2,
    "The SAML response and assertion must both be signed",
  );
  return fields;
}

// Follow the pinned fixture login as an isolated browser would. Return the URL without visiting
// the product callback. The caller decides how to submit that callback to its SDK adapter.
export function federationRedirect({
  protocol,
  issuer,
  keycloak,
  username,
  password,
  samlAcs,
  signal,
}) {
  return async function followRedirect(redirect, expectedCallback) {
    let target = new URL(redirect);
    const callback = new URL(expectedCallback);
    assert(
      ["http:", "https:"].includes(callback.protocol) && !callback.username && !callback.password,
      "Invalid fixture callback",
    );
    assert(target.origin === keycloak.publicOrigin, "Unexpected upstream origin");
    if (protocol === "oidc") {
      assert(
        target.searchParams.get("code_challenge_method") === "S256" &&
          target.searchParams.has("code_challenge") &&
          target.searchParams.has("state"),
        "OIDC intent lacked state or S256",
      );
    } else {
      assert(
        target.searchParams.has("SAMLRequest") &&
          target.searchParams.has("RelayState") &&
          target.searchParams.has("Signature"),
        "SAML intent lacked signed redirect parameters",
      );
    }
    const cookies = new Map();
    let submittedPassword = false;
    let submittedSAML = false;
    let form;
    for (let hop = 0; hop < 16; hop++) {
      const sameCallback =
        target.origin === callback.origin && target.pathname === callback.pathname;
      if (sameCallback) {
        for (const [key, value] of callback.searchParams) {
          assert(
            target.searchParams.get(key) === value,
            "Federation callback lost its original query",
          );
        }
        assert(
          target.searchParams.has("id") && target.searchParams.has("token"),
          "Federation callback lacked intent credentials",
        );
        return target;
      }
      const upstream = target.origin === keycloak.publicOrigin;
      assert(upstream || target.origin === issuer, "Unexpected federation navigation");
      const jar = cookies.get(target.origin) ?? new Map();
      const url = upstream ? new URL(target.pathname + target.search, keycloak.origin) : target;
      const response = await (upstream ? keycloak.fetch : fetch)(url, {
        method: form ? "POST" : "GET",
        headers: {
          cookie: [...jar].map(([name, value]) => name + "=" + value).join("; "),
          ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
        },
        ...(form ? { body: form } : {}),
        redirect: "manual",
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(";", 1)[0];
        const separator = pair.indexOf("=");
        if (separator > 0) jar.set(pair.slice(0, separator), pair.slice(separator + 1));
      }
      cookies.set(target.origin, jar);
      form = undefined;
      if (redirectStatuses.has(response.status)) {
        const location = response.headers.get("location");
        await response.body?.cancel();
        assert(location, "Federation redirect lacked a destination");
        target = new URL(location, target);
        continue;
      }
      assert(
        response.status === 200 && upstream,
        "Unexpected federation HTTP response " + response.status,
      );
      const html = await response.text();
      if (!submittedPassword) {
        const action = html.match(/<form\b[^>]*\bid="kc-form-login"[^>]*\baction="([^"]+)"/)?.[1];
        assert(action, "Keycloak login form missing");
        target = new URL(decodeAttribute(action), target);
        assert(target.origin === keycloak.publicOrigin, "Invalid password form destination");
        form = new URLSearchParams({ username, password, credentialId: "" });
        submittedPassword = true;
      } else {
        assert(protocol === "saml" && !submittedSAML, "Keycloak did not complete login");
        form = readHiddenSAMLForm(html, samlAcs);
        target = new URL(samlAcs);
        submittedSAML = true;
      }
    }
    throw new Error("Federation redirect did not reach the expected callback");
  };
}
