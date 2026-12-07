import assert from "node:assert/strict";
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
  { repository, ref, token },
  request = fetch,
) {
  assert.equal(
    repository,
    upstream,
    "SDK release requires the upstream repository",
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

  const checks = [
    (async () => {
      const observed = await read("/branches/" + encodeURIComponent(branch));
      assert.ok(
        observed.name === branch && observed.protected === true,
        "Enable protection for the default branch",
      );
    })(),
    ...environments.map((name) => checkEnvironment(name, branch, read)),
  ];
  const results = await Promise.allSettled(checks);
  const labels = [branch, ...environments];
  const problems = results.flatMap((result, index) =>
    result.status === "rejected"
      ? [labels[index] + ": " + result.reason.message]
      : [],
  );
  assert.ok(
    !problems.length,
    "SDK release approval check failed:\n" + problems.join("\n"),
  );
  return {
    repository,
    ref,
    environments: results.slice(1).map((result) => result.value),
  };
}

if (
  process.argv[1] &&
  pathToFileURL(process.argv[1]).href === import.meta.url
) {
  try {
    const result = await checkReleaseApprovals({
      repository: process.env.GITHUB_REPOSITORY,
      ref: process.env.GITHUB_REF,
      token: process.env.GH_TOKEN,
    });
    console.log(JSON.stringify(result));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
