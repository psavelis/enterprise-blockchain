import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import test from "node:test";

import {
  checkHostedReleaseSource,
  checkReleaseApprovals,
} from "../../scripts/sdk-release-approvals.mjs";

const repository = "psavelis/enterprise-blockchain";
const revision = "1".repeat(40);
const context = {
  repository,
  ref: "refs/heads/main",
  revision,
  token: "fixture-token",
};
const prefix = "https://api.github.com/repos/" + repository;
const signing = "/environments/sdk-release-signing";
const staging = "/environments/sdk-staging";
const promotion = "/environments/sdk-promotion";
const policies = staging + "/deployment-branch-policies?per_page=2";

function environment(name) {
  return {
    name,
    can_admins_bypass: false,
    protection_rules: [
      {
        type: "required_reviewers",
        prevent_self_review: true,
        reviewers: [{ type: "User", reviewer: { id: 321 } }],
      },
    ],
    deployment_branch_policy: {
      protected_branches: true,
      custom_branch_policies: false,
    },
  };
}

function fixture(override = () => {}) {
  const sdkStaging = environment("sdk-staging");
  sdkStaging.deployment_branch_policy = {
    protected_branches: false,
    custom_branch_policies: true,
  };
  const responses = new Map([
    ["", { default_branch: "main" }],
    [
      "/branches/main",
      { name: "main", protected: true, commit: { sha: revision } },
    ],
    [signing, environment("sdk-release-signing")],
    [staging, sdkStaging],
    [promotion, environment("sdk-promotion")],
    [
      policies,
      { total_count: 1, branch_policies: [{ name: "main", type: "branch" }] },
    ],
  ]);
  override(responses);
  return async (url, options) => {
    assert.ok(url.startsWith(prefix));
    assert.equal(options.headers.Authorization, "Bearer fixture-token");
    assert.equal(options.redirect, "error");
    const value = responses.get(url.slice(prefix.length));
    return value ? Response.json(value) : new Response(null, { status: 404 });
  };
}

test("SDK release approvals accept independent reviews and restricted branches", async () => {
  assert.deepEqual(await checkReleaseApprovals(context, fixture()), {
    repository,
    ref: "refs/heads/main",
    revision,
    environments: [
      { name: "sdk-release-signing", branches: "protected" },
      { name: "sdk-staging", branches: "default-only" },
      { name: "sdk-promotion", branches: "protected" },
    ],
  });
});

test("SDK release approval binds checkout and dispatch to the current protected commit", async () => {
  const env = {
    GITHUB_REPOSITORY: repository,
    GITHUB_REF: context.ref,
    GITHUB_SHA: revision,
    GH_TOKEN: context.token,
  };
  assert.equal(
    (await checkHostedReleaseSource(revision, env, fixture())).revision,
    revision,
  );
  assert.throws(
    () => checkHostedReleaseSource("2".repeat(40), env, fixture()),
    /checkout must match the dispatched revision/,
  );
  await assert.rejects(
    checkReleaseApprovals({ ...context, revision: "main" }, fixture()),
    /requires an exact source commit SHA/,
  );
  await assert.rejects(
    checkHostedReleaseSource(
      revision,
      env,
      fixture((data) => {
        data.get("/branches/main").commit.sha = "3".repeat(40);
      }),
    ),
    /no longer the current default-branch commit/,
  );
  const live = fixture();
  let repositoryReads = 0;
  await assert.rejects(
    checkHostedReleaseSource(revision, env, (url, options) => {
      if (url === prefix && ++repositoryReads === 2)
        return Response.json({ default_branch: "replacement" });
      return live(url, options);
    }),
    /Default branch changed during release checks/,
  );
});

test("SDK release approvals refuse unapproved repository and refs", async () => {
  await assert.rejects(
    checkReleaseApprovals(
      { ...context, repository: "fork/enterprise-blockchain" },
      fixture(),
    ),
    /upstream repository/,
  );
  for (const ref of ["refs/heads/work/unreviewed", "refs/tags/main"]) {
    await assert.rejects(
      checkReleaseApprovals({ ...context, ref }, fixture()),
      /requires the default branch/,
    );
  }
});

test("SDK release approvals refuse missing or weakened controls", async (t) => {
  const cases = [
    [
      "unprotected branch",
      (data) => {
        data.get("/branches/main").protected = false;
      },
      /Enable protection for the default branch/,
    ],
    [
      "missing environment",
      (data) => data.delete(promotion),
      /sdk-promotion.*HTTP 404/,
    ],
    [
      "no reviewers",
      (data) => {
        data.get(signing).protection_rules[0].reviewers = [];
      },
      /sdk-release-signing.*required reviewers/,
    ],
    [
      "self-review",
      (data) => {
        data.get(signing).protection_rules[0].prevent_self_review = false;
      },
      /sdk-release-signing.*prevent self-review/,
    ],
    [
      "administrator bypass",
      (data) => {
        data.get(promotion).can_admins_bypass = true;
      },
      /sdk-promotion.*Disable administrator bypass/,
    ],
    [
      "missing branch rule",
      (data) => {
        data.get(signing).deployment_branch_policy = null;
      },
      /sdk-release-signing.*Restrict deployments/,
    ],
    [
      "tag rule",
      (data) => {
        data.get(policies).branch_policies[0].type = "tag";
      },
      /sdk-staging.*remove tag rules/,
    ],
    [
      "wildcard",
      (data) => {
        data.get(policies).branch_policies[0].name = "*";
      },
      /sdk-staging.*Allow only the default branch/,
    ],
    [
      "additional branch",
      (data) => {
        data.get(policies).total_count = 2;
      },
      /sdk-staging.*Allow only the default branch/,
    ],
  ];
  for (const [name, change, reason] of cases) {
    await t.test(name, () =>
      assert.rejects(checkReleaseApprovals(context, fixture(change)), reason),
    );
  }
});

test("every GitHub release approval check has the required read-only API scope", () => {
  const workflow = parse(
    readFileSync(
      new URL("../../.github/workflows/publish-library.yml", import.meta.url),
      "utf8",
    ),
  );
  for (const name of [
    "preflight",
    "sign",
    "stage",
    "publish-candidate",
    "verify-registry",
    "promote",
  ]) {
    const job = workflow.jobs[name];
    assert.ok(
      job.steps.some((step) =>
        step.run?.includes("node scripts/sdk-release-approvals.mjs"),
      ),
    );
    assert.deepEqual(
      job.permissions,
      { contents: "read", actions: "read" },
      name,
    );
  }
});

test("protected SDK staging uses the same pinned crypto runtime as rehearsal", () => {
  const release = parse(
    readFileSync(
      new URL("../../.github/workflows/publish-library.yml", import.meta.url),
      "utf8",
    ),
  ).jobs.stage;
  const rehearsal = parse(
    readFileSync(
      new URL("../../.github/workflows/staging-payment.yml", import.meta.url),
      "utf8",
    ),
  ).jobs.payment;

  assert.match(rehearsal.container, /^node:[^@\s]+@sha256:[a-f0-9]{64}$/);
  assert.equal(release.container, rehearsal.container);
  assert.equal(release["runs-on"], rehearsal["runs-on"]);
  for (const job of [release, rehearsal]) {
    assert.ok(
      job.steps.some((step) =>
        step.run?.includes("bash scripts/record-sdk-staging-runtime.sh"),
      ),
    );
    assert.ok(
      job.steps.some((step) =>
        step.run?.includes("npm ci --include=dev --ignore-scripts"),
      ),
    );
  }

  assert.ok(
    release.steps.every(
      (step) =>
        !step.uses?.startsWith("actions/setup-node@") &&
        !step.run?.includes("apt-get"),
    ),
  );
  assert.ok(
    release.steps.some((step) =>
      step.run?.includes("node scripts/sdk-release.mjs verify-installed"),
    ),
  );
  assert.ok(
    release.steps.some(
      (step) =>
        step.uses?.startsWith("actions/upload-artifact@") &&
        step.with?.name === "sdk-protected-staging-evidence",
    ),
  );
});

test("SDK release and rehearsal pin all GitHub Actions to commit SHAs", (t) => {
  const workflows = ["publish-library.yml", "staging-payment.yml"];
  const pins = new Map();

  for (const filename of workflows) {
    const workflow = parse(
      readFileSync(
        new URL("../../.github/workflows/" + filename, import.meta.url),
        "utf8",
      ),
    );
    for (const [name, job] of Object.entries(workflow.jobs)) {
      for (const step of [job, ...(job.steps ?? [])]) {
        if (step.uses === undefined) continue;
        const pin =
          /^([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+)@([a-f0-9]{40})$/.exec(
            step.uses,
          );
        assert.ok(
          pin,
          filename + "/" + name + " must pin " + step.uses + " to a commit SHA",
        );
        const [, action, revision] = pin;
        if (pins.has(action))
          assert.equal(
            revision,
            pins.get(action),
            action +
              " must use the same commit throughout SDK release and rehearsal",
          );
        pins.set(action, revision);
      }
    }
  }
  t.diagnostic(
    "SDK release and rehearsal use reviewed GitHub Action commit pins",
  );
});
