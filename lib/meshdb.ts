// Read-only MeshDB client: paged GETs of the three lists the fleet tools use.
// Needs MESHDB_API_TOKEN; MESHDB_BASE_URL defaults to https://db.nycmesh.net.
// Only the fields the tools read are typed.

export interface MeshDBNode {
  network_number: number | null;
  type?: string | null;
  status?: string | null;
}

export interface MeshDBInstall {
  install_number: number;
  status: string;
  node?: { network_number?: number | null } | null;
}

export interface MeshDBDevice {
  uisp_id?: string | null;
  node?: { network_number?: number | null } | null;
}

export interface MeshDBConfig {
  baseUrl: string;
  token: string;
  /** Injected for tests. */
  fetch?: typeof fetch;
}

export function meshdbConfigFromEnv(
  env: Record<string, string | undefined> = process.env,
): MeshDBConfig {
  const token = env.MESHDB_API_TOKEN?.trim();
  if (!token)
    throw new Error("MESHDB_API_TOKEN is required for MeshDB (or skip it, e.g. --no-meshdb)");
  return {
    baseUrl: (env.MESHDB_BASE_URL?.trim() || "https://db.nycmesh.net").replace(/\/+$/, ""),
    token,
  };
}

interface Page<T> {
  count?: number;
  next?: string | null;
  results: T[];
}

/** Every page of a list endpoint, a few pages at a time once the first page gives the count. */
export async function collectPages<T>(
  config: MeshDBConfig,
  endpoint: string,
  query: Record<string, string> = {},
  pageSize = 500,
  concurrency = 4,
): Promise<T[]> {
  const doFetch = config.fetch ?? fetch;
  const getPage = async (page: number): Promise<Page<T>> => {
    const params = new URLSearchParams({
      ...query,
      page: String(page),
      page_size: String(pageSize),
    });
    const url = `${config.baseUrl}${endpoint}?${params}`;
    const response = await doFetch(url, {
      headers: { Authorization: `Token ${config.token}`, Accept: "application/json" },
    });
    if (!response.ok) {
      const detail = (await response.text().catch(() => "")).slice(0, 200);
      throw new Error(`MeshDB ${endpoint} page ${page}: HTTP ${response.status} ${detail}`.trim());
    }
    return (await response.json()) as Page<T>;
  };

  const first = await getPage(1);
  if (!first.next) return first.results;
  const pageCount = Math.ceil((first.count ?? 0) / pageSize);
  if (pageCount <= 1) {
    // No usable count: walk the pages one at a time.
    const items = [...first.results];
    for (let page = 2; ; page += 1) {
      const next = await getPage(page);
      items.push(...next.results);
      if (!next.next) return items;
    }
  }
  const pages: T[][] = [first.results];
  let nextPage = 2;
  const worker = async () => {
    while (nextPage <= pageCount) {
      const page = nextPage;
      nextPage += 1;
      pages[page - 1] = (await getPage(page)).results;
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
  return pages.flat();
}

export function getAllNodes(config: MeshDBConfig = meshdbConfigFromEnv()): Promise<MeshDBNode[]> {
  return collectPages(config, "/api/v1/nodes/");
}

/** All installs, or only those with `status` (via the lookup endpoint). */
export function getAllInstalls(
  options: { status?: string } = {},
  config: MeshDBConfig = meshdbConfigFromEnv(),
): Promise<MeshDBInstall[]> {
  return options.status
    ? collectPages(config, "/api/v1/installs/lookup/", { status: options.status })
    : collectPages(config, "/api/v1/installs/");
}

export function getAllDevices(
  config: MeshDBConfig = meshdbConfigFromEnv(),
): Promise<MeshDBDevice[]> {
  return collectPages(config, "/api/v1/devices/");
}
