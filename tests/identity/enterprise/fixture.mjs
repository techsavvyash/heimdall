import assert from "node:assert/strict";
import { randomBytes, randomUUID, X509Certificate } from "node:crypto";
import { password } from "../../issuer/lifecycle.mjs";
import { configureSCIM, zitadelAPI } from "./directory.mjs";
import { withKeycloak } from "./keycloak.mjs";
import { federationRedirect } from "./redirect.mjs";

async function registerSAMLClient(keycloak, stack, realmAdmin, providerId, signal) {
  const { issuer } = stack;
  const { api } = keycloak;
  const metadata = await fetch(issuer + "/idps/" + providerId + "/saml/metadata", {
    redirect: "error",
    signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
  });
  assert(metadata.ok, "ZITADEL SAML service provider metadata unavailable");
  const xml = await metadata.text();
  const entityId = xml.match(/entityID="([^"]+)"/)?.[1];
  const tag = xml.match(/<(?:\w+:)?AssertionConsumerService\b[^>]+>/)?.[0];
  const acs = tag?.match(/Location="([^"]+)"/)?.[1];
  assert(
    entityId && acs && new URL(acs).origin === issuer,
    "Incomplete or off-issuer SAML service provider",
  );
  let cert = xml.match(/<(?:\w+:)?X509Certificate\b[^>]*>([^<]+)</)?.[1]?.replace(/\s/g, "");
  if (!cert) {
    const response = await fetch(issuer + "/idps/" + providerId + "/saml/certificate", {
      redirect: "error",
      signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
    });
    assert(response.ok, "ZITADEL SAML certificate unavailable");
    cert = new X509Certificate(await response.text()).raw.toString("base64");
  }
  await api("POST", realmAdmin + "/clients", {
    clientId: entityId,
    enabled: true,
    protocol: "saml",
    redirectUris: [acs],
    attributes: {
      "saml.assertion.consumer.url.post": acs,
      "saml.force.post.binding": "true",
      "saml.server.signature": "true",
      "saml.assertion.signature": "true",
      "saml.client.signature": "true",
      "saml.signing.certificate": cert,
      "saml.signature.algorithm": "RSA_SHA256",
      saml_name_id_format: "persistent",
      "saml.authnstatement": "true",
    },
  });
  const profile = await api("GET", realmAdmin + "/users/profile");
  await api("PUT", realmAdmin + "/users/profile", {
    ...profile,
    unmanagedAttributePolicy: "ADMIN_EDIT",
  });
  const attribute = "saml.persistent.name.id.for." + entityId;
  return {
    acs,
    async bind(upstreamSubject) {
      const path = realmAdmin + "/users/" + upstreamSubject;
      const upstreamUser = await api("GET", path);
      await api("PUT", path, {
        ...upstreamUser,
        attributes: { ...upstreamUser.attributes, [attribute]: [upstreamSubject] },
      });
      const configured = await api("GET", path);
      assert(
        configured.attributes?.[attribute]?.[0] === upstreamSubject,
        "Keycloak did not retain the persistent SAML NameID",
      );
    },
  };
}

async function workspace({ protocol, stack, keycloak, zitadel, email, signal }) {
  const suffix = protocol + "-" + randomUUID();
  const realm = "heimdall-" + suffix;
  const realmAdmin = "/admin/realms/" + realm;
  const upstreamIssuer = keycloak.publicOrigin + "/realms/" + realm;
  const clientId = "heimdall-zitadel";
  const clientSecret = randomBytes(32).toString("hex");
  await keycloak.api("POST", "/admin/realms", {
    realm,
    enabled: true,
    sslRequired: "none",
    registrationAllowed: false,
    loginWithEmailAllowed: false,
    resetPasswordAllowed: false,
  });
  if (protocol === "oidc") {
    await keycloak.api("POST", realmAdmin + "/clients", {
      clientId,
      enabled: true,
      protocol: "openid-connect",
      publicClient: false,
      secret: clientSecret,
      standardFlowEnabled: true,
      directAccessGrantsEnabled: false,
      redirectUris: [stack.issuer + "/idps/callback"],
    });
  }
  const { organizationId } = await zitadel.call("POST", "/v2/organizations", {
    body: { name: "heimdall-enterprise-" + suffix },
  });
  assert(organizationId, "ZITADEL fixture organization was not created");
  const name = "fixture-" + protocol;
  const providerOptions = {
    isLinkingAllowed: false,
    isCreationAllowed: false,
    isAutoCreation: false,
    isAutoUpdate: false,
  };
  let metadataXml;
  if (protocol === "saml") {
    const metadata = await keycloak.fetch(
      keycloak.origin + "/realms/" + realm + "/protocol/saml/descriptor",
      {
        redirect: "error",
        signal: AbortSignal.any([AbortSignal.timeout(15_000), ...(signal ? [signal] : [])]),
      },
    );
    assert(metadata.ok, "Keycloak SAML descriptor unavailable");
    const xml = await metadata.text();
    assert(xml.includes(upstreamIssuer), "Keycloak SAML descriptor has the wrong upstream issuer");
    metadataXml = Buffer.from(xml, "utf8").toString("base64");
  }
  const body =
    protocol === "oidc"
      ? {
          name,
          issuer: upstreamIssuer,
          clientId,
          clientSecret,
          scopes: ["openid", "profile", "email"],
          usePkce: true,
          providerOptions,
        }
      : {
          name,
          metadataXml,
          binding: "SAML_BINDING_REDIRECT",
          withSignedRequest: true,
          signatureAlgorithm: "SAML_SIGNATURE_RSA_SHA256",
          nameIdFormat: "SAML_NAME_ID_FORMAT_PERSISTENT",
          providerOptions,
        };
  const { id: providerId } = await zitadel.call(
    "POST",
    "/management/v1/idps/" + (protocol === "oidc" ? "generic_oidc" : "saml"),
    { body, organizationId },
  );
  assert(providerId, "ZITADEL fixture provider was not created");
  const { idp } = await zitadel.call("GET", "/v2/idps/" + providerId);
  assert(
    idp?.id === providerId &&
      idp.details?.resourceOwner === organizationId &&
      idp.type === (protocol === "oidc" ? "IDP_TYPE_OIDC" : "IDP_TYPE_SAML") &&
      idp.state === "IDP_STATE_ACTIVE",
    "ZITADEL provider lacked the expected organization, protocol or active status",
  );
  const saml =
    protocol === "saml"
      ? await registerSAMLClient(keycloak, stack, realmAdmin, providerId, signal)
      : undefined;
  const scim = await configureSCIM(zitadel, stack.issuer, organizationId, suffix, signal);

  async function beginIntent(successUrl, failureUrl) {
    const { authUrl } = await zitadel.call("POST", "/v2/idp_intents", {
      token: stack.loginToken,
      body: { idpId: providerId, urls: { successUrl, failureUrl } },
    });
    assert(authUrl, "ZITADEL did not issue a federation redirect");
    return authUrl;
  }

  const directory = {
    protocol,
    organizationId,
    providerId,
    policy: {
      protocol,
      organizationId,
      providerId,
      policyVersion: "enterprise-fixture-v1",
      maxAgeMs: 120_000,
    },
    scim,
    beginIntent,
    async provision({ email, mapped = true }) {
      const username = "employee-" + randomUUID();
      const loginPassword = password();
      await keycloak.api("POST", realmAdmin + "/users", {
        username,
        enabled: true,
        email,
        emailVerified: true,
        firstName: "Enterprise",
        lastName: "Fixture",
        credentials: [{ type: "password", value: loginPassword, temporary: false }],
      });
      const users = await keycloak.api(
        "GET",
        realmAdmin + "/users?username=" + username + "&exact=true",
      );
      assert(users.length === 1 && users[0].id, "Upstream fixture user lookup failed");
      const upstreamSubject = users[0].id;
      await saml?.bind(upstreamSubject);

      let subject;
      const idpLink = { idpId: providerId, userId: upstreamSubject, userName: username };
      if (mapped) {
        const account = await scim.create({
          email,
          externalId: username,
          username: username + "@example.invalid",
        });
        subject = account.id;
        assert(subject, "SCIM fixture user was not provisioned");
        await scim.observe(subject, (user) => user.active === true);
        await zitadel.call("POST", "/v2/users/" + subject + "/links", { body: { idpLink } });
      } else {
        const account = await zitadel.call("POST", "/v2/users/new", {
          body: {
            organizationId,
            username,
            human: {
              profile: { givenName: "Enterprise", familyName: "Unmapped" },
              email: { email, isVerified: true },
              idpLinks: [idpLink],
            },
          },
        });
        subject = account.id;
        assert(subject, "The unmapped federation user was not provisioned");
        const status = await scim.status(subject);
        if (status === 200) {
          const record = await scim.lookup(subject);
          assert(!record.externalId, "A non-SCIM user acquired an external ID");
        } else {
          assert(status === 404, "Scoped directory did not identify a non-SCIM user");
        }
      }
      const identity = await scim.readIdentity(subject);
      assert(
        identity.user?.details?.resourceOwner === organizationId,
        "Identity ownership mismatch",
      );
      assert(
        identity.user?.human?.email?.email === email,
        "Fixture email does not match the issuer record",
      );

      async function verifiedIntent(callback) {
        const target = new URL(callback);
        const id = target.searchParams.get("id");
        const token = target.searchParams.get("token");
        assert(id && token, "Provider callback lacks intent credentials");
        const intent = await zitadel.call("POST", "/v2/idp_intents/" + encodeURIComponent(id), {
          token: stack.loginToken,
          body: { idpIntentToken: token },
        });
        assert(
          intent.userId === subject &&
            intent.idpInformation?.idpId === providerId &&
            intent.idpInformation?.userId === upstreamSubject,
          "ZITADEL intent returned unexpected federation evidence",
        );
        return { id, token };
      }

      async function createFederatedSession(callback) {
        const intent = await verifiedIntent(callback);
        const session = await zitadel.call("POST", "/v2/sessions", {
          token: stack.loginToken,
          body: {
            checks: {
              user: { userId: subject },
              idpIntent: { idpIntentId: intent.id, idpIntentToken: intent.token },
            },
          },
        });
        assert(
          session.sessionId && session.sessionToken,
          "ZITADEL did not issue a federated session",
        );
        const { session: read } = await zitadel.call("GET", "/v2/sessions/" + session.sessionId, {
          token: stack.loginToken,
        });
        assert(
          read?.factors?.user?.id === subject && read.factors.intent?.verifiedAt,
          "ZITADEL session does not contain the expected subject or verified intent factor",
        );
        return session;
      }
      return {
        ...directory,
        subject,
        upstreamSubject,
        email,
        verifiedIntent,
        createFederatedSession,
        followRedirect: federationRedirect({
          protocol,
          issuer: stack.issuer,
          keycloak,
          username,
          password: loginPassword,
          samlAcs: saml?.acs,
          signal,
        }),
      };
    },
  };
  return directory.provision({ email });
}

export async function withEnterpriseDirectories(
  stack,
  { keycloakHome, network = "process", signal, tls },
  callback,
) {
  assert(
    stack.origin === stack.issuer &&
      new URL(stack.issuer).hostname === "127.0.0.1" &&
      stack.adminToken &&
      stack.loginToken,
    "Enterprise fixture needs an isolated loopback issuer",
  );
  const signals = [signal, stack.signal].filter(Boolean);
  const operation = signals.length ? AbortSignal.any(signals) : undefined;
  return withKeycloak(
    async (keycloak) => {
      const zitadel = zitadelAPI(stack, operation);
      const email = "same-email-" + randomUUID() + "@example.invalid";
      const saml = await workspace({
        protocol: "saml",
        stack,
        keycloak,
        zitadel,
        email,
        signal: operation,
      });
      const oidc = await workspace({
        protocol: "oidc",
        stack,
        keycloak,
        zitadel,
        email,
        signal: operation,
      });
      assert(
        saml.organizationId !== oidc.organizationId &&
          saml.providerId !== oidc.providerId &&
          saml.upstreamSubject !== oidc.upstreamSubject &&
          saml.subject !== oidc.subject,
        "Independent directories share identity",
      );
      return callback({ stack, directories: { saml, oidc } });
    },
    { home: keycloakHome, network, signal: operation, tls },
  );
}
