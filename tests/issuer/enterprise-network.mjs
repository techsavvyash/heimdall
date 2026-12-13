import assert from "node:assert/strict";
import { isIPv4 } from "node:net";

export const enterpriseProcessAddress = "127.0.0.2";
export const enterpriseDockerHost = "host.docker.internal";

// The pinned issuer lab's outbound restrictions, from v4.19.4 cmd/defaults.yaml.
const ipv4Defaults = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "198.18.0.0/15",
];
const ipv6Defaults = ["::/128", "::1/128", "fc00::/7", "fe80::/10"];
const ipv4Value = (value) =>
  value.split(".").reduce((result, octet) => result * 256 + Number(octet), 0);
const ipv4Text = (value) => [24, 16, 8, 0].map((shift) => (value >>> shift) & 255).join(".");

function contains(cidr, address) {
  const [network, width] = cidr.split("/");
  const blockSize = 2 ** (32 - Number(width));
  return address >= ipv4Value(network) && address < ipv4Value(network) + blockSize;
}

function reserveAddress(cidr, address) {
  if (!contains(cidr, address)) return [cidr];
  const prefix = Number(cidr.split("/")[1]);
  const otherNetworks = [];
  // Preserve each sibling prefix along the path to the fixture's single address.
  for (let width = prefix + 1; width <= 32; width++) {
    const blockSize = 2 ** (32 - width);
    const block = Math.floor(address / blockSize);
    otherNetworks.push(ipv4Text((block ^ 1) * blockSize) + "/" + width);
  }
  return otherNetworks;
}

export function isolatedEnterpriseNetwork(address, network) {
  assert(isIPv4(address), "Enterprise upstream must have one IPv4 address");
  const value = ipv4Value(address);
  assert(
    (network === "process" && address === enterpriseProcessAddress) ||
      (network === "docker" &&
        ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"].some((cidr) => contains(cidr, value))),
    "Enterprise upstream address is outside the test network",
  );
  // Apply only to the disposable issuer started for the named enterprise fixture.
  // Keep loopback, metadata and other private addresses restricted outside that one destination.
  return {
    ZITADEL_HTTPCLIENT_DENYLIST: [
      "localhost",
      ...ipv4Defaults.flatMap((cidr) => reserveAddress(cidr, value)),
      ...ipv6Defaults,
    ].join(","),
  };
}
