import { expect, it, vi } from "vitest";
import { confirmIssuingAgent } from "../src/internal/agents/issuing-agent.js";
import { HeimdallError } from "../src/internal/errors.js";

const selection = {
  agentSubject: "heimdall_agent_" + "1".repeat(32),
  audience: "product",
  clientId: "tool",
  executionId: "task",
};
const active = {
  active: true,
  familyId: "family",
  revision: 1,
  providerSubject: "machine",
  keyId: "key",
  executionDigest: "a".repeat(64),
};
const signal = new AbortController().signal;

type Lookup = Parameters<typeof confirmIssuingAgent>[0]["apply"];
type RegistrationCheck = Parameters<typeof confirmIssuingAgent>[1]["checkRegistration"];

it.each([
  ["unchanged family", active, true],
  ["retired family", { active: false }, false],
  ["changed binding", { ...active, executionDigest: "b".repeat(64) }, false],
])("checks the provider and reads the %s again without a handle", async (_case, fresh, result) => {
  const apply = vi.fn<Lookup>().mockResolvedValueOnce(active).mockResolvedValueOnce(fresh);
  const checkRegistration = vi.fn<RegistrationCheck>().mockResolvedValue(undefined);

  await expect(
    confirmIssuingAgent({ apply }, { checkRegistration }, selection, signal),
  ).resolves.toBe(result);
  expect(checkRegistration).toHaveBeenCalledExactlyOnceWith("machine", "key", signal);
  expect(apply.mock.calls).toEqual([
    [{ op: "issuingAgent", ...selection }, signal],
    [{ op: "issuingAgent", ...selection }, signal],
  ]);
});

it("distinguishes a removed provider key from an unavailable dependency", async () => {
  const apply = vi.fn<Lookup>().mockResolvedValue(active);
  const checkRegistration = vi
    .fn<RegistrationCheck>()
    .mockRejectedValueOnce(new HeimdallError("unauthenticated"))
    .mockRejectedValueOnce(new HeimdallError("unavailable"));

  await expect(
    confirmIssuingAgent({ apply }, { checkRegistration }, selection, signal),
  ).resolves.toBe(false);
  await expect(
    confirmIssuingAgent({ apply }, { checkRegistration }, selection, signal),
  ).rejects.toMatchObject({ code: "unavailable" });
});
