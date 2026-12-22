// src/components/MapView.tsx
import 'maplibre-gl/dist/maplibre-gl.css';
import './MapView.css';
import * as maplibregl from 'maplibre-gl';
import Papa from 'papaparse';
import sdgProjectsCsvUrl from '../data/SDG_projects.csv?url';
import unCivicCsvUrl from '../data/un_civic_2024.csv?url';
import locationsCsvUrl from '../data/locations.csv?url';
import projectCategoriesCsvUrl from '../data/project_categories.csv?url';
import React, { useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import { fetchCompatibleProjectsFromApi, fetchCountriesFromApi, isProjectApiEnabled } from '../utils/projectApi';

// New: configuration interface for MapView so the same component can be reused for multiple pages
export type MapViewConfig = {
  sdgProjectsCsvUrl?: string;
  unCivicCsvUrl?: string;
  projectCategoriesCsvUrl?: string;
  locationsCsvUrl?: string;
  showGoals?: boolean; // default true
  showResourceFilters?: boolean;
  pageTitle?: string;
  // small label overrides (optional)
  goalsOpenLabel?: string;
  goalsCloseLabel?: string;
  resourceFiltersOpenLabel?: string;
  resourceFiltersCloseLabel?: string;
  clearLabel?: string;
  allowedFormIds?: number[];
  // any other label/terminology overrides can be added here
};

type CsvRow = Record<string, string>;

type ProjectLocation = {
  id: string;
  postId: string;
  position: [number, number];
  city?: string;
  state?: string;
  country?: string;
  country_code?: string;
  display_name?: string;
};

type Project = {
  postId: string;
  formId?: number;
  title: string;
  description: string;
  tagLine: string;
  org: string;
  goals: string[];
  categories: string[];
  seekingResources: string[];
  providingResources: string[];
  searchText: string;
  postDate: Date | null;
  row: CsvRow;
  locations: ProjectLocation[];
  // Add new fields
  orgWebsite?: string;
  supportingSites?: string;
  video?: string;
  video2?: string;
  projectStartDate?: string;
};

type ProjectMarker = {
  project: Project;
  location: ProjectLocation;
};

type MarkerIdentity = {
  postId: string;
  locationId: string;
};

type MarkerChooserState = {
  x: number;
  y: number;
  markers: ProjectMarker[];
};

const markerIdentityKey = ({ postId, locationId }: MarkerIdentity): string => `${postId}::${locationId}`;
// Names made only of Latin letters, digits and punctuation (no Arabic, Cyrillic, etc.).
const LATIN_NAME_PATTERN = /^[\p{Script=Latin}\p{Script=Common}\p{Mark}]+$/u;
const regionDisplayNames =
  typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'region' }) : null;
const englishRegionName = (code: string): string | undefined => {
  try {
    const name = regionDisplayNames?.of(code);
    return name && name !== code ? name : undefined;
  } catch {
    return undefined;
  }
};
const markerLocationIdentity = (location: ProjectLocation): string =>
  String(location.id || `${location.position[0]}:${location.position[1]}`);
const markerIdentityFromMarker = (marker: ProjectMarker): MarkerIdentity => ({
  postId: marker.project.postId,
  locationId: markerLocationIdentity(marker.location),
});
const dedupeMarkers = (markers: ProjectMarker[]): ProjectMarker[] => {
  const unique = new Map<string, ProjectMarker>();
  markers.forEach((marker) => {
    unique.set(markerIdentityKey(markerIdentityFromMarker(marker)), marker);
  });
  return Array.from(unique.values());
};

const normalize = (s: string) =>
  String(s || '')
    .replace(/\u00A0/g, ' ')
    .replace(/^\uFEFF/, '')
    .trim()
    .replace(/^"+|"+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();

const goalSort = (a: string, b: string) => {
  const num = (s: string) => {
    const m = String(s).match(/(\d{1,2})/);
    return m ? Number(m[1]) : Number.POSITIVE_INFINITY;
  };
  const na = num(a), nb = num(b);
  if (na !== nb) return na - nb;
  return String(a).localeCompare(String(b));
};

const parseGoals = (raw: string | undefined): string[] => {
  if (!raw) return [];
  const s = String(raw).replace(/\r?\n/g, ' ').trim();
  if (!s) return [];

  // First try to match long-form goals (Goal X: Full description)
  const longMatches = Array.from(s.matchAll(/(Goal\s*\d+\s*:\s*[^;|]+?)(?=Goal\s*\d+|$)/gi))
    .map(m => m[1].trim().replace(/[,;|]+$/, '')); // Strip trailing punctuation
  return Array.from(new Set(longMatches));
};

const tryParseDate = (s?: string | null): Date | null => {
  if (!s) return null;
  const t = String(s).trim();
  if (!t) return null;
  const d1 = new Date(t);
  if (!isNaN(d1.getTime())) return d1;
  try {
    const d2 = new Date(t.replace(' ', 'T') + 'Z');
    if (!isNaN(d2.getTime())) return d2;
  } catch { /* ignore */ }
  return null;
};

const formatStartDate = (value?: string): string => {
  const raw = String(value ?? '').trim();
  if (!raw) return '';

  // Preserve the calendar date from ISO-style values without timezone conversion.
  const datePart = raw.match(/^(\d{4}-\d{2}-\d{2})/)?.[1];
  if (datePart) return datePart;

  // Fallback for other date formats.
  const parsed = new Date(raw);
  if (Number.isNaN(parsed.getTime())) return raw;

  const year = parsed.getFullYear();
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');

  return `${year}-${month}-${day}`;
};

const parseNum = (v?: string): number | undefined => {
  if (v == null) return undefined;
  const s = String(v).trim();
  if (s === '') return undefined;
  const n = Number(s.replace(',', '.'));
  return Number.isFinite(n) ? n : undefined;
};

const toHttpUrl = (raw?: string): string | null => {
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const candidate = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
};

const isAllowedVideoEmbedHost = (url: string): boolean => {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'youtu.be'
      || host === 'youtube.com'
      || host.endsWith('.youtube.com')
      || host === 'vimeo.com'
      || host.endsWith('.vimeo.com');
  } catch {
    return false;
  }
};

const makeFieldGetter = (row: CsvRow, headerNormToOrig: Map<string, string[]>) =>
  (candidates: string[]): string => {
    for (const c of candidates) {
      const origs = headerNormToOrig.get(c) || [];
      for (const orig of origs) {
        if (orig != null && row[orig] != null && String(row[orig]).trim() !== '') {
          return String(row[orig]);
        }
      }
    }
    return '';
  };

const parseTaxonomyList = (raw: string | undefined): string[] => {
  if (!raw) return [];
  const seen = new Set<string>();
  const values: string[] = [];
  String(raw)
    .split(/[\n|;,]+/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .forEach((entry) => {
      const normalizedEntry = entry.toLowerCase();
      if (seen.has(normalizedEntry)) return;
      seen.add(normalizedEntry);
      values.push(entry);
    });
  return values;
};

const derivePlace = (l?: { city?: string; state?: string; display_name?: string; country?: string }): string | undefined =>
  l ? (l.city || l.state || l.display_name || l.country || undefined) : undefined;

const isPlaceholderLocation = (
  lat: number | null | undefined,
  lon: number | null | undefined
): boolean => {
  if (lat == null || lon == null) return false;

  const latitude = Number(lat);
  const longitude = Number(lon);
  
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  
  const placeholderLatitude = 50.112313451247;
  const placeholderLongitude = -116.71875;
  const tolerance = 1e-9;
  
  return (
    Math.abs(latitude - placeholderLatitude) < tolerance &&
    Math.abs(longitude - placeholderLongitude) < tolerance
  );
};

export default function MapView({ config }: { config?: MapViewConfig }): JSX.Element {
  const sdgUrl = config?.sdgProjectsCsvUrl ?? sdgProjectsCsvUrl;
  const unCivicUrl = config?.unCivicCsvUrl ?? unCivicCsvUrl;
  const categoriesUrl = config?.projectCategoriesCsvUrl ?? projectCategoriesCsvUrl;
  const locUrl = config?.locationsCsvUrl ?? locationsCsvUrl;
  const allowedFormIds = config?.allowedFormIds;
  const allowedFormIdsKey = Array.isArray(allowedFormIds) ? allowedFormIds.join(',') : '';

  const mapContainerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);

  const [projects, setProjects] = useState<Map<string, Project>>(new Map());
  const [dbCountryTotal, setDbCountryTotal] = useState<number | null>(null);
  useEffect(() => {
    let cancelled = false;
    fetchCountriesFromApi()
      .then((result) => { if (!cancelled && result.configured) setDbCountryTotal(result.countries.length); })
      .catch(() => { /* leave total unset; the countries list shows the error */ });
    return () => { cancelled = true; };
  }, []);
  const projectsRef = useRef<Map<string, Project>>(projects);
  useEffect(() => { projectsRef.current = projects; }, [projects]);

  const [selected, setSelected] = useState<Project | null>(null);
  const [selectedLocation, setSelectedLocation] = useState<ProjectLocation | null>(null);
  const [hoverInfo, setHoverInfo] = useState<{ x: number; y: number; text: string } | null>(null);
  const [mobileTappedMarker, setMobileTappedMarker] = useState<ProjectMarker | null>(null);
  const [markerChooser, setMarkerChooser] = useState<MarkerChooserState | null>(null);
  const [markerChooserPosition, setMarkerChooserPosition] = useState<{ left: number; top: number } | null>(null);
  const markerChooserRef = useRef<HTMLDivElement | null>(null);
  const mobileTappedMarkerRef = useRef<ProjectMarker | null>(mobileTappedMarker);
  useEffect(() => { mobileTappedMarkerRef.current = mobileTappedMarker; }, [mobileTappedMarker]);
  const [isMobileViewport, setIsMobileViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
    return window.matchMedia('(max-width: 600px)').matches;
  });
  const isMobileViewportRef = useRef<boolean>(isMobileViewport);
  useEffect(() => { isMobileViewportRef.current = isMobileViewport; }, [isMobileViewport]);
  const skipNextMapBackgroundDismissRef = useRef<boolean>(false);
  const mapInteractionsBoundRef = useRef<boolean>(false);
  const mapBackgroundClickHandlerRef = useRef<((e: any) => void) | null>(null);

  const [uniqueGoals, setUniqueGoals] = useState<string[]>([]);
  const [activeGoals, setActiveGoals] = useState<string[]>([]);
  const [filterMinimized, setFilterMinimized] = useState<boolean>(true); // used as collapsed/expanded for goals
  const [uniqueSeekingResources, setUniqueSeekingResources] = useState<string[]>([]);
  const [activeSeekingResources, setActiveSeekingResources] = useState<string[]>([]);
  const [uniqueProvidingResources, setUniqueProvidingResources] = useState<string[]>([]);
  const [activeProvidingResources, setActiveProvidingResources] = useState<string[]>([]);
  const [resourceFilterMinimized, setResourceFilterMinimized] = useState<boolean>(true);

  const goalsDropdownRef = useRef<HTMLDivElement | null>(null);
  const resourceFilterDropdownRef = useRef<HTMLDivElement | null>(null);

  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedQuery, setDebouncedQuery] = useState<string>('');

  const [locationInput, setLocationInput] = useState<string>('');
  const [selectedLocationFilters, setSelectedLocationFilters] = useState<
    { label: string; city?: string; state?: string; country?: string; countryCode?: string }[]
  >([]);

  const normLabel = (s: string) => String(s || '').trim().toLowerCase();

  const [sidebarMinimized, setSidebarMinimized] = useState<boolean>(true);

  const [uniqueCities, setUniqueCities] = useState<string[]>([]);
  const [activeCity, setActiveCity] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(max-width: 600px)');
    const onChange = (event: MediaQueryListEvent) => {
      setIsMobileViewport(event.matches);
    };
    setIsMobileViewport(mq.matches);
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', onChange);
      return () => mq.removeEventListener('change', onChange);
    }
    mq.addListener(onChange);
    return () => mq.removeListener(onChange);
  }, []);

  useEffect(() => {
    if (!isMobileViewport) {
      setMobileTappedMarker(null);
    }
  }, [isMobileViewport]);

  useLayoutEffect(() => {
    if (!markerChooser) {
      setMarkerChooserPosition(null);
      return;
    }

    const chooserEl = markerChooserRef.current;
    const mapContainerEl = mapContainerRef.current;
    if (!chooserEl || !mapContainerEl) return;

    const clickOffset = 12;
    const edgePadding = 8;
    const chooserRect = chooserEl.getBoundingClientRect();
    const mapRect = mapContainerEl.getBoundingClientRect();
    const panelWidth = chooserRect.width;
    const panelHeight = chooserRect.height;

    let left = markerChooser.x + clickOffset;
    let top = markerChooser.y + clickOffset;

    const mapMinLeft = edgePadding;
    const mapMinTop = edgePadding;
    const mapMaxLeft = mapRect.width - panelWidth - edgePadding;
    const mapMaxTop = mapRect.height - panelHeight - edgePadding;

    if (left > mapMaxLeft) {
      left = markerChooser.x - panelWidth - clickOffset;
    }
    if (top > mapMaxTop) {
      top = markerChooser.y - panelHeight - clickOffset;
    }

    let minLeft = mapMinLeft;
    let maxLeft = mapMaxLeft;
    let minTop = mapMinTop;
    let maxTop = mapMaxTop;

    if (isMobileViewport) {
      const viewportWidth = window.visualViewport?.width ?? window.innerWidth;
      const viewportHeight = window.visualViewport?.height ?? window.innerHeight;
      minLeft = Math.max(minLeft, edgePadding - mapRect.left);
      maxLeft = Math.min(maxLeft, viewportWidth - mapRect.left - panelWidth - edgePadding);
      minTop = Math.max(minTop, edgePadding - mapRect.top);
      maxTop = Math.min(maxTop, viewportHeight - mapRect.top - panelHeight - edgePadding);
    }

    if (maxLeft < minLeft) {
      maxLeft = minLeft;
    }
    if (maxTop < minTop) {
      maxTop = minTop;
    }

    left = Math.min(Math.max(left, minLeft), maxLeft);
    top = Math.min(Math.max(top, minTop), maxTop);

    setMarkerChooserPosition((prev) => (
      prev && prev.left === left && prev.top === top ? prev : { left, top }
    ));
  }, [isMobileViewport, markerChooser]);

  const parseCsv = (url: string) => new Promise<{ rows: CsvRow[]; headers: string[] }>((resolve, reject) => {
    Papa.parse<CsvRow>(url, {
      download: true,
      header: true,
      skipEmptyLines: true,
      complete: (results) => {
        const rows = results.data as CsvRow[];
        const headers = results.meta.fields || (rows.length ? Object.keys(rows[0]) : []);
        resolve({ rows, headers });
      },
      error: (err) => reject(err),
    });
  });

  const applyLoadedProjects = (loadedProjects: Project[]) => {
    const byPostId = new Map<string, Project>();
    loadedProjects.forEach((project) => {
      byPostId.set(project.postId, {
        ...project,
        goals: Array.isArray(project.goals) ? project.goals : [],
        categories: Array.isArray(project.categories) ? project.categories : [],
        seekingResources: Array.isArray(project.seekingResources) ? project.seekingResources : [],
        providingResources: Array.isArray(project.providingResources) ? project.providingResources : [],
      });
    });

    const allGoals = new Set<string>();
    const allCities = new Set<string>();
    const allSeekingResources = new Set<string>();
    const allProvidingResources = new Set<string>();

    byPostId.forEach((project) => {
      project.goals.forEach((goal) => allGoals.add(goal));
      project.seekingResources.forEach((resource) => allSeekingResources.add(resource));
      project.providingResources.forEach((resource) => allProvidingResources.add(resource));
      project.locations.forEach((location) => {
        if (location.city) allCities.add(location.city);
      });
    });

    setUniqueGoals(Array.from(allGoals).sort(goalSort));
    setUniqueSeekingResources(Array.from(allSeekingResources).sort((a, b) => a.localeCompare(b)));
    setUniqueProvidingResources(Array.from(allProvidingResources).sort((a, b) => a.localeCompare(b)));
    setUniqueCities(Array.from(allCities).sort((a, b) => a.localeCompare(b)));
    setProjects(byPostId);
  };

  useEffect(() => {
    // load SDG, UN civic, and project categories CSVs (allow overrides via config)
    const parseTimeout = setTimeout(() => {
      const loadFromCsv = () => Promise.all([parseCsv(sdgUrl), parseCsv(unCivicUrl), parseCsv(categoriesUrl)])
        .then(([a, b, c]) => {
          const rows = [...a.rows, ...b.rows];
          const allHeaders = Array.from(new Set([...(a.headers || []), ...(b.headers || [])]));

          const headerNormToOrig = new Map<string, string[]>();
          for (const h of allHeaders) {
            const n = normalize(h);
            const cur = headerNormToOrig.get(n) || [];
            cur.push(h);
            headerNormToOrig.set(n, cur);
          }

          const sdgHeaders = allHeaders.filter(h => {
            const n = normalize(h);
            return n.includes('sustainable development goal') || n.includes('sdg');
          });
          const seekingResourceHeaders = allHeaders.filter((h) => normalize(h).includes('seeking resources'));
          const providingResourceHeaders = allHeaders.filter((h) => normalize(h).includes('providing resources'));
          const categoryHeaders = (c.headers || []).filter((h) => {
            const n = normalize(h);
            return n === 'categories' || n === 'category';
          });
          const categorySeekingResourceHeaders = (c.headers || []).filter((h) => normalize(h).includes('seeking resources'));
          const categoryProvidingResourceHeaders = (c.headers || []).filter((h) => normalize(h).includes('providing resources'));

          const byPostId = new Map<string, Project>();
          const missingPostId: number[] = [];
          const duplicatePostId = new Set<string>();

          rows.forEach((r, rowIndex) => {
            const getField = makeFieldGetter(r, headerNormToOrig);

            const postId = getField(['post id', 'postid']) || String(r['Post ID'] ?? r['post_id'] ?? '').trim();
            if (!postId) { missingPostId.push(rowIndex); return; }
            if (byPostId.has(postId)) { duplicatePostId.add(postId); return; }

            const title = getField(['project', 'project name', 'title', 'project title', 'name']) || getField(['organization name', 'organization']) || postId;
            const description = getField(['description', 'unstructured description', 'summary', 'abstract']);
            const tagLine = getField(['project tag line', 'tagline', 'tag line']);
            const org = getField(['organization name', 'organization', 'partner']);

            let goals: string[] = [];
            for (const h of sdgHeaders) {
              const raw = r[h];
              if (raw && String(raw).trim() !== '') goals.push(...parseGoals(raw));
            }
            goals = Array.from(new Set(goals));
            const seekingResources = Array.from(new Set(
              seekingResourceHeaders.flatMap((h) => parseTaxonomyList(r[h]))
            ));
            const providingResources = Array.from(new Set(
              providingResourceHeaders.flatMap((h) => parseTaxonomyList(r[h]))
            ));

            const dateStr = getField(['post date (utc)', 'post date', 'created (utc)', 'created', 'date']);
            const postDate = dateStr ? tryParseDate(dateStr) : null;

            const searchText = [postId, title, description, tagLine, org, Object.values(r).join(' ')]
              .filter(Boolean)
              .join(' ')
              .toLowerCase();

            const projectStartDate = getField(['project start date']);

            byPostId.set(postId, {
              postId,
              title,
              description,
              tagLine,
              org,
              goals,
              categories: [],
              seekingResources,
              providingResources,
              searchText,
              postDate,
              // Add new fields
              orgWebsite: getField(['organization website']),
              supportingSites: getField(['supporting sites']),
              video: getField(['video']),
              video2: getField(['video 2']),
              projectStartDate,
              row: r,
              locations: []
            });
          });

          // Attach categories from project_categories.csv (c.rows)
          const catRows = c.rows || [];
          const orphanCatRows: number[] = [];
          catRows.forEach((cr, idx) => {
            const postId = String(cr['Post ID'] ?? cr['post_id'] ?? cr['postId'] ?? cr['postid'] ?? '').trim();
            if (!postId) { orphanCatRows.push(idx); return; }
            const project = byPostId.get(postId);
            if (!project) { orphanCatRows.push(idx); return; }
            const rawCategoryParts = categoryHeaders.flatMap((header) => parseTaxonomyList(cr[header]));
            if (rawCategoryParts.length > 0) {
              const existing = new Set(project.categories.map(x => x.toLowerCase()));
              for (const p of rawCategoryParts) {
                if (!existing.has(p.toLowerCase())) {
                  project.categories.push(p);
                  existing.add(p.toLowerCase());
                }
              }
            }
            const seekingResourceParts = categorySeekingResourceHeaders.flatMap((header) => parseTaxonomyList(cr[header]));
            if (seekingResourceParts.length > 0) {
              const existing = new Set(project.seekingResources.map((value) => value.toLowerCase()));
              for (const part of seekingResourceParts) {
                if (!existing.has(part.toLowerCase())) {
                  project.seekingResources.push(part);
                  existing.add(part.toLowerCase());
                }
              }
            }
            const providingResourceParts = categoryProvidingResourceHeaders.flatMap((header) => parseTaxonomyList(cr[header]));
            if (providingResourceParts.length > 0) {
              const existing = new Set(project.providingResources.map((value) => value.toLowerCase()));
              for (const part of providingResourceParts) {
                if (!existing.has(part.toLowerCase())) {
                  project.providingResources.push(part);
                  existing.add(part.toLowerCase());
                }
              }
            }
            // also add categories to searchText
            if (project.categories.length > 0) {
              project.searchText = [project.searchText, project.categories.join(' ')].filter(Boolean).join(' ').toLowerCase();
            }
          });

          console.group('SDG_projects.csv + un_civic_2024.csv + project_categories.csv → projects');
          console.log(`parsed rows: ${rows.length}`);
          console.log(`projects: ${byPostId.size}`);
          if (missingPostId.length) console.warn(`rows with no Post ID (skipped): ${missingPostId.length}`, missingPostId);
          if (duplicatePostId.size) console.warn(`duplicate Post IDs (kept first row): ${duplicatePostId.size}`, Array.from(duplicatePostId));
          if (orphanCatRows.length) console.warn(`category rows with no matching project post_id: ${orphanCatRows.length}`, orphanCatRows);
          console.groupEnd();

          // attach locations
          console.log('MapView: loading locations from', locUrl);
          Papa.parse<CsvRow>(locUrl, {
            download: true,
            header: true,
            skipEmptyLines: true,
            complete: (locResults) => {
              const locRows = (locResults.data || []) as CsvRow[];
              const orphanRows: number[] = [];
              const badCoordRows: number[] = [];

              locRows.forEach((lr, idx) => {
                const postId = String(lr['post_id'] ?? lr['Post ID'] ?? lr['PostID'] ?? '').trim();
                const project = postId ? byPostId.get(postId) : undefined;
                if (!project) { orphanRows.push(idx); return; }

                const lat = parseNum(lr['lat'] ?? lr['latitude'] ?? lr['Latitude']);
                const lon = parseNum(lr['lon'] ?? lr['longitude'] ?? lr['Longitude']);
                if (lat == null || lon == null) { badCoordRows.push(idx); return; }

                if (isPlaceholderLocation(lat, lon)) {
                  console.warn('Skipping placeholder location row', {
                    rowIndex: idx,
                    postId,
                    lat,
                    lon,
                  });
                  return;
                }

                project.locations.push({
                  id: `${postId}::${project.locations.length}`,
                  postId,
                  position: [lon, lat],
                  city: (lr['city'] ?? '').toString().trim() || undefined,
                  state: (lr['state'] ?? '').toString().trim() || undefined,
                  country: (lr['country'] ?? '').toString().trim() || undefined,
                  country_code: (lr['country_code'] ?? '').toString().toUpperCase() || undefined,
                  display_name: (lr['display_name'] ?? '').toString().trim() || undefined,
                });
              });

              byPostId.forEach((project) => {
                const locationText = project.locations
                  .flatMap((location) => [
                    location.city,
                    location.state,
                    location.country,
                    location.country_code,
                    location.display_name,
                  ])
                  .filter(Boolean)
                  .join(' ');

                project.searchText = [
                  project.searchText,
                  locationText,
                ]
                  .filter(Boolean)
                  .join(' ')
                  .toLowerCase();
              });

              console.group('locations.csv → attached to projects');
              console.log(`parsed rows: ${locRows.length}`);
              if (orphanRows.length) console.warn(`rows with a post_id not found in projects CSVs: ${orphanRows.length}`, orphanRows);
              if (badCoordRows.length) console.warn(`rows with non-numeric coordinates: ${badCoordRows.length}`, badCoordRows);
              console.groupEnd();

              applyLoadedProjects(Array.from(byPostId.values()));
            },
            error: (err) => {
              console.warn('Could not load locations.csv — projects will have no locations', err);
              applyLoadedProjects(Array.from(byPostId.values()));
            }
          });
        })
        .catch(err => {
          console.error('Error loading project CSVs', err);
        });

      if (isProjectApiEnabled()) {
        fetchCompatibleProjectsFromApi()
          .then((apiProjects) => {
            if (apiProjects !== null) {
              const visibleApiProjects = Array.isArray(allowedFormIds)
                ? apiProjects.filter((project) => (
                    typeof project.formId === 'number' && allowedFormIds.includes(project.formId)
                  ))
                : apiProjects;
              console.log(`MapView: loaded ${apiProjects.length} project(s) from /api/projects (${visibleApiProjects.length} visible on this route)`);
              applyLoadedProjects(visibleApiProjects as Project[]);
              return;
            }
            console.warn('MapView: DB API unavailable, falling back to CSV data');
            loadFromCsv();
          })
          .catch((err) => {
            console.warn('MapView: failed to load DB API, falling back to CSV data', err);
            loadFromCsv();
          });
        return;
      }

      loadFromCsv();
    }, 500);

    return () => clearTimeout(parseTimeout);
  }, [allowedFormIds, allowedFormIdsKey, categoriesUrl, locUrl, sdgUrl, unCivicUrl]);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedQuery(searchQuery.trim().toLowerCase()), 300);
    return () => clearTimeout(t);
  }, [searchQuery]);

  // Country name variants sharing an ISO code are treated as the same country.
  const countryCodeByName = useMemo(() => {
    const map = new Map<string, string>();
    projects.forEach(p => p.locations.forEach(l => {
      const name = l.country?.trim().toLowerCase();
      const code = l.country_code?.trim().toUpperCase();
      if (name && code && !map.has(name)) map.set(name, code);
    }));
    return map;
  }, [projects]);

  const countryNameByCode = useMemo(() => {
    const latinNameByCode = new Map<string, string>();
    const anyNameByCode = new Map<string, string>();
    projects.forEach(p => p.locations.forEach(l => {
      const name = l.country?.trim();
      const code = l.country_code?.trim().toUpperCase();
      if (!name || !code) return;
      if (!anyNameByCode.has(code)) anyNameByCode.set(code, name);
      if (!latinNameByCode.has(code) && LATIN_NAME_PATTERN.test(name)) latinNameByCode.set(code, name);
    }));
    const map = new Map<string, string>();
    anyNameByCode.forEach((fallback, code) => {
      map.set(code, latinNameByCode.get(code) ?? englishRegionName(code) ?? fallback);
    });
    return map;
  }, [projects]);

  const resolveCountryCode = (name?: string, code?: string): string =>
    code?.trim().toUpperCase() || countryCodeByName.get(name?.trim().toLowerCase() ?? '') || '';

  const matchesLocationFilter = (
    l: ProjectLocation,
    f: { city?: string; state?: string; country?: string; countryCode?: string }
  ): boolean => {
    const afCity = f.city?.toLowerCase();
    const afState = f.state?.toLowerCase();
    const afCountry = f.country?.toLowerCase();

    const lc = (l.city || '').toLowerCase();
    const ls = (l.state || '').toLowerCase();
    const lco = (l.country || '').toLowerCase();

    if (afCity && afCity !== lc) return false;
    if (afState && afState !== ls) return false;
    if (f.countryCode) {
      const locationCode = resolveCountryCode(l.country, l.country_code);
      if (locationCode) return locationCode === f.countryCode;
    }
    if (afCountry && afCountry !== lco) return false;
    return true;
  };

  // Build location suggestions including multiple granularities and prioritized
  const uniqueLocationOptions = useMemo(() => {
    const seen = new Set<string>();
    type Opt = { label: string; city?: string; state?: string; country?: string; countryCode?: string; rank: number };
    const out: Opt[] = [];

    const addLabel = (
      lbl: string,
      city?: string,
      state?: string,
      country?: string,
      rank = 10,
      countryCode?: string
    ) => {
      if (!lbl) return;
      const n = normLabel(lbl);
      if (!n) return;
      if (!seen.has(n)) {
        seen.add(n);
        out.push({ label: lbl, city, state, country, countryCode, rank });
      }
    };

    projects.forEach((p) => {
      for (const loc of p.locations) {
        const city = loc.city?.trim();
        const state = loc.state?.trim();
        const rawCountry = loc.country?.trim();
        const countryCode = resolveCountryCode(rawCountry, loc.country_code) || undefined;
        // Suggest the full name for the code so variant spellings share one option.
        const country = (countryCode && countryNameByCode.get(countryCode)) || rawCountry;

        // rank: lower = broader first
        // country-only -> rank 0
        // state+country -> rank 1
        // city+country -> rank 2
        // city+state+country -> rank 3
        // display_name / coords -> rank 4

        if (country) addLabel(`${country}`, undefined, undefined, country, 0, countryCode);
        if (state && country) addLabel(`${state}, ${country}`, undefined, state, country, 1, countryCode);
        if (city && country) addLabel(`${city}, ${country}`, city, undefined, country, 2, countryCode);
        if (city && state && country) addLabel(`${city}, ${state}, ${country}`, city, state, country, 3, countryCode);

        if (!city && !state && !country && loc.display_name) addLabel(loc.display_name, undefined, undefined, undefined, 4);
        if (!city && !state && !country && !loc.display_name) addLabel(`${loc.position[1]}, ${loc.position[0]}`, undefined, undefined, undefined, 4);
      }
    });

    out.sort((a, b) => {
      if (a.rank !== b.rank) return a.rank - b.rank;
      return String(a.label).localeCompare(String(b.label));
    });

    return out.map(o => ({ label: o.label, city: o.city, state: o.state, country: o.country, countryCode: o.countryCode }));
  }, [projects, countryCodeByName, countryNameByCode]);

  const findMatchingLocationOption = (value: string) => {
    const normalizedInput = normLabel(value);
    // Try exact match first.
    const exactMatch = uniqueLocationOptions.find(
      o => normLabel(o.label) === normalizedInput
    );
    if (exactMatch) return exactMatch;
  
    // Otherwise use the first partial match.
    return uniqueLocationOptions.find(o =>
      normLabel(o.label).includes(normalizedInput)
    );
  };

  const addSelectedLocation = (value: string) => {
    const match = uniqueLocationOptions.find(o => normLabel(o.label) === normLabel(value));
    if (!match) return;
    if (selectedLocationFilters.some(f => normLabel(f.label) === normLabel(match.label))) {
      setLocationInput('');
      return;
    }
    setSelectedLocationFilters(prev => [...prev, match]);
    setLocationInput('');
  };

  const removeSelectedLocation = (label: string) => {
    setSelectedLocationFilters(prev => prev.filter(f => normLabel(f.label) !== normLabel(label)));
  };

  const filteredProjects = useMemo(() => {
    const goalFilterActive = (config?.showGoals ?? true) && activeGoals.length > 0;
    const seekingResourceFilterActive = (config?.showResourceFilters ?? false) && activeSeekingResources.length > 0;
    const providingResourceFilterActive = (config?.showResourceFilters ?? false) && activeProvidingResources.length > 0;
    const q = debouncedQuery.trim();
    const terms = q ? q.split(/\s+/).filter(Boolean) : [];

    return Array.from(projects.values()).filter((p) => {
      const locationText = p.locations
        .flatMap((location) => [
          location.city,
          location.state,
          location.country,
          location.country_code,
          location.display_name,
        ])
        .filter(Boolean)
        .join(' ')
        .toLowerCase();
      
      const searchableText = [p.searchText, locationText]
        .filter(Boolean)
        .join(' ')
        .toLowerCase();

      if (goalFilterActive && !p.goals.some(g => activeGoals.includes(g))) return false;
      if (seekingResourceFilterActive && !p.seekingResources.some((resource) => activeSeekingResources.includes(resource))) return false;
      if (providingResourceFilterActive && !p.providingResources.some((resource) => activeProvidingResources.includes(resource))) return false;

      if (selectedLocationFilters.length > 0) {
        const hasMatch = p.locations.some(l =>
          selectedLocationFilters.some(f => matchesLocationFilter(l, f))
        );
        if (!hasMatch) return false;
      }

      if (activeCity && !p.locations.some(l => l.city?.toLowerCase() === activeCity.toLowerCase())) return false;

      if (terms.length > 0 && !terms.every(term => searchableText.includes(term))) return false;
      return true;
    });
  }, [
    projects,
    activeGoals,
    activeSeekingResources,
    activeProvidingResources,
    debouncedQuery,
    activeCity,
    selectedLocationFilters,
    countryCodeByName,    config?.showGoals,
    config?.showResourceFilters,
  ]);

  const filteredMarkers = useMemo((): ProjectMarker[] => {
    return filteredProjects.flatMap((project) => {
      let locs = project.locations;

      // Filter locations based on active city
      if (activeCity) {
        locs = locs.filter(l => l.city?.toLowerCase() === activeCity.toLowerCase());
      }

      // Filter locations based on selected location filters
      if (selectedLocationFilters.length > 0) {
        locs = locs.filter(l => selectedLocationFilters.some(f => matchesLocationFilter(l, f)));
      }

      return locs.map((location) => ({ project, location }));
    });
  }, [filteredProjects, activeCity, selectedLocationFilters, countryCodeByName]);

  // keep a ref with the latest markers so applyGeojson never reads a stale closure
  const filteredMarkersRef = useRef<ProjectMarker[]>(filteredMarkers);
  useEffect(() => { filteredMarkersRef.current = filteredMarkers; }, [filteredMarkers]);

  const openProjectDetails = (project: Project, location: ProjectLocation | null) => {
    setSelected(project);
    setSelectedLocation(location);
    setMobileTappedMarker(null);
    setMarkerChooser(null);
    setHoverInfo(null);
  };

  const openMarkerDetails = (marker: ProjectMarker) => {
    openProjectDetails(marker.project, marker.location);
  };

  const markerChooserLabel = (marker: ProjectMarker): string => {
    const title = marker.project.title || marker.project.org || 'Project';
    return title;
  };

  const applyGeojson = () => {
    const map = mapRef.current;
    if (!map) return;
    const filtered = filteredMarkersRef.current;

    const srcId = 'projects-source';
    const layerId = 'projects-layer';

    const geojson = {
      type: 'FeatureCollection' as const,
      features: filtered.map(({ project, location }) => ({
        type: 'Feature' as const,
        id: location.id,
        properties: { postId: project.postId, locationId: location.id },
        geometry: { type: 'Point' as const, coordinates: location.position }
      }))
    };

    try {
      try { map.resize(); } catch { /* ignore */ }
      try { console.debug('MapView: applyGeojson — filteredMarkers:', filtered.length); } catch { /* ignore */ }

      if (map.getSource(srcId)) {
        const src = map.getSource(srcId) as maplibregl.GeoJSONSource;
        src.setData(geojson as any);
      } else {
        // Layer doesn't exist yet; create it
        console.log('Adding source and layer for the first time');

        map.addSource(srcId, { type: 'geojson', data: geojson });

        map.addLayer({
          id: layerId,
          type: 'circle',
          source: srcId,
          paint: {
            'circle-radius': 10,
            'circle-color': '#007aff',
            'circle-stroke-width': 1,
            'circle-stroke-color': '#ffffff',
            'circle-opacity': 0.95
          }
        });

        console.log('Layer added, triggering synthetic mouse move to force repaint');

        if (!mapInteractionsBoundRef.current) {
          // Set up interactions first
          map.on('mousemove', layerId, (e: any) => {
            const features = (e.features && e.features.length > 0) ? e.features : map.queryRenderedFeatures(e.point, { layers: [layerId] });
            if (!features || features.length === 0) return;

            const matches = dedupeMarkers(features
              .map((f: any) => {
                const project = projectsRef.current.get(f.properties?.postId);
                const location = project?.locations.find(l => l.id === f.properties?.locationId);
                return project && location ? { project, location } : null;
              })
              .filter(Boolean) as ProjectMarker[]);
            if (matches.length === 0) return;

            map.getCanvas().style.cursor = 'pointer';
            if (matches.length === 1) {
              setHoverInfo({ x: e.point.x, y: e.point.y, text: matches[0].project.title || 'Project' });
              return;
            }
            setHoverInfo({ x: e.point.x, y: e.point.y, text: `${matches.length} projects here — click to choose` });
          });
          map.on('mouseleave', layerId, () => { map.getCanvas().style.cursor = ''; setHoverInfo(null); });
          map.on('click', layerId, (e: any) => {
            if (!e.point) return;
            const features = (e.features && e.features.length > 0) ? e.features : map.queryRenderedFeatures(e.point, { layers: [layerId] });
            if (!features || features.length === 0) return;
            const matches = dedupeMarkers(features
              .map((f: any) => {
                const project = projectsRef.current.get(f.properties?.postId);
                const location = project?.locations.find(l => l.id === f.properties?.locationId);
                return project && location ? { project, location } : null;
              })
              .filter(Boolean) as ProjectMarker[]);
            if (matches.length === 0) return;
            if (matches.length > 1) {
              skipNextMapBackgroundDismissRef.current = true;
              setMobileTappedMarker(null);
              setHoverInfo(null);
              setMarkerChooser({ x: e.point.x, y: e.point.y, markers: matches });
              return;
            }
            const marker = matches[0];
            setMarkerChooser(null);
            if (!isMobileViewportRef.current) {
              openMarkerDetails(marker);
              return;
            }

            skipNextMapBackgroundDismissRef.current = true;
            const tappedIdentity = markerIdentityFromMarker(marker);
            const currentTappedIdentity = mobileTappedMarkerRef.current
              ? markerIdentityFromMarker(mobileTappedMarkerRef.current)
              : null;

            if (currentTappedIdentity && markerIdentityKey(currentTappedIdentity) === markerIdentityKey(tappedIdentity)) {
              openMarkerDetails(marker);
              return;
            }

            setMobileTappedMarker(marker);
            setHoverInfo({ x: e.point.x, y: e.point.y, text: marker.project.title || 'Project' });
          });
          const handleMapBackgroundClick = (e: any) => {
            if (!e.point) return;
            if (skipNextMapBackgroundDismissRef.current) {
              skipNextMapBackgroundDismissRef.current = false;
              return;
            }
            const features = map.queryRenderedFeatures(e.point, { layers: [layerId] });
            if (features && features.length > 0) return;
            setMarkerChooser(null);
            if (!isMobileViewportRef.current) return;
            setMobileTappedMarker(null);
            setHoverInfo(null);
          };
          mapBackgroundClickHandlerRef.current = handleMapBackgroundClick;
          map.on('click', handleMapBackgroundClick);
          mapInteractionsBoundRef.current = true;
        }

        // Fit bounds after layer is added
        if (filtered.length > 0) {
          requestAnimationFrame(() => {
            try {
              const bounds = new (maplibregl as any).LngLatBounds(filtered[0].location.position, filtered[0].location.position);
              filtered.forEach((m) => bounds.extend(m.location.position));
              map.fitBounds(bounds, { padding: 60, maxZoom: 15, duration: 800 });
            } catch (err) { /* ignore */ }
          });
        }

        // **KEY FIX**: Simulate a mouse move over the canvas to trigger MapLibre's internal repaint
        setTimeout(() => {
          const canvas = map.getCanvas();
          const centerX = canvas.width / 2;
          const centerY = canvas.height / 2;

          const evt = new MouseEvent('mousemove', {
            bubbles: true,
            cancelable: true,
            view: window,
            clientX: centerX,
            clientY: centerY
          });

          canvas.dispatchEvent(evt);
          console.log('Synthetic mousemove dispatched to force repaint');
        }, 150);
      }

      if (filtered.length > 0) {
        requestAnimationFrame(() => {
          try {
            try { map.resize(); } catch { /* ignore */ }
            const bounds = new (maplibregl as any).LngLatBounds(filtered[0].location.position, filtered[0].location.position);
            filtered.forEach((m) => bounds.extend(m.location.position));
            map.fitBounds(bounds, { padding: 60, maxZoom: 15, duration: 800 });
          } catch (err) { /* ignore */ }
        });
      }
    } catch (err) {
      console.error('Error applying GeoJSON to map', err);
    }

    if (map.getLayer(layerId)) {
      // Force a repaint by toggling visibility
      try {
        setTimeout(() => {
          map.setLayoutProperty(layerId, 'visibility', 'none');
          map.setLayoutProperty(layerId, 'visibility', 'visible');
          map.resize();
        }, 50);
      } catch { /* ignore */ }
    }
  };

  // Mirrors the server-side aggregateCountries key (api/_lib/project-store.js) so the
  // "showing" count and the database total count the same countries.
  const countryKey = (name?: string, code?: string): string => {
    const normalizedName = name?.trim().toLowerCase() ?? '';
    const normalizedCode = code?.trim().toUpperCase() ?? '';
    return normalizedCode || countryCodeByName.get(normalizedName) || normalizedName;
  };

  const extractCountryKeys = (p: Project): string[] => {
    const fromLocations = p.locations
      .filter(l => l.country || l.country_code)
      .map(l => countryKey(l.country, l.country_code));
    if (fromLocations.length) return fromLocations;
    const out: string[] = [];
    for (const k of Object.keys(p.row)) {
      if (/country/i.test(k) && p.row[k]) {
        out.push(...String(p.row[k]).split(/[,;|]+/).map(x => countryKey(x.trim())).filter(Boolean));
      }
    }
    return out;
  };

  const showingCountriesCount = useMemo(() => {
    const showSet = new Set<string>();
    filteredProjects.forEach(p => extractCountryKeys(p).forEach(k => showSet.add(k)));
    return showSet.size;
  }, [filteredProjects, countryCodeByName]);
  const totalCountriesCount = dbCountryTotal ?? 0;

  const totalCount = useMemo(
    () => Array.from(projects.values()).reduce((sum, p) => sum + p.locations.length, 0),
    [projects]
  );
  const showingCount = filteredMarkers.length;

  const totalProjectsCount = projects.size;
  const showingProjectsCount = filteredProjects.length;

  const handleRecentClick = (rp: Project) => {
    if (!rp.locations || rp.locations.length === 0) { openProjectDetails(rp, null); return; }
    const map = mapRef.current;
    const positions = rp.locations.map(l => l.position);
    if (map && positions.length > 0) {
      const bounds = new (maplibregl as any).LngLatBounds(positions[0], positions[0]);
      positions.forEach(pos => bounds.extend(pos));
      try {
        map.fitBounds(bounds, { padding: 80, maxZoom: 15, duration: 600 });
      } catch { /* ignore */ }
    }
    openProjectDetails(rp, rp.locations[0]);
  };

  const selectedPlace = derivePlace(selectedLocation ?? undefined);

  useEffect(() => {
    if (mapRef.current || !mapContainerRef.current) return;

    requestAnimationFrame(() => {
      const container = mapContainerRef.current;
      if (!container) return;

      const rect = container.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        console.warn('Container has zero dimensions, retrying...');
        setTimeout(() => { mapContainerRef.current?.offsetHeight; }, 100);
        return;
      }

      const map = new (maplibregl as any).Map({
        container: container,
        style: 'https://tiles.openfreemap.org/styles/liberty',
        center: [0, 0],
        zoom: 1.5,
        maxZoom: 19
      });

      map.addControl(new (maplibregl as any).NavigationControl(), 'top-right');
      map.on('error', (e: any) => console.warn('Map error', e));

      mapRef.current = map;
      console.debug('MapView: map created');

      map.resize();

      // IMMEDIATELY start the render loop before anything else happens
      // This is the key - force continuous repainting
      let isAnimating = true;
      const animate = () => {
        if (isAnimating) {
          try {
            map.triggerRepaint?.();
          } catch { /* ignore */ }
          requestAnimationFrame(animate);
        }
      };
      animate();

      const resizeMap = () => {
        requestAnimationFrame(() => {
          try { map.resize(); } catch { /* ignore */ }
          setTimeout(() => {
            try { map.resize(); } catch { /* ignore */ }
          }, 150);
        });
      };
      const viewport = window.visualViewport;

      window.addEventListener('resize', resizeMap);
      window.addEventListener('orientationchange', resizeMap);
      viewport?.addEventListener('resize', resizeMap);
      viewport?.addEventListener('scroll', resizeMap);

      return () => {
        isAnimating = false;
        mapInteractionsBoundRef.current = false;
        if (mapBackgroundClickHandlerRef.current) {
          try { map.off('click', mapBackgroundClickHandlerRef.current); } catch { /* ignore */ }
          mapBackgroundClickHandlerRef.current = null;
        }
        try {
          popupRef.current?.remove();
          map.remove();
          mapRef.current = null;
        } catch (err) {
          console.warn('Error removing map', err);
        }
        window.removeEventListener('resize', resizeMap);
        window.removeEventListener('orientationchange', resizeMap);
        viewport?.removeEventListener('resize', resizeMap);
        viewport?.removeEventListener('scroll', resizeMap);
      };
    });
  }, []);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || filteredMarkers.length === 0) return;

    applyGeojson();
  }, [filteredMarkers]);

  useEffect(() => {
    if (selected) {
      try {
        popupRef.current?.remove();
        popupRef.current = null;
      } catch { /* ignore */ }

      const prevOverflow = document.body.style.overflow;
      document.body.style.overflow = 'hidden';

      return () => {
        document.body.style.overflow = prevOverflow;
      };
    }
    return;
  }, [selected]);

  useEffect(() => {
    if (filterMinimized && resourceFilterMinimized && !markerChooser) return;

    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;

      if (!filterMinimized && goalsDropdownRef.current && !goalsDropdownRef.current.contains(target)) {
        setFilterMinimized(true);
      }
      if (!resourceFilterMinimized && resourceFilterDropdownRef.current && !resourceFilterDropdownRef.current.contains(target)) {
        setResourceFilterMinimized(true);
      }

      if (markerChooser) {
        setMarkerChooser(null);
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
    };
  }, [filterMinimized, resourceFilterMinimized, markerChooser]);

  return (
    <div className="breakout">
      <div className="map-layout">
        <div className="map-column">
          <div className="mapview-toolbar">
            <div className="mapview-toolbar-inner">
              {/* Keyword search */}
              <div className="mapview-search">
                <input
                  type="search"
                  placeholder="Filter by keyword (any text)"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  className="mapview-control-input"
                />
              </div>

              {/* Location input + add/reset */}
              <div className="mapview-location-controls">
                <div className="mapview-location-row">
                  <input
                    list="locations-datalist"
                    value={locationInput}
                    onChange={(e) => setLocationInput(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const matchedOption = findMatchingLocationOption(locationInput);
                        if (matchedOption) {
                          addSelectedLocation(matchedOption.label);
                        }
                      }
                    }}
                    placeholder='City, state, or country filtering'
                    className="mapview-control-input mapview-location-input"
                  />
                  <datalist id="locations-datalist">
                    {uniqueLocationOptions.map(o => <option key={o.label} value={o.label} />)}
                  </datalist>

                  <button
                    onClick={() => {
                      const matchedOption = findMatchingLocationOption(locationInput);
                      if (matchedOption) {
                        addSelectedLocation(matchedOption.label);
                      }
                    }}
                    className="mapview-action-button"
                    title="Add location filter"
                  >
                    Add
                  </button>

                  <button
                    onClick={() => {
                      setLocationInput('');
                      setSelectedLocationFilters([]);
                    }}
                    className="mapview-action-button"
                    title="Reset location filters"
                  >
                    Reset
                  </button>
                </div>

                {/* chips */}
                <div className="mapview-chip-list">
                  {selectedLocationFilters.length === 0 && <div style={{ color: '#666', fontSize: 12 }}>No location filters</div>}
                  {selectedLocationFilters.map((f) => (
                    <div
                      key={f.label}
                      className="mapview-chip"
                    >
                      <input type="checkbox" checked readOnly style={{ width: 14, height: 14 }} />
                      <div className="mapview-chip-label" title={f.label}>
                        {f.label}
                      </div>
                      <button onClick={() => removeSelectedLocation(f.label)} aria-label={`Remove ${f.label}`} className="mapview-chip-remove">
                        ✕
                      </button>
                    </div>
                  ))}
                </div>
              </div>

              <div className="mapview-toggle-group">
                {(config?.showGoals ?? true) && (
                  <div className="mapview-dropdown-wrapper" ref={goalsDropdownRef}>
                    <button
                      onClick={() => setFilterMinimized(v => !v)}
                      className="mapview-action-button"
                      title={filterMinimized ? (config?.goalsOpenLabel ?? 'Filter by SDG') : (config?.goalsCloseLabel ?? 'Filter by SDG')}
                    >
                      {filterMinimized ? (config?.goalsOpenLabel ?? 'Filter by SDG') : (config?.goalsCloseLabel ?? 'Filter by SDG')}
                    </button>

                    {!filterMinimized && (
                      <div className="mapview-dropdown">
                        <div className="mapview-dropdown-panel">
                          {uniqueGoals.length === 0 ? (
                            <div style={{ fontSize: 12, color: '#666' }}>Loading goals…</div>
                          ) : (
                            uniqueGoals.map((g) => {
                              const checked = activeGoals.includes(g);
                              return (
                                <label key={g} className="mapview-dropdown-option">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={() => {
                                      setActiveGoals((prev) => {
                                        if (prev.includes(g)) return prev.filter((x) => x !== g);
                                        return [...prev, g];
                                      });
                                    }}
                                  />
                                  {g}
                                </label>
                              );
                            })
                          )}
                          {uniqueGoals.length > 0 && (
                            <div style={{ marginTop: 8, display: 'flex', gap: 8, paddingTop: 8, borderTop: '1px solid #eee' }}>
                              <button onClick={() => setActiveGoals([])} className="mapview-action-button">
                                {config?.clearLabel ?? 'Clear'}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {(config?.showResourceFilters ?? false) && (
                  <div className="mapview-dropdown-wrapper" ref={resourceFilterDropdownRef}>
                    <button
                      onClick={() => setResourceFilterMinimized((value) => !value)}
                      className="mapview-action-button"
                      title={resourceFilterMinimized ? (config?.resourceFiltersOpenLabel ?? 'Filter by Resources') : (config?.resourceFiltersCloseLabel ?? 'Filter by Resources')}
                    >
                      {resourceFilterMinimized ? (config?.resourceFiltersOpenLabel ?? 'Filter by Resources') : (config?.resourceFiltersCloseLabel ?? 'Filter by Resources')}
                    </button>

                    {!resourceFilterMinimized && (
                      <div className="mapview-dropdown">
                        <div className="mapview-dropdown-panel">
                          {uniqueSeekingResources.length === 0 && uniqueProvidingResources.length === 0 ? (
                            <div style={{ fontSize: 12, color: '#666' }}>
                              {projects.size === 0 ? 'Loading resources…' : 'No resource tags available.'}
                            </div>
                          ) : (
                            <>
                              <fieldset className="mapview-dropdown-section">
                                <legend className="mapview-dropdown-section-title">Seeking Resources</legend>
                                {uniqueSeekingResources.length === 0 ? (
                                  <div style={{ fontSize: 12, color: '#666' }}>No seeking resource tags available.</div>
                                ) : (
                                  uniqueSeekingResources.map((resource) => {
                                    const checked = activeSeekingResources.includes(resource);
                                    return (
                                      <label key={resource} className="mapview-dropdown-option">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() => {
                                            setActiveSeekingResources((prev) => {
                                              if (prev.includes(resource)) return prev.filter((value) => value !== resource);
                                              return [...prev, resource];
                                            });
                                          }}
                                        />
                                        {resource}
                                      </label>
                                    );
                                  })
                                )}
                              </fieldset>
                              <fieldset className="mapview-dropdown-section">
                                <legend className="mapview-dropdown-section-title">Providing Resources</legend>
                                {uniqueProvidingResources.length === 0 ? (
                                  <div style={{ fontSize: 12, color: '#666' }}>No providing resource tags available.</div>
                                ) : (
                                  uniqueProvidingResources.map((resource) => {
                                    const checked = activeProvidingResources.includes(resource);
                                    return (
                                      <label key={resource} className="mapview-dropdown-option">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() => {
                                            setActiveProvidingResources((prev) => {
                                              if (prev.includes(resource)) return prev.filter((value) => value !== resource);
                                              return [...prev, resource];
                                            });
                                          }}
                                        />
                                        {resource}
                                      </label>
                                    );
                                  })
                                )}
                              </fieldset>
                            </>
                          )}
                          {(uniqueSeekingResources.length > 0 || uniqueProvidingResources.length > 0) && (
                            <div style={{ marginTop: 8, display: 'flex', gap: 8, paddingTop: 8, borderTop: '1px solid #eee' }}>
                              <button
                                onClick={() => {
                                  setActiveSeekingResources([]);
                                  setActiveProvidingResources([]);
                                }}
                                className="mapview-action-button"
                              >
                                {config?.clearLabel ?? 'Clear'}
                              </button>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* Sidebar toggle button */}
              <button
                onClick={() => setSidebarMinimized(v => !v)}
                className="mapview-sidebar-toggle"
                title="Toggle sidebar"
              >
                {sidebarMinimized ? 'Show Results' : 'Hide Results'}
              </button>
            </div>
          </div>

          <div className="mapview-map-shell">
            <div className="mapview-map-frame">
              <div ref={mapContainerRef} className="mapview-map-container" />

              {/* Hover tooltip */}
              {hoverInfo && (
                isMobileViewport && mobileTappedMarker ? (
                  <button
                    type="button"
                    className="mapview-tooltip mapview-tooltip--interactive"
                    style={{
                      left: hoverInfo.x + 12,
                      top: hoverInfo.y + 12
                    }}
                    aria-label={`Open details for ${hoverInfo.text}`}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={(e) => {
                      e.stopPropagation();
                      openMarkerDetails(mobileTappedMarker);
                    }}
                  >
                    {hoverInfo.text}
                  </button>
                ) : (
                  <div
                    className="mapview-tooltip"
                    style={{
                      left: hoverInfo.x + 12,
                      top: hoverInfo.y + 12
                    }}
                  >
                    {hoverInfo.text}
                  </div>
                )
              )}

              {markerChooser && (
                <div
                  ref={markerChooserRef}
                  className="mapview-marker-chooser"
                  style={{
                    left: markerChooserPosition?.left ?? markerChooser.x + 12,
                    top: markerChooserPosition?.top ?? markerChooser.y + 12
                  }}
                  onPointerDown={(e) => e.stopPropagation()}
                >
                  {markerChooser.markers.map((marker) => {
                    const key = markerIdentityKey(markerIdentityFromMarker(marker));
                    return (
                      <button
                        key={key}
                        type="button"
                        className="mapview-marker-chooser-item"
                        onClick={(e) => {
                          e.stopPropagation();
                          openMarkerDetails(marker);
                        }}
                      >
                        {markerChooserLabel(marker)}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Details overlay and bottom summary bars*/}
              {selected && (
                <div
                  className="mapview-detail-overlay"
                  onClick={() => { setSelected(null); setSelectedLocation(null); }}
                >
                  <div
                    onClick={(e) => e.stopPropagation()}
                    className="mapview-detail-panel"
                  >
                    <button
                      onClick={() => { setSelected(null); setSelectedLocation(null); }}
                      className="mapview-detail-close"
                      aria-label="Close details"
                    >
                      ✕
                    </button>

                    <h2 style={{ marginTop: 4 }}>{selected.title || selected.org || 'Details'}</h2>

                    <p>
                      <strong>Post ID:</strong> {selected.postId}
                    </p>
                    <p>
                      <strong>Organization:</strong> {selected.org}
                    </p>

                    {(selectedPlace || selectedLocation?.display_name || selectedLocation?.state || selectedLocation?.country) && (
                      <p>
                        <strong>Location:</strong>{' '}
                        {selectedLocation?.display_name
                          ? selectedLocation.display_name
                          : selectedPlace
                            ? selectedPlace
                            : (selectedLocation?.state ? `${selectedLocation.state}${selectedLocation.country ? ` — ${selectedLocation.country}` : ''}` : selectedLocation?.country)}
                      </p>
                    )}

                    {selectedLocation && (
                      <p>
                        <strong>Coordinates:</strong> {selectedLocation.position[1]}, {selectedLocation.position[0]}
                      </p>
                    )}

                    <div style={{ whiteSpace: 'pre-wrap', marginTop: 8 }}>
                      <strong>Description</strong>
                      <div>{selected.description || ''}</div>
                    </div>

                    {selected.locations.length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <strong>All locations</strong>
                        <ul>
                          {selected.locations.map((loc) => {
                            const place = derivePlace(loc);
                            return (
                              <li key={loc.id} style={{ marginBottom: 6 }}>
                                <div style={{ fontSize: 13 }}>
                                  {(loc.display_name || place || loc.state || loc.country) ? (
                                    <span> {loc.display_name ? loc.display_name : place ? place : (loc.state ? `${loc.state}${loc.country ? `, ${loc.country}` : ''}` : loc.country)} —  </span>
                                  ) : null}
                                  {loc.position[1]}, {loc.position[0]}
                                </div>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {selected.goals.length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <strong>Goals</strong>
                        <ul>
                          {selected.goals.slice().sort(goalSort).map((g) => (
                            <li key={g}>{g}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {selected.seekingResources?.length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <strong>Seeking Resources</strong>
                        <ul>
                          {selected.seekingResources.slice().sort((a, b) => a.localeCompare(b)).map((resource) => (
                            <li key={resource}>{resource}</li>
                          ))}
                        </ul>
                      </div>
                    )}
                    
                    {selected.providingResources?.length > 0 && (
                      <div style={{ marginTop: 12 }}>
                        <strong>Providing Resources</strong>
                        <ul>
                          {selected.providingResources.slice().sort((a, b) => a.localeCompare(b)).map((resource) => (
                            <li key={resource}>{resource}</li>
                          ))}
                        </ul>
                      </div>
                    )}

                    {selected.orgWebsite && (
                      <p>
                        <strong>Organization Website:</strong>{' '}
                        <a
                          href={
                            selected.orgWebsite.startsWith('http://') || selected.orgWebsite.startsWith('https://')
                              ? selected.orgWebsite
                              : `https://${selected.orgWebsite}`
                          }
                          target="_blank"
                          rel="noopener noreferrer"
                        >
                          {selected.orgWebsite}
                        </a>
                      </p>
                    )}

                    {selected.supportingSites && (
                      <div>
                        <strong>Supporting Sites:</strong>
                        <div style={{ whiteSpace: 'pre-wrap', marginTop: 4 }}>
                          {selected.supportingSites}
                        </div>
                      </div>
                    )}

                    {(() => {
                      const videoUrl = toHttpUrl(selected.video);
                      if (!videoUrl) return null;
                      if (!isAllowedVideoEmbedHost(videoUrl)) {
                        return (
                          <p style={{ marginTop: 12 }}>
                            <strong>Video:</strong>{' '}
                            <a href={videoUrl} target="_blank" rel="noopener noreferrer">
                              Open video link
                            </a>
                          </p>
                        );
                      }
                      return (
                        <div style={{ marginTop: 12 }}>
                          <strong>Video:</strong>
                          <div className="mapview-media-frame">
                            <iframe
                              width="100%"
                              height="100%"
                              src={videoUrl}
                              title="Project Video"
                              frameBorder="0"
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                              sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
                              referrerPolicy="no-referrer"
                              allowFullScreen
                              style={{ borderRadius: 6 }}
                            />
                          </div>
                        </div>
                      );
                    })()}

                    {(() => {
                      const videoUrl = toHttpUrl(selected.video2);
                      if (!videoUrl) return null;
                      if (!isAllowedVideoEmbedHost(videoUrl)) {
                        return (
                          <p style={{ marginTop: 12 }}>
                            <strong>Video 2:</strong>{' '}
                            <a href={videoUrl} target="_blank" rel="noopener noreferrer">
                              Open video link
                            </a>
                          </p>
                        );
                      }
                      return (
                        <div style={{ marginTop: 12 }}>
                          <strong>Video 2:</strong>
                          <div className="mapview-media-frame">
                            <iframe
                              width="100%"
                              height="100%"
                              src={videoUrl}
                              title="Project Video 2"
                              frameBorder="0"
                              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                              sandbox="allow-scripts allow-same-origin allow-popups allow-presentation"
                              referrerPolicy="no-referrer"
                              allowFullScreen
                              style={{ borderRadius: 6 }}
                            />
                          </div>
                        </div>
                      );
                    })()}

                    {selected.projectStartDate && (
                      <p>
                        <strong>Project Start Date:</strong> {formatStartDate(selected.projectStartDate)}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            <div className="mapview-summary">
              <div className="mapview-summary-pill">
                Showing <strong>{showingCount}</strong> of <strong>{totalCount}</strong> points
              </div>

              <div className="mapview-summary-pill">
                Countries: <strong>{showingCountriesCount}</strong> of <strong>{totalCountriesCount}</strong>
              </div>

              <div className="mapview-summary-pill">
                Projects: <strong>{showingProjectsCount}</strong> of <strong>{totalProjectsCount}</strong>
              </div>
            </div>
          </div>
        </div>

        {!sidebarMinimized && (
          <button
            type="button"
            className="mapview-sidebar-backdrop"
            onClick={() => setSidebarMinimized(true)}
            aria-label="Close sidebar"
          />
        )}

        {!sidebarMinimized && (
          <aside className="page-sidebar">
            <div className="mapview-sidebar-header">
              <div style={{ fontWeight: 700 }}>Filtered Projects</div>
              <div style={{ fontSize: 12, color: '#666' }}>{filteredProjects.length} shown</div>
            </div>

            <div style={{ marginTop: 8 }}>
              {filteredProjects.length === 0 && <div style={{ color: '#666', fontSize: 13 }}>No projects match your filters</div>}
              {Array.from(filteredProjects)
                .sort((a, b) => (b.postDate?.getTime() ?? -1) - (a.postDate?.getTime() ?? -1))
                .map((project) => (
                  <div
                    key={project.postId}
                    tabIndex={0}
                    role="button"
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleRecentClick(project); } }}
                    onClick={() => handleRecentClick(project)}
                    className="mapview-sidebar-item"
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <div style={{ fontSize: 14, fontWeight: 600, lineHeight: '1.2' }}>{project.title || project.org || project.postId}</div>
                      <div style={{ fontSize: 12, color: '#666', whiteSpace: 'nowrap', marginLeft: 8 }}>
                        {project.postDate ? project.postDate.toLocaleString() : 'No date'}
                      </div>
                    </div>
                    {project.org && <div style={{ fontSize: 12, color: '#666', marginTop: 6 }}>{project.org}</div>}
                    {(project.tagLine || project.description) && (
                      <div style={{ fontSize: 12, color: '#444', marginTop: 8 }}>
                        {(project.tagLine || project.description).slice(0, 240)}
                      </div>
                    )}
                  </div>
                ))}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}