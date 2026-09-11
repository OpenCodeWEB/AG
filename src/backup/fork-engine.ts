/**
 * Pre-Mutation Backup Engine
 *
 * Creates safe restore points before any code mutation.
 *
 * Policy (repo-wide): for every repository, backups are always stored as a
 * new branch pointing at the default branch HEAD inside the SAME repository.
 * Separate backup repositories are NEVER created.
 *
 * Anti-spam policy (2026-09-08): to stop excessive `backup/*` branch buildup
 * - DEDUPE: if a backup already points at the same HEAD SHA, reuse it (no new branch)
 * - RETENTION: keep at most MAX_BACKUPS newest backups per repo, delete older ones
 */
export const MAX_BACKUPS = 5;
export interface BackupResult {
  type: "branch";
  name: string;
  url: string;
  sha: string;
  timestamp: string;
}

import { githubFetch } from "../github-api.js";

const GITHUB_API = "https://api.github.com";

/**
 * Create a pre-mutation backup branch for the target repository.
 */
export async function createBackup(
  token: string,
  owner: string,
  repo: string,
  timestamp: string,
): Promise<BackupResult> {
  return createBackupBranch(token, owner, repo, timestamp);
}

/**
 * Create a backup branch off the default branch (`main`) HEAD,
 * storing the snapshot inside the repository itself.
 */
async function createBackupBranch(
  token: string,
  owner: string,
  repo: string,
  timestamp: string,
): Promise<BackupResult> {
  const branchName = `backup/opencode-${repo}-${timestamp}`;

  // Get default branch HEAD
  const repoInfo = await getRepoInfo(token, owner, repo);
  const defaultBranch = repoInfo.default_branch;

  // Get the latest commit SHA on the default branch
  const refResp = await githubFetch(
    `${GITHUB_API}/repos/${owner}/${repo}/git/ref/heads/${defaultBranch}`,
    {
      headers: {
        Authorization: `Bearer ${token}`,
        "User-Agent": "OpenCodeWEB/1.0",
      },
    },
  );

  if (!refResp.ok) {
    throw new Error(`Failed to get HEAD ref: ${refResp.status}`);
  }

  const refData = (await refResp.json()) as { object: { sha: string } };
  const sha = refData.object.sha;

  const headers = {
    Authorization: `Bearer ${token}`,
    "User-Agent": "OpenCodeWEB/1.0",
  };

  // DEDUPE: list existing backup branches; reuse one already pointing at this SHA
  const existing = await listBackupBranches(token, owner, repo);
  for (const b of existing) {
    if (b.sha === sha) {
      return {
        type: "branch",
        name: b.name,
        url: `https://github.com/${owner}/${repo}/tree/${encodeURIComponent(b.name)}`,
        sha,
        timestamp,
      };
    }
  }

  // Create new branch from that SHA
  const branchResp = await githubFetch(
    `${GITHUB_API}/repos/${owner}/${repo}/git/refs`,
    {
      method: "POST",
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: `refs/heads/${branchName}`,
        sha,
      }),
    },
  );

  if (!branchResp.ok) {
    throw new Error(`Branch creation failed: ${branchResp.status}`);
  }

  // RETENTION: keep newest MAX_BACKUPS, delete the rest (fire-and-forget)
  try {
    const all = [...existing.map((b) => b.name), branchName];
    if (all.length > MAX_BACKUPS) {
      const sorted = [...all].sort();
      const stale = sorted.slice(0, all.length - MAX_BACKUPS);
      for (const name of stale) {
        await githubFetch(
          `${GITHUB_API}/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(name).replace(/%2F/g, "/")}`,
          { method: "DELETE", headers },
        );
      }
    }
  } catch {
    /* retention is best-effort */
  }

  return {
    type: "branch",
    name: branchName,
    url: `https://github.com/${owner}/${repo}/tree/${branchName}`,
    sha,
    timestamp,
  };
}

/**
 * List existing `backup/opencode-*` branches with their HEAD SHAs.
 */
async function listBackupBranches(
  token: string,
  owner: string,
  repo: string,
): Promise<Array<{ name: string; sha: string }>> {
  const out: Array<{ name: string; sha: string }> = [];
  let page = 1;
  for (;;) {
    const resp = await githubFetch(
      `${GITHUB_API}/repos/${owner}/${repo}/branches?per_page=100&page=${page}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          "User-Agent": "OpenCodeWEB/1.0",
        },
      },
    );
    if (!resp.ok) break;
    const branches = (await resp.json()) as Array<{
      name: string;
      commit: { sha: string };
    }>;
    if (!Array.isArray(branches) || branches.length === 0) break;
    for (const b of branches) {
      if (b.name.startsWith("backup/opencode-")) {
        out.push({ name: b.name, sha: b.commit.sha });
      }
    }
    if (branches.length < 100) break;
    page += 1;
    if (page > 100) break;
  }
  return out;
}

/**
 * Get information about a repository.
 */
async function getRepoInfo(
  token: string,
  owner: string,
  repo: string,
): Promise<{ default_branch: string }> {
  const resp = await githubFetch(`${GITHUB_API}/repos/${owner}/${repo}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      "User-Agent": "OpenCodeWEB/1.0",
    },
  });

  if (!resp.ok) {
    throw new Error(`Failed to get repo info: ${resp.status}`);
  }

  return (await resp.json()) as { default_branch: string };
}

/**
 * Record the backup result in the ToDo ledger.
 */
export function recordBackup(backup: BackupResult): string {
  const entry = [
    "",
    `### 🛡️ Backup Snapshot`,
    `- **Type:** \`${backup.type}\``,
    `- **Name:** \`${backup.name}\``,
    `- **URL:** ${backup.url}`,
    `- **Base SHA:** \`${backup.sha}\``,
    `- **Timestamp:** \`${backup.timestamp}\``,
    "",
  ].join("\n");

  return entry;
}
