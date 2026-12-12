import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { checkCancellation, HeimdallError } from "./internal/errors.js";
import { domainSync, operation, scopedOperation } from "./internal/effect-runtime.js";
import {
  initializeRuntime,
  type Principal,
  type RuntimeOptions,
  type SessionOptions,
} from "./runtime.js";

export { HeimdallError };
export type { Principal, RuntimeOptions, SessionOptions };

export interface EffectResource {
  can(actor: Principal, permission: string): Effect.Effect<boolean, HeimdallError>;
  require(actor: Principal, permission: string): Effect.Effect<void, HeimdallError>;
}

export interface EffectTenant extends EffectResource {
  roles(actor: Principal): Effect.Effect<string[], HeimdallError>;
  resource(type: string, id: string): EffectResource;
}

export interface EffectSessions {
  authenticate(request: Request): Effect.Effect<Principal, HeimdallError>;
}

export interface EffectHeimdall {
  readonly tokens: Readonly<{
    verify(accessToken: string): Effect.Effect<Principal, HeimdallError>;
  }>;
  tenant(id: string): Effect.Effect<EffectTenant, HeimdallError>;
  createSessions(options: SessionOptions): Effect.Effect<EffectSessions, HeimdallError>;
}

export class Heimdall extends Context.Service<Heimdall, EffectHeimdall>()(
  "@techsavvyash/heimdall-sdk/effect/Heimdall",
) {
  static layer(configJSON: string, manifestJSON: string, options: RuntimeOptions) {
    return Layer.effect(Heimdall, makeHeimdall(configJSON, manifestJSON, options));
  }
}

/** Initialize on execution. The scope owns the client and its work; product ports remain borrowed. */
export function makeHeimdall(
  configJSON: string,
  manifestJSON: string,
  options: RuntimeOptions,
): Effect.Effect<EffectHeimdall, HeimdallError, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const lifetime = yield* Effect.abortSignal;
    const runtime = yield* operation(
      (signal) => initializeRuntime(configJSON, manifestJSON, options, signal, lifetime),
      lifetime,
    );
    const run = <A>(
      make: (signal: AbortSignal) => Effect.Effect<A, HeimdallError>,
      caller?: AbortSignal,
    ) => scopedOperation(operation(make, lifetime, caller), scope, lifetime);
    const access = (
      resource: ReturnType<ReturnType<typeof runtime.tenant>["resource"]>,
    ): EffectResource =>
      Object.freeze({
        can: (actor: Principal, permission: string) =>
          run((signal) => resource.can(actor, permission, signal)),
        require: (actor: Principal, permission: string) =>
          run((signal) => resource.require(actor, permission, signal)),
      });
    return Object.freeze({
      tokens: Object.freeze({
        verify: (token: string) => run((signal) => runtime.verify(token, signal)),
      }),
      tenant: (id: string) =>
        domainSync(() => {
          checkCancellation(lifetime);
          const tenant = runtime.tenant(id);
          return Object.freeze({
            ...access(tenant),
            roles: (actor: Principal) => run((signal) => tenant.roles(actor, signal)),
            resource: (type: string, resourceId: string) =>
              access(tenant.resource(type, resourceId)),
          });
        }),
      createSessions: (options: SessionOptions) =>
        run((signal) => runtime.createSessions(options, signal)).pipe(
          Effect.map((sessions) =>
            Object.freeze({
              authenticate: (request: Request) =>
                Effect.suspend(() =>
                  run((signal) => sessions.authenticate(request, signal), request.signal),
                ),
            }),
          ),
        ),
    });
  });
}
