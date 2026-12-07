import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const upstream = "psavelis/enterprise-blockchain";
const environments = ["sdk-release-signing", "sdk-staging", "sdk-promotion"];
const api = "https://api.github.com/repos/" + upstream;

async function checkEnvironment(name, defaultBranch, read) {
  const path = "/environments/" + name;
  const environment = await read(path);
  assert.equal(environment?.name, name, "Unexpected GitHub environment");
  const reviews = environment.protection_rules?.filter(
    (rule) => rule.type === "required_reviewers",
  );
  assert.ok(
    reviews?.length === 1 &&
      reviews[0].prevent_self_review === true &&
      Array.isArray(reviews[0].reviewers) &&
      reviews[0].reviewers.length > 0,
    "Configure required reviewers and prevent self-review",
  );
  assert.equal(
    environment.can_admins_bypass,
    false,
    "Disable administrator bypass of environment protection",
  );

  const policy = environment.deployment_branch_policy;
  if (
    policy?.protected_branches === true &&
    policy.custom_branch_policies === false
  ) {
    return { name, branches: "protected" };
  }
  assert.ok(
    policy?.custom_branch_policies === true &&
      policy.protected_branches === false,
    "Restrict deployments to protected branches or the default branch",
  );
  const rules = await read(path + "/deployment-branch-policies?per_page=2");
  assert.ok(
    rules?.total_count === 1 &&
      rules.branch_policies?.length === 1 &&
      rules.branch_policies[0].type === "branch" &&
      rules.branch_policies[0].name === defaultBranch,
    "Allow only the default branch and remove tag rules",
  );
  return { name, branches: "default-only" };
}

export async function checkReleaseApprovals(
  { repository, ref, revision, token },
  request = fetch,
) {
  assert.equal(
    repository,
    upstream,
    "SDK release requires the upstream repository",
  );

  assert.ok(
    typeof revision === "string" && /^[a-f0-9]{40}$/.test(revision),
    "SDK release requires an exact source commit SHA",
  );

  async function read(path) {
    const headers = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (token) headers.Authorization = "Bearer " + token;
    const response = await request(api + path, {
      headers,
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    assert.ok(
      response.ok,
      "GitHub approval settings HTTP " + response.status + " at " + path,
    );
    return response.json();
  }

  const { default_branch: branch } = await read("");
  assert.ok(
    typeof branch === "string" && branch,
    "GitHub default branch unavailable",
  );
  assert.equal(
    ref,
    "refs/heads/" + branch,
    "SDK release requires the default branch",
  );

  const results = await Promise.allSettled(
    environments.map((name) => checkEnvironment(name, branch, read)),
  );
  const problems = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [environments[index] + ": " + result.reason.message]
      : [],
  );
  try {
    // Check the latest protected ref after the environment reads.
    const current = await read("");
    assert.equal(
      current.default_branch,
      branch,
      "Default branch changed during release checks",
    );
    const observed = await read("/branches/" + encodeURIComponent(branch));
    assert.ok(
      observed.name === branch && observed.protected === true,
      "Enable protection for the default branch",
    );
    assert.equal(
      observed.commit?.sha,
      revision,
      "Dispatched SDK revision is no longer the current default-branch commit",
    );
  } catch (error) {
    problems.unshift(branch + ": " + error.message);
  }
  assert.ok(
    !problems.length,
    "SDK release approval check failed:\n" + problems.join("\n"),
  );
  return {
    repository,
    ref,
    revision,
    environments: results.map((result) => result.value),
  };
}

export function checkHostedReleaseSource(
  checkoutRevision,
  environment = process.env,
  request = fetch,
) {
  assert.equal(
    checkoutRevision,
    environment.GITHUB_SHA,
    "SDK checkout must match the dispatched revision",
  );
  return checkReleaseApprovals(
    {
      repository: environment.GITHUB_REPOSITORY,
      ref: environment.GITHUB_REF,
      revision: checkoutRevision,
      token: environment.GH_TOKEN,
    },
    request,
  );
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const checkout = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: new URL("../", import.meta.url),
      encoding: "utf8",
    }).trim();
    const result = await checkHostedReleaseSource(checkout);
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
