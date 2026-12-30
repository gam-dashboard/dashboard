import { getPool } from './db.js';

const toArray = (value) => Array.isArray(value) ? value : value == null ? [] : [value];

const parsePostIds = (value) => {
  const ids = toArray(value)
    .flatMap((entry) => String(entry).split(','))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return Array.from(new Set(ids));
};

const parseLimit = (value, fallback) => {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(parsed, 5000);
};

const parseFormIds = (value) => {
  if (value == null) return null;
  const ids = toArray(value)
    .flatMap((entry) => Array.isArray(entry) ? entry : String(entry).split(','))
    .map((entry) => Number.parseInt(String(entry).trim(), 10))
    .filter((entry) => Number.isInteger(entry));
  return Array.from(new Set(ids));
};

const normalizeRowFallback = (value) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, entry == null ? '' : String(entry)])
  );
};

const mapLocationRow = (row) => ({
  id: `${row.post_id}::${row.location_index}`,
  postId: row.post_id,
  position: [Number(row.longitude), Number(row.latitude)],
  city: row.city || undefined,
  state: row.state || undefined,
  country: row.country || undefined,
  country_code: row.country_code || undefined,
  display_name: row.display_name || undefined,
});

const isPlaceholderLocation = (latitude, longitude) => {
  const lat = Number(latitude);
  const lon = Number(longitude);
  
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  
  const placeholderLatitude = 50.112313451247;
  const placeholderLongitude = -116.71875;
  const tolerance = 1e-9;
  
  return (
    Math.abs(lat - placeholderLatitude) < tolerance &&
    Math.abs(lon - placeholderLongitude) < tolerance
  );
};

export async function listProjects(options = {}) {
  const pool = getPool();
  const postIds = parsePostIds(options.postIds);
  const formIds = parseFormIds(options.formIds);
  const includeRaw = options.includeRaw === true;
  const limit = parseLimit(options.limit, 1000);

  if (Array.isArray(formIds) && formIds.length === 0) return [];

  const params = [];
  const conditions = [];
  if (postIds.length > 0) {
    params.push(postIds);
    conditions.push(`post_id = ANY($${params.length}::text[])`);
  }
  if (Array.isArray(formIds) && formIds.length > 0) {
    params.push(formIds);
    conditions.push(`form_id = ANY($${params.length}::int[])`);
  }
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  params.push(limit);

  const projectsResult = await pool.query(
    `SELECT post_id, form_id, source_file, title, slug, status, description, tag_line, org_name, org_website,
            supporting_sites, video, video_2, post_date, project_start_date, search_text, row_fallback
       FROM projects
       ${whereClause}
       ORDER BY post_date DESC NULLS LAST, post_id ASC
       LIMIT $${params.length}`,
    params
  );

  if (projectsResult.rows.length === 0) return [];

  const foundPostIds = projectsResult.rows.map((row) => row.post_id);
  const [locationsResult, taxonomyResult, rawPayloadResult] = await Promise.all([
    pool.query(
      `SELECT post_id, location_index, latitude, longitude, city, state, country, country_code, display_name
         FROM project_locations
        WHERE post_id = ANY($1::text[])
        ORDER BY post_id ASC, location_index ASC`,
      [foundPostIds]
    ),
    pool.query(
      `SELECT post_id, taxonomy_type, value
         FROM project_taxonomy
        WHERE post_id = ANY($1::text[])
        ORDER BY post_id ASC, taxonomy_type ASC, value ASC`,
      [foundPostIds]
    ),
    includeRaw
      ? pool.query(
          `SELECT post_id, payload
             FROM project_raw_payloads
            WHERE post_id = ANY($1::text[])`,
          [foundPostIds]
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const locationsByPostId = new Map();
  for (const row of locationsResult.rows) {
    if (isPlaceholderLocation(row.latitude, row.longitude)) continue;

    const bucket = locationsByPostId.get(row.post_id) || [];
    bucket.push(mapLocationRow(row));
    locationsByPostId.set(row.post_id, bucket);
  }

  const taxonomyByPostId = new Map();
  for (const row of taxonomyResult.rows) {
    const bucket = taxonomyByPostId.get(row.post_id) || new Map();
    const type = String(row.taxonomy_type || '').trim();
    if (!type) continue;
    const values = bucket.get(type) || [];
    values.push(row.value);
    bucket.set(type, values);
    taxonomyByPostId.set(row.post_id, bucket);
  }

  const rawByPostId = new Map(rawPayloadResult.rows.map((row) => [row.post_id, row.payload]));

  return projectsResult.rows.map((row) => {
    const taxonomy = taxonomyByPostId.get(row.post_id) || new Map();
    const locations = locationsByPostId.get(row.post_id) || [];
    const taxonomyObject = Object.fromEntries(taxonomy.entries());
    return {
      postId: row.post_id,
      formId: row.form_id == null ? null : Number(row.form_id),
      title: row.title || row.org_name || row.post_id,
      description: row.description || '',
      tagLine: row.tag_line || '',
      org: row.org_name || '',
      goals: taxonomy.get('goal') || [],
      categories: taxonomy.get('category') || [],
      tags: taxonomy.get('tag') || [],
      seekingResources: taxonomy.get('seeking_resources') || taxonomy.get('seeking_resource') || [],
      providingResources: taxonomy.get('providing_resources') || taxonomy.get('providing_resource') || [],
      taxonomy: taxonomyObject,
      searchText: row.search_text || '',
      postDate: row.post_date ? new Date(row.post_date).toISOString() : null,
      row: normalizeRowFallback(row.row_fallback),
      locations,
      orgWebsite: row.org_website || '',
      supportingSites: row.supporting_sites || '',
      video: row.video || '',
      video2: row.video_2 || '',
      projectStartDate: row.project_start_date || '',
      sourceFile: row.source_file || '',
      slug: row.slug || '',
      status: row.status || '',
      ...(includeRaw ? { rawPayload: rawByPostId.get(row.post_id) || null } : {}),
    };
  });
}

const cleanText = (value) => String(value ?? '').trim();

const englishRegionNames = new Intl.DisplayNames(['en'], { type: 'region' });

// Prefer the English name for an ISO code so stored names in other languages don't leak into the UI.
function englishCountryName(code, fallback) {
  if (!/^[A-Z]{2}$/.test(code)) return fallback;
  try {
    const name = englishRegionNames.of(code);
    return name && name !== code && name !== 'Unknown Region' ? name : fallback;
  } catch {
    return fallback;
  }
}

export function aggregateCountries(rows) {
  const byKey = new Map();

  // Resolve country names to codes so name-only rows merge with coded rows for the same country.
  const codeByName = new Map();
  for (const row of rows) {
    const name = cleanText(row.country).toLowerCase();
    const code = cleanText(row.country_code).toUpperCase();
    if (name && code && !codeByName.has(name)) codeByName.set(name, code);
  }

  for (const row of rows) {
    if (isPlaceholderLocation(row.latitude, row.longitude)) continue;

    const name = cleanText(row.country);
    const code = cleanText(row.country_code).toUpperCase() || codeByName.get(name.toLowerCase()) || '';
    if (!name && !code) continue;

    const key = code || name.toLowerCase();
    const entry = byKey.get(key) || {
      country: code ? englishCountryName(code, name || code) : name,
      countryCode: code || undefined,
      projectIds: new Set(),
      locationCount: 0,
    };
    if (!entry.country && name) entry.country = name;
    entry.projectIds.add(row.post_id);
    entry.locationCount += 1;
    byKey.set(key, entry);
  }

  return Array.from(byKey.values())
    .map((entry) => ({
      country: entry.country,
      countryCode: entry.countryCode,
      projectCount: entry.projectIds.size,
      locationCount: entry.locationCount,
    }))
    .sort((a, b) => b.projectCount - a.projectCount || a.country.localeCompare(b.country));
}

export async function listCountries() {
  const pool = getPool();
  const result = await pool.query(
    `SELECT post_id, latitude, longitude, country, country_code
       FROM project_locations
      WHERE COALESCE(TRIM(country), '') <> '' OR COALESCE(TRIM(country_code), '') <> ''`
  );
  return aggregateCountries(result.rows);
}

export async function listLocations(options = {}) {
  const pool = getPool();
  const postIds = parsePostIds(options.postIds);
  const limit = parseLimit(options.limit, 1000);
  const conditions = [];
  const params = [];

  const addTextFilter = (column, value) => {
    if (value == null || String(value).trim() === '') return;
    params.push(`%${String(value).trim()}%`);
    conditions.push(`${column} ILIKE $${params.length}`);
  };

  if (postIds.length > 0) {
    params.push(postIds);
    conditions.push(`post_id = ANY($${params.length}::text[])`);
  }

  addTextFilter('city', options.city);
  addTextFilter('state', options.state);
  addTextFilter('country', options.country);

  params.push(limit);
  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT post_id, location_index, latitude, longitude, city, state, country, country_code, display_name
       FROM project_locations
       ${whereClause}
       ORDER BY post_id ASC, location_index ASC
       LIMIT $${params.length}`,
    params
  );

  return result.rows
    .filter((row) => !isPlaceholderLocation(row.latitude, row.longitude))
    .map(mapLocationRow);
}
