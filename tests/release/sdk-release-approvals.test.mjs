import assert from "node:assert/strict";
import test from "node:test";

import { checkReleaseApprovals } from "../../scripts/sdk-release-approvals.mjs";

const repository = "psavelis/enterprise-blockchain";
const context = { repository, ref: "refs/heads/main", token: "fixture-token" };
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
    ["/branches/main", { name: "main", protected: true }],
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
    environments: [
      { name: "sdk-release-signing", branches: "protected" },
      { name: "sdk-staging", branches: "default-only" },
      { name: "sdk-promotion", branches: "protected" },
    ],
  });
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
