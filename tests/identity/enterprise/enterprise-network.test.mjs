import assert from "node:assert/strict";
import { BlockList, isIPv6 } from "node:net";
import test from "node:test";
import {
  enterpriseProcessAddress,
  isolatedEnterpriseNetwork,
} from "../../issuer/enterprise-network.mjs";

function blockedByLabPolicy(address, network) {
  const { ZITADEL_HTTPCLIENT_DENYLIST: denyList } = isolatedEnterpriseNetwork(address, network);
  const block = new BlockList();
  for (const value of denyList.split(",")) {
    if (value === "localhost") continue;
    const [subnet, prefix] = value.split("/");
    block.addSubnet(subnet, Number(prefix), isIPv6(subnet) ? "ipv6" : "ipv4");
  }
  assert(denyList.split(",").includes("localhost"));
  return (candidate) => block.check(candidate, isIPv6(candidate) ? "ipv6" : "ipv4");
}

test("the lab isolates the process provider from every other reserved endpoint", () => {
  const blocked = blockedByLabPolicy(enterpriseProcessAddress, "process");
  assert.equal(blocked(enterpriseProcessAddress), false);
  for (const address of [
    "127.0.0.1",
    "127.0.0.3",
    "127.255.255.255",
    "169.254.169.254",
    "192.168.65.254",
    "::1",
    "fe80::42",
  ]) {
    assert(blocked(address));
  }
  assert.throws(() => isolatedEnterpriseNetwork("127.0.0.1", "process"));
});

test("the Docker test permits only its resolved upstream address within the private ranges", () => {
  const allowed = "192.168.65.254";
  const blocked = blockedByLabPolicy(allowed, "docker");
  assert.equal(blocked(allowed), false);
  for (const address of [
    "192.168.65.0",
    "192.168.65.253",
    "192.168.65.255",
    "192.168.255.255",
    "127.0.0.1",
    "169.254.169.254",
    "fc00::42",
  ]) {
    assert(blocked(address));
  }
  assert.throws(() => isolatedEnterpriseNetwork("169.254.169.254", "docker"));
  assert.throws(() => isolatedEnterpriseNetwork("host.docker.internal", "docker"));
});
