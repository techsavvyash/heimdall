import { validateEndpoint } from "./endpoints.js";
import { HeimdallError } from "./errors.js";

type ResourceDefinition = {
  relations: Record<string, { kind: "user" | "workspace_members"; manage: string }>;
  permissions: Record<string, string[][]>;
};

import type { RoleManifest } from "./rolepolicy/compile.js";

type Manifest = RoleManifest & {
  schemaVersion: 1;
  productId: string;
  version: number;
  clients: Record<string, { redirectUris: string[]; transportProfile?: "production" | "loopback" }>;
  permissions: string[];
  roles: Record<string, string[]>;
  ownerRole: string;
  multipleOwners?: boolean;
  delegation: Record<string, string[]>;
  resources?: Record<string, ResourceDefinition>;
};
type Binding = {
  productId: string;
  manifestVersion: number;
  clientKey: string;
  transportProfile?: "production" | "loopback";
};

// Structural schema validation must precede this cross-reference validation.
export function validateManifestBinding(manifest: Manifest, config: Binding): void {
  const invalid = () => {
    throw new HeimdallError("invalid_argument");
  };
  if (
    config.productId !== manifest.productId ||
    config.manifestVersion !== manifest.version ||
    !Object.hasOwn(manifest.clients, config.clientKey) ||
    !Object.hasOwn(manifest.roles, manifest.ownerRole)
  )
    invalid();
  if (
    (manifest.clients[config.clientKey]!.transportProfile ?? "production") !==
    (config.transportProfile ?? "production")
  )
    invalid();
  for (const client of Object.values(manifest.clients)) {
    for (const uri of client.redirectUris)
      validateEndpoint(uri, client.transportProfile ?? "production");
  }
  const permissions = new Set(manifest.permissions);
  for (const grants of Object.values(manifest.roles)) {
    for (const permission of grants) {
      if (!permissions.has(permission)) invalid();
    }
  }
  for (const [actorRole, targets] of Object.entries(manifest.delegation)) {
    if (!Object.hasOwn(manifest.roles, actorRole)) invalid();
    for (const target of targets) {
      if (!Object.hasOwn(manifest.roles, target) || target === manifest.ownerRole) invalid();
    }
  }
  for (const resource of Object.values(manifest.resources ?? {})) {
    for (const relation of Object.values(resource.relations)) {
      if (!Object.hasOwn(resource.permissions, relation.manage)) invalid();
    }
    for (const alternatives of Object.values(resource.permissions)) {
      const groups = new Set<string>();
      for (const terms of alternatives) {
        const key = [...terms].sort().join(",");
        if (groups.has(key)) invalid();
        groups.add(key);
        for (const term of terms) {
          if (
            term.startsWith("relation:")
              ? !Object.hasOwn(resource.relations, term.slice(9))
              : !permissions.has(term.slice(10))
          )
            invalid();
        }
      }
    }
  }
}
