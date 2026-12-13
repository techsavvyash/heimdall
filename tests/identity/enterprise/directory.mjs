import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { waitFor } from "../../issuer/lifecycle.mjs";

const userSchema = "urn:ietf:params:scim:schemas:core:2.0:User";
const patchSchema = "urn:ietf:params:scim:api:messages:2.0:PatchOp";

export function zitadelAPI(stack, signal) {
  const { issuer, adminToken } = stack;
  async function request(
    method,
    path,
    { body, token = adminToken, organizationId, scim = false } = {},
  ) {
    const url = new URL(path, issuer);
    assert(url.origin === issuer, "ZITADEL fixture request crossed the issuer boundary");
    return fetch(url, {
      method,
      headers: {
        ...(token ? { authorization: "Bearer " + token } : {}),
        ...(body === undefined
          ? {}
          : { "content-type": scim ? "application/scim+json" : "application/json" }),
        ...(organizationId ? { "x-zitadel-orgid": organizationId } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
  }
  async function call(method, path, options) {
    const response = await request(method, path, options);
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      // Provider message, request path and payload can contain credential material.
      const code = Number.isInteger(body?.code) ? " (" + body.code + ")" : "";
      throw Object.assign(
        new Error("ZITADEL fixture " + method + " refused with HTTP " + response.status + code),
        { status: response.status },
      );
    }
    if (response.status === 204) return undefined;
    return response.json();
  }
  return { request, call };
}

export async function configureSCIM(zitadel, issuer, organizationId, suffix, signal) {
  const provisioningDomain = "enterprise-directory-" + suffix;
  async function credential(name, role, resource, scim) {
    const machine = await zitadel.call("POST", "/v2/users/new", {
      body: {
        organizationId,
        username: provisioningDomain + "-" + name,
        machine: { name: "Enterprise fixture " + name },
        ...(scim
          ? {
              metadata: [
                {
                  key: "urn:zitadel:scim:provisioningDomain",
                  value: Buffer.from(provisioningDomain).toString("base64"),
                },
              ],
            }
          : {}),
      },
    });
    assert(machine.id, "Directory fixture machine registration failed");
    await zitadel.call(
      "POST",
      "/zitadel.internal_permission.v2.InternalPermissionService/CreateAdministrator",
      { body: { userId: machine.id, resource, roles: [role] } },
    );
    const { token } = await zitadel.call("POST", "/v2/users/" + machine.id + "/pats", {
      body: { expirationDate: new Date(Date.now() + 3_600_000).toISOString() },
    });
    assert(token, "Directory fixture credential was not issued");
    return token;
  }
  const token = await credential("writer", "ORG_USER_MANAGER", { organizationId }, true);
  const readerToken = await credential("reader", "ORG_OWNER_VIEWER", { organizationId }, true);
  const eventToken = await credential("events", "IAM_OWNER_VIEWER", { instance: true }, false);
  const root = "/scim/v2/" + organizationId + "/Users";
  const call = (method, path, body) =>
    zitadel.call(method, root + path, { body, token, scim: true });
  const lookup = (subject) =>
    zitadel.call("GET", root + "/" + encodeURIComponent(subject), {
      token: readerToken,
      scim: true,
    });
  const patch = (subject, operations) =>
    call("PATCH", "/" + encodeURIComponent(subject), {
      schemas: [patchSchema],
      Operations: operations,
    });
  const activate = (subject, active) =>
    patch(subject, [{ op: "replace", path: "active", value: active }]);
  return {
    issuer,
    organizationId,
    token,
    readerToken,
    eventToken,
    async create({
      email,
      externalId = "employee-" + randomUUID(),
      username = email,
      active = true,
    }) {
      return call("POST", "", {
        schemas: [userSchema],
        userName: username,
        externalId,
        active,
        name: { givenName: "Enterprise", familyName: "Fixture" },
        emails: [{ value: email, primary: true }],
      });
    },
    lookup,
    async observe(subject, matches) {
      await waitFor(
        async () => {
          try {
            return matches(await lookup(subject));
          } catch (error) {
            if (error?.status === 404) return false;
            throw error;
          }
        },
        "SCIM authoritative projection",
        15_000,
        signal,
      );
    },
    patch,
    disable: (subject) => activate(subject, false),
    activate: (subject) => activate(subject, true),
    remove: (subject) => call("DELETE", "/" + encodeURIComponent(subject)),
    async status(subject, directory = organizationId) {
      const response = await zitadel.request(
        "GET",
        "/scim/v2/" + encodeURIComponent(directory) + "/Users/" + encodeURIComponent(subject),
        { token, scim: true },
      );
      await response.body?.cancel();
      return response.status;
    },
    async readerMutationStatus(subject) {
      const response = await zitadel.request("PATCH", root + "/" + encodeURIComponent(subject), {
        token: readerToken,
        scim: true,
        body: {
          schemas: [patchSchema],
          Operations: [{ op: "replace", path: "active", value: false }],
        },
      });
      await response.body?.cancel();
      return response.status;
    },
    readIdentity: (subject) =>
      zitadel.call("GET", "/v2/users/" + encodeURIComponent(subject), { token: readerToken }),
    async events(subject, after = "0") {
      const { events = [] } = await zitadel.call("POST", "/admin/v1/events/_search", {
        token: eventToken,
        body: {
          resourceOwner: organizationId,
          aggregateId: subject,
          sequence: after,
          asc: true,
          limit: 200,
        },
      });
      assert(
        events.every(
          (event) =>
            event.aggregate?.resourceOwner === organizationId && event.aggregate.id === subject,
        ),
        "Event query crossed its organization or aggregate boundary",
      );
      // A replay source presents historical observations without reenacting any directory writes.
      return events.map((event) => ({
        organizationId,
        subject,
        sequence: event.sequence,
        type: event.type?.type,
        createdAt: event.creationDate,
      }));
    },
  };
}
