import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const USERNAME = process.env.GITHUB_USERNAME || "frozenofcl";
const TOKEN = process.env.METRICS_TOKEN || process.env.GITHUB_TOKEN || "";

const ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const TEMPLATE_PATH = resolve(ROOT_DIR, "profile-card-living-amoled.template.svg");
const OUTPUT_PATH = resolve(ROOT_DIR, "profile-card-living-amoled.svg");

const GRAPHQL_QUERY = `
  query($login: String!, $cursor: String) {
    user(login: $login) {
      followers { totalCount }
      contributionsCollection {
        contributionCalendar { totalContributions }
      }
      # Remove \`privacy: PUBLIC\` below if using METRICS_TOKEN with \`repo\` scope to include private repos.
      repositories(ownerAffiliations: OWNER, privacy: PUBLIC, first: 100, after: $cursor) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { stargazerCount }
      }
    }
  }
`;

function escapeXml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildHeaders(token, extra = {}) {
  const headers = { "User-Agent": "profile-card-updater", ...extra };
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} from ${url}: ${JSON.stringify(data)}`);
  }
  return data;
}

async function fetchViaGraphql(username, token) {
  let cursor = null;
  let userMeta = null;
  let stars = 0;

  while (true) {
    const payload = await fetchJson("https://api.github.com/graphql", {
      method: "POST",
      headers: buildHeaders(token, { "Content-Type": "application/json" }),
      body: JSON.stringify({ query: GRAPHQL_QUERY, variables: { login: username, cursor } }),
    });
    if (payload.errors?.length) {
      throw new Error(`GraphQL error: ${JSON.stringify(payload.errors)}`);
    }
    const user = payload.data?.user;
    if (!user) throw new Error(`GitHub user "${username}" not found`);

    userMeta = user;
    for (const repo of user.repositories.nodes) {
      stars += repo.stargazerCount;
    }
    if (!user.repositories.pageInfo.hasNextPage) break;
    cursor = user.repositories.pageInfo.endCursor;
  }

  return {
    repositories: userMeta.repositories.totalCount,
    stars,
    contributions: userMeta.contributionsCollection.contributionCalendar.totalContributions,
    followers: userMeta.followers.totalCount,
  };
}

async function fetchPublicJson(url, token) {
  const baseHeaders = { Accept: "application/vnd.github+json" };
  if (token) {
    const response = await fetch(url, { headers: buildHeaders(token, baseHeaders) });
    if (response.ok) return response.json();
    if (response.status !== 401 && response.status !== 403) {
      const data = await response.json();
      throw new Error(`HTTP ${response.status} from ${url}: ${JSON.stringify(data)}`);
    }
  }
  return fetchJson(url, { headers: buildHeaders("", baseHeaders) });
}

async function fetchViaPublicFallback(username, token) {
  const user = await fetchPublicJson(
    `https://api.github.com/users/${encodeURIComponent(username)}`,
    token,
  );

  let stars = 0;
  for (let page = 1; ; page += 1) {
    const repos = await fetchPublicJson(
      `https://api.github.com/users/${encodeURIComponent(username)}/repos?per_page=100&type=owner&page=${page}`,
      token,
    );
    for (const repo of repos) stars += repo.stargazers_count;
    if (repos.length < 100) break;
  }

  const contribResponse = await fetch(
    `https://github.com/users/${encodeURIComponent(username)}/contributions`,
    { headers: { "User-Agent": "profile-card-updater" } },
  );
  if (!contribResponse.ok) {
    throw new Error(`HTTP ${contribResponse.status} fetching public contributions page`);
  }
  const html = await contribResponse.text();
  const match = html.match(/([\d,]+)\s+contributions?\s+in\s+the\s+last\s+year/i);
  if (!match) {
    throw new Error("Could not parse contribution count from public contributions page");
  }

  return {
    repositories: user.public_repos,
    stars,
    contributions: Number.parseInt(match[1].replaceAll(",", ""), 10),
    followers: user.followers,
  };
}

async function getStats(username, token) {
  if (token) {
    try {
      return await fetchViaGraphql(username, token);
    } catch (error) {
      console.warn(`GraphQL query failed (${error.message}); falling back to public endpoints.`);
    }
  }
  return fetchViaPublicFallback(username, process.env.GITHUB_TOKEN || "");
}

function renderCard(templatePath, outputPath, stats) {
  let svg = readFileSync(templatePath, "utf8");
  const replacements = {
    "{{REPOSITORIES}}": stats.repositories,
    "{{STARS}}": stats.stars,
    "{{CONTRIBUTIONS}}": stats.contributions,
    "{{FOLLOWERS}}": stats.followers,
  };

  for (const [placeholder, rawValue] of Object.entries(replacements)) {
    if (!svg.includes(placeholder)) {
      throw new Error(`Missing template placeholder ${placeholder} in ${templatePath}`);
    }
    const formatted = new Intl.NumberFormat("en-US").format(rawValue);
    svg = svg.replaceAll(placeholder, escapeXml(formatted));
  }

  writeFileSync(outputPath, svg, "utf8");
}

const stats = await getStats(USERNAME, TOKEN);
renderCard(TEMPLATE_PATH, OUTPUT_PATH, stats);
console.log(`Updated ${OUTPUT_PATH} for @${USERNAME}:`, stats);
