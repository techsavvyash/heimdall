import assert from "node:assert/strict";

const functions = ["heimdall_bindings.apply(jsonb)", "heimdall_bindings.apply_session(jsonb)"];
const fixtureTimestamp =
  "(SELECT TIMESTAMPTZ 'epoch' + millis * INTERVAL '1 millisecond' FROM public.session_fixture_clock)";

// Only the disposable contract database sees a supplied time. Keep the
// candidate's installed functions and error paths, including both timestamp
// reads in the nested session/binding operations.
async function withClock(lab, run) {
  const sources = [];
  for (const fn of functions) {
    const { rows } = await lab.admin.query(
      "SELECT pg_get_functiondef($1::regprocedure) AS source",
      [fn],
    );
    const { source } = rows[0];
    assert(source.startsWith("CREATE OR REPLACE FUNCTION " + fn.replace("jsonb", "r jsonb")));
    const calls = [...source.matchAll(/\bclock_timestamp\(\)/g)];
    assert.equal(calls.length, 1);
    sources.push(source);
  }
  const role = new URL(lab.dbURL).username;
  assert.match(role, /^heimdall_identity_[a-f0-9]{24}_writer$/);
  const origin = Date.now();
  try {
    await lab.admin.query(`
      CREATE TABLE public.session_fixture_clock(millis bigint NOT NULL);
      GRANT SELECT ON public.session_fixture_clock TO ${role}
    `);
    await lab.admin.query("INSERT INTO public.session_fixture_clock VALUES($1)", [origin]);
    for (const source of sources)
      await lab.admin.query(source.replace("clock_timestamp()", fixtureTimestamp));
    return await run(origin, async (millis) => {
      const time = await lab.admin.query("UPDATE public.session_fixture_clock SET millis=$1", [
        millis,
      ]);
      assert.equal(time.rowCount, 1);
    });
  } finally {
    for (const source of sources) await lab.admin.query(source);
    await lab.admin.query("DROP TABLE IF EXISTS public.session_fixture_clock");
  }
}

const profiles = { browser: "web", native: "mobile", cli: "cli" };
const workspace = "deterministic-deadline";

export async function exactDeadlines({
  lab,
  issuer,
  deployment,
  worker,
  clients,
  issue,
  using,
  value,
  refuse,
  observe,
}) {
  const beforeControl = Date.now();
  const control = await issue(worker, "web", "wall-clock-control");
  const { familyId: controlId } = await value(worker, "check", using(control));
  assert.equal(controlId, control.familyId);
  const {
    rows: [row],
  } = await lab.admin.query("SELECT issued_at FROM heimdall_bindings.families WHERE family_id=$1", [
    controlId,
  ]);
  assert(Number(row.issued_at) >= beforeControl && Number(row.issued_at) <= Date.now());

  await withClock(lab, async (origin, tick) => {
    for (const [profile, clientId] of Object.entries(profiles)) {
      const { absoluteMs, idleMs } = clients[clientId];
      const scope = { ...deployment, clientId };
      const boundary = async (label, duration, rule, keepActive) => {
        issuer.setRule(scope, workspace, rule);
        let exact;
        for (const delta of [-1, 0, 1]) {
          await tick(origin);
          const session = await issue(worker, clientId, label + "-" + delta, {
            workspaceId: rule ? workspace : undefined,
            authenticatedAt: origin,
            accessLifetimeMs: absoluteMs + 60000,
          });
          const scoped = rule ? { workspaceId: workspace } : undefined;
          const request = using(session, scoped);
          if (keepActive) {
            for (let elapsed = idleMs - 1; elapsed < duration; elapsed += idleMs - 1) {
              await tick(origin + elapsed);
              const alive = await value(worker, "check", using(session, { activity: true }));
              assert.equal(alive.familyId, session.familyId);
            }
          }
          const deadline = origin + duration;
          await tick(deadline + delta);
          if (delta < 0) {
            const alive = await value(worker, "check", request);
            assert.equal(alive.familyId, session.familyId);
          } else {
            await refuse(worker, "check", request, "reauth_required");
            if (rule) {
              const sibling = await value(
                worker,
                "check",
                using(session, { workspaceId: "other-room" }),
              );
              assert.equal(sibling.familyId, session.familyId);
            }
            if (delta === 0) exact = session.familyId;
          }
        }
        assert(exact);
        return exact;
      };
      const absolute = await boundary("absolute", absoluteMs, null, true);
      const idle = await boundary("idle", idleMs);
      const maxAge = await boundary("workspace-age", 1000, {
        revision: 1,
        authenticationAgeMs: 1000,
      });
      const workspaceIdle = await boundary("workspace-idle", 1000, { revision: 2, idleMs: 1000 });
      assert.equal(new Set([absolute, idle, maxAge, workspaceIdle]).size, 4);
      observe(profile, {
        workspace,
        operationId: maxAge,
        outcome: "parity",
        observations: [
          "absolute-deadline",
          "workspace-deadline",
          "idle-deadline",
          "exact-millisecond",
        ],
      });
    }
  });
}
