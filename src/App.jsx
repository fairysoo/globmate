import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MapContainer, Marker, Popup, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import L from 'leaflet';

const SEARCH_RADIUS_METERS = 10_000;
const SEARCH_TIMEOUT_MS = 18_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ITEMS = 40;
const BRAND_ALIASES = [
  ['스타벅스', 'starbucks', 'starbucks coffee'],
  ['이디야', 'ediya', 'ediya coffee'],
  ['빽다방', "paik's coffee", 'paikdabang', 'paik coffee'],
];
const PLACE_CATEGORIES = [
  { id: 'nearby', label: '주변 추천' },
  { id: 'cafe', label: '카페' },
  { id: 'restaurant', label: '음식점' },
  { id: 'attraction', label: '관광 명소' },
];

const defaultCity = {
  name: 'Seoul',
  country: '대한민국',
  country_code: 'KR',
  latitude: 37.5665,
  longitude: 126.978,
  timezone: 'Asia/Seoul',
  key: 'Seoul-대한민국-37.5665-126.9780',
};

const weatherNames = {
  0: '맑음',
  1: '대체로 맑음',
  2: '부분적으로 흐림',
  3: '흐림',
  45: '안개',
  48: '안개',
  51: '이슬비',
  53: '이슬비',
  55: '강한 이슬비',
  61: '약한 비',
  63: '비',
  65: '강한 비',
  71: '약한 눈',
  73: '눈',
  75: '강한 눈',
  80: '소나기',
  81: '강한 소나기',
  82: '강한 소나기',
  95: '천둥번개',
};

const weatherEmoji = (code) => {
  if (code === 0) return '☀️';
  if ([1, 2].includes(code)) return '🌤️';
  if ([3, 45, 48].includes(code)) return code === 3 ? '☁️' : '🌫️';
  if ([71, 73, 75].includes(code)) return '❄️';
  if ([95, 96, 99].includes(code)) return '⛈️';
  return '🌧️';
};

const markerIcon = L.divIcon({
  className: 'globemate-marker',
  html: '<span></span>',
  iconSize: [24, 32],
  iconAnchor: [12, 30],
  popupAnchor: [0, -27],
});

function makeCityKey(city) {
  return `${city.name}-${city.country || ''}-${Number(city.latitude).toFixed(4)}-${Number(city.longitude).toFixed(4)}`;
}

function makeCityRegion(city) {
  return {
    latitude: Number(city.latitude),
    longitude: Number(city.longitude),
    radiusMeters: SEARCH_RADIUS_METERS,
    key: `${Number(city.latitude).toFixed(4)}-${Number(city.longitude).toFixed(4)}-10000`,
    source: 'city',
  };
}

function sameRegion(a, b) {
  if (!a || !b) return true;
  const centersMatch = distanceInKm(a, b) < 0.35;
  const radiiMatch = Math.abs(a.radiusMeters - b.radiusMeters) < 1_500;
  return centersMatch && radiiMatch;
}

function visibleRegion(map) {
  const center = map.getCenter();
  const bounds = map.getBounds();
  const corners = [bounds.getNorthWest(), bounds.getNorthEast(), bounds.getSouthWest(), bounds.getSouthEast()];
  const radiusMeters = Math.max(
    500,
    Math.min(25_000, Math.ceil(Math.max(...corners.map((point) => distanceInKm(center, {
      latitude: point.lat,
      longitude: point.lng,
    })) * 1_000))),
  );
  const latitude = Number(center.lat.toFixed(5));
  const longitude = Number(center.lng.toFixed(5));
  return {
    latitude,
    longitude,
    radiusMeters,
    key: `${latitude.toFixed(4)}-${longitude.toFixed(4)}-${Math.round(radiusMeters / 500) * 500}`,
    source: 'map',
  };
}

function cleanSearchText(value) {
  return value
    .replace(/["\\\u0000-\u001F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
}

function escapeOverpassRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function expandBrandAliases(query) {
  const normalized = query.toLocaleLowerCase();
  for (const aliases of BRAND_ALIASES) {
    const matched = aliases.find((alias) => normalized.includes(alias.toLocaleLowerCase()));
    if (!matched) continue;
    const start = normalized.indexOf(matched.toLocaleLowerCase());
    const prefix = query.slice(0, start);
    const suffix = query.slice(start + matched.length);
    return [...new Set([query, ...aliases.map((alias) => `${prefix}${alias}${suffix}`)])];
  }
  return [query];
}

function buildOverpassQuery(query, region, category) {
  const around = `(around:${region.radiusMeters},${region.latitude},${region.longitude})`;
  const search = cleanSearchText(query);

  if (!search) {
    const categoryFilters = {
      cafe: ['["amenity"="cafe"]'],
      restaurant: ['["amenity"~"^(restaurant|fast_food|food_court)$",i]'],
      attraction: [
        '["tourism"~"^(attraction|museum|viewpoint|gallery|zoo|theme_park)$",i]',
        '["historic"~"^(monument|memorial|castle|ruins|archaeological_site)$",i]',
        '["leisure"~"^(park|garden|nature_reserve)$",i]',
      ],
      nearby: [
        '["amenity"~"^(cafe|restaurant|fast_food|food_court)$",i]',
        '["tourism"~"^(attraction|museum|viewpoint|gallery|zoo|theme_park)$",i]',
        '["historic"~"^(monument|memorial|castle|ruins|archaeological_site)$",i]',
        '["leisure"~"^(park|garden|nature_reserve)$",i]',
      ],
    };
    const clauses = (categoryFilters[category] || categoryFilters.nearby)
      .map((filter) => `nwr${around}${filter};`)
      .join('');
    return `[out:json][timeout:16];(${clauses});out center;`;
  }

  const alternatives = expandBrandAliases(search)
    .map(escapeOverpassRegex)
    .join('|');
  const brandAndNameKeys = '^(name(:.*)?|brand(:.*)?|operator(:.*)?)$';
  return `[out:json][timeout:16];(nwr${around}[~"${brandAndNameKeys}"~"(${alternatives})",i];);out center;`;
}

function formatAddress(tags = {}) {
  const numberAndStreet = [tags['addr:street'], tags['addr:housenumber']]
    .filter(Boolean)
    .join(' ');
  const parts = [
    numberAndStreet || tags['addr:place'],
    tags['addr:suburb'] || tags['addr:neighbourhood'],
    tags['addr:city'] || tags['addr:town'] || tags['addr:village'],
    tags['addr:postcode'],
  ].filter(Boolean);
  return [...new Set(parts)].join(', ');
}

function distanceInKm(a, b) {
  const radians = (degrees) => (degrees * Math.PI) / 180;
  const latDistance = radians(b.latitude - a.latitude);
  const lonDistance = radians(b.longitude - a.longitude);
  const value =
    Math.sin(latDistance / 2) ** 2 +
    Math.cos(radians(a.latitude)) *
      Math.cos(radians(b.latitude)) *
      Math.sin(lonDistance / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(value), Math.sqrt(1 - value));
}

function formatPlaceType(value) {
  const labels = {
    cafe: '카페',
    restaurant: '음식점',
    fast_food: '패스트푸드',
    food_court: '푸드코트',
    attraction: '관광 명소',
    museum: '박물관',
    viewpoint: '전망대',
    gallery: '미술관',
    zoo: '동물원',
    theme_park: '테마파크',
    park: '공원',
    garden: '정원',
    nature_reserve: '자연 보호 구역',
    monument: '기념물',
    memorial: '기념관',
    castle: '성',
    ruins: '유적',
  };
  return labels[value] || String(value || '장소').replaceAll('_', ' ');
}

function normalizeOverpassResult(element) {
  const tags = element.tags || {};
  const latitude = Number(element.lat ?? element.center?.lat);
  const longitude = Number(element.lon ?? element.center?.lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

  const type = tags.amenity || tags.tourism || tags.historic || tags.leisure || tags.shop || tags.office || '장소';
  const name =
    tags.name ||
    tags['name:ko'] ||
    tags.brand ||
    tags['brand:ko'] ||
    tags.operator ||
    '이름 미등록 장소';

  return {
    id: `osm-${element.type}-${element.id}`,
    name,
    type: formatPlaceType(type),
    latitude,
    longitude,
    address: formatAddress(tags),
    source: 'OpenStreetMap · Overpass',
    osmType: element.type,
    osmId: element.id,
  };
}

function normalizePhotonResult(feature, region) {
  const properties = feature.properties || {};
  const [longitude, latitude] = feature.geometry?.coordinates || [];
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;

  const distance = distanceInKm(region, { latitude, longitude });
  if (distance > region.radiusMeters / 1000) return null;

  const street = [properties.street, properties.housenumber].filter(Boolean).join(' ');
  const address = [
    street,
    properties.district || properties.city,
    properties.state,
    properties.postcode,
  ]
    .filter(Boolean)
    .filter((part, index, all) => all.indexOf(part) === index)
    .join(', ');
  const id = properties.osm_id
    ? `photon-${properties.osm_type || 'place'}-${properties.osm_id}`
    : `photon-${latitude.toFixed(5)}-${longitude.toFixed(5)}`;

  return {
    id,
    name: properties.name || properties.street || '이름 미등록 장소',
    type: formatPlaceType(properties.osm_value || properties.type || properties.osm_key || '장소'),
    latitude,
    longitude,
    address,
    source: 'OpenStreetMap · Photon',
    osmType: properties.osm_type,
    osmId: properties.osm_id,
  };
}

function deduplicatePlaces(places) {
  const seen = new Set();
  return places.filter((place) => {
    const identity = `${place.name.toLocaleLowerCase()}-${place.latitude.toFixed(4)}-${place.longitude.toFixed(4)}`;
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

async function fetchJson(url, options = {}, parentSignal, timeoutMs = SEARCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const relayAbort = () => controller.abort();
  if (parentSignal?.aborted) controller.abort();
  parentSignal?.addEventListener('abort', relayAbort, { once: true });
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    window.clearTimeout(timeout);
    parentSignal?.removeEventListener('abort', relayAbort);
  }
}

async function searchOverpass(query, region, category, signal) {
  const body = buildOverpassQuery(query, region, category);
  const data = await fetchJson(
    'https://overpass-api.de/api/interpreter',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: `data=${encodeURIComponent(body)}`,
    },
    signal,
  );

  return deduplicatePlaces((data.elements || []).map(normalizeOverpassResult).filter(Boolean))
    .slice(0, 60);
}

async function searchPhoton(query, region, signal, osmTag = '') {
  const searchTerm = cleanSearchText(query) || 'cafe restaurant';
  const params = new URLSearchParams({
    q: searchTerm,
    lat: String(region.latitude),
    lon: String(region.longitude),
    zoom: '14',
    limit: '40',
    lang: 'ko',
    location_bias_scale: '0.1',
  });
  if (osmTag) params.set('osm_tag', osmTag);

  const data = await fetchJson(
    `https://photon.komoot.io/api/?${params.toString()}`,
    {},
    signal,
  );

  return deduplicatePlaces(
    (data.features || [])
      .map((feature) => normalizePhotonResult(feature, region))
      .filter(Boolean),
  ).slice(0, 40);
}

async function searchPhotonFallback(query, region, category, signal) {
  if (!cleanSearchText(query)) {
    const photonCategories = {
      cafe: [['cafe', 'amenity:cafe']],
      restaurant: [['restaurant', 'amenity:restaurant'], ['fast food', 'amenity:fast_food']],
      attraction: [
        ['attraction', 'tourism:attraction'],
        ['museum', 'tourism:museum'],
        ['viewpoint', 'tourism:viewpoint'],
        ['park', 'leisure:park'],
      ],
      nearby: [
        ['cafe', 'amenity:cafe'],
        ['restaurant', 'amenity:restaurant'],
        ['attraction', 'tourism:attraction'],
        ['park', 'leisure:park'],
      ],
    };
    const requests = (photonCategories[category] || photonCategories.nearby)
      .map(([term, tag]) => searchPhoton(term, region, signal, tag));
    const categoryResults = await Promise.allSettled(requests);
    if (signal.aborted) throw new DOMException('Search cancelled', 'AbortError');
    const successful = categoryResults
      .filter((result) => result.status === 'fulfilled')
      .map((result) => result.value);
    if (!successful.length) throw new Error('Photon category searches failed');
    return deduplicatePlaces(successful.flat()).slice(0, 40);
  }

  for (const variant of expandBrandAliases(cleanSearchText(query))) {
    const results = await searchPhoton(variant, region, signal);
    if (results.length) return results;
  }
  return [];
}

function MapFocus({ point }) {
  const map = useMap();

  useEffect(() => {
    if (!point) return;
    map.flyTo([point.latitude, point.longitude], Math.max(map.getZoom(), 15), {
      duration: 0.65,
    });
  }, [map, point?.id, point?.latitude, point?.longitude]);

  return null;
}

function MapRegionWatcher({ onChange }) {
  const map = useMapEvents({
    moveend: () => onChange(visibleRegion(map)),
    zoomend: () => onChange(visibleRegion(map)),
  });
  return null;
}

function OpenStreetMapLink({ place }) {
  if (!place.osmId || !place.osmType) return null;
  const type = place.osmType.toLowerCase();
  const osmType = type === 'node' || type === 'n'
    ? 'node'
    : type === 'way' || type === 'w'
      ? 'way'
      : 'relation';

  return (
    <a
      href={`https://www.openstreetmap.org/${osmType}/${place.osmId}`}
      target="_blank"
      rel="noreferrer"
      onClick={(event) => event.stopPropagation()}
    >
      OpenStreetMap에서 보기
    </a>
  );
}

export default function App() {
  const [city, setCity] = useState(defaultCity);
  const [cityQuery, setCityQuery] = useState('');
  const [cityMatches, setCityMatches] = useState([]);
  const [cityError, setCityError] = useState('');
  const [weather, setWeather] = useState(null);
  const [weatherError, setWeatherError] = useState('');
  const [weatherBusy, setWeatherBusy] = useState(false);
  const [tab, setTab] = useState('weather');
  const [favorites, setFavorites] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem('gm-fav') || '[]');
    } catch {
      return [];
    }
  });
  const [comparison, setComparison] = useState([]);
  const [clock, setClock] = useState(new Date());
  const [placeQuery, setPlaceQuery] = useState('');
  const [placeCategory, setPlaceCategory] = useState('nearby');
  const [searchArea, setSearchArea] = useState(() => makeCityRegion(defaultCity));
  const [mapViewArea, setMapViewArea] = useState(() => makeCityRegion(defaultCity));
  const [places, setPlaces] = useState([]);
  const [placeBusy, setPlaceBusy] = useState(false);
  const [placeError, setPlaceError] = useState('');
  const [placeNotice, setPlaceNotice] = useState('');
  const [placeSource, setPlaceSource] = useState('');
  const [focusedPlace, setFocusedPlace] = useState(null);

  const placeSearchController = useRef(null);
  const placeSearchSequence = useRef(0);
  const activePlaceSearchKey = useRef('');
  const citySearchController = useRef(null);
  const citySearchSequence = useRef(0);
  const placeCache = useRef(new Map());
  const updateMapViewArea = useCallback((region) => {
    setMapViewArea((previous) => previous.key === region.key ? previous : region);
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => setClock(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    localStorage.setItem('gm-fav', JSON.stringify(favorites));
  }, [favorites]);

  useEffect(() => {
    const controller = new AbortController();
    setWeatherBusy(true);
    setWeatherError('');
    setWeather(null);

    const params = new URLSearchParams({
      latitude: String(city.latitude),
      longitude: String(city.longitude),
      current: 'temperature_2m,relative_humidity_2m,apparent_temperature,precipitation,weather_code,wind_speed_10m',
      hourly: 'temperature_2m,precipitation_probability,weather_code',
      daily: 'weather_code,temperature_2m_max,temperature_2m_min',
      timezone: 'auto',
      forecast_days: '7',
    });

    fetch(`https://api.open-meteo.com/v1/forecast?${params.toString()}`, {
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return response.json();
      })
      .then((data) => setWeather(data))
      .catch((error) => {
        if (error.name !== 'AbortError') {
          setWeatherError('날씨 정보를 불러오지 못했습니다. 인터넷 연결을 확인해 주세요.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setWeatherBusy(false);
      });

    return () => controller.abort();
  }, [city.key]);

  useEffect(() => {
    placeSearchController.current?.abort();
    placeSearchSequence.current += 1;
    activePlaceSearchKey.current = '';
    setPlaces([]);
    setFocusedPlace(null);
    setPlaceError('');
    setPlaceNotice('');
    setPlaceSource('');
    setPlaceBusy(false);
    const cityRegion = makeCityRegion(city);
    setSearchArea(cityRegion);
    setMapViewArea(cityRegion);
  }, [city.key]);

  useEffect(
    () => () => {
      placeSearchController.current?.abort();
      citySearchController.current?.abort();
    },
    [],
  );

  const localTime = useMemo(() => {
    try {
      return new Intl.DateTimeFormat('ko-KR', {
        timeZone: city.timezone,
        dateStyle: 'full',
        timeStyle: 'short',
      }).format(clock);
    } catch {
      return clock.toLocaleString('ko-KR');
    }
  }, [city.timezone, clock]);

  const current = weather?.current;
  const hourly = weather?.hourly;
  const daily = weather?.daily;
  const cityKey = city.key;
  const weatherTip = useMemo(() => {
    if (!current) return '날씨 정보를 불러오면 오늘의 여행 팁을 확인할 수 있어요.';
    if ([51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99].includes(current.weather_code)) {
      return '비나 소나기에 대비해 우산을 챙기세요. 실내 일정도 함께 준비하면 좋아요.';
    }
    if (current.temperature_2m >= 28) return '더운 날씨예요. 통풍이 잘되는 옷과 물을 준비하세요.';
    if (current.temperature_2m <= 7) return '쌀쌀한 날씨예요. 따뜻한 외투를 챙기세요.';
    return '가벼운 겉옷을 챙기고 야외 일정을 즐겨보세요.';
  }, [current]);

  async function searchCity(event) {
    event.preventDefault();
    const term = cityQuery.trim();
    if (!term) return;
    if (term.replace(/,.*$/, '').trim().length < 2) {
      setCityError('도시 이름을 두 글자 이상 입력해 주세요.');
      return;
    }

    citySearchController.current?.abort();
    const controller = new AbortController();
    citySearchController.current = controller;
    const sequence = ++citySearchSequence.current;
    setCityError('');
    setCityMatches([]);

    try {
      const params = new URLSearchParams({
        name: term,
        count: '12',
        language: 'ko',
        format: 'json',
      });
      const data = await fetchJson(
        `https://geocoding-api.open-meteo.com/v1/search?${params.toString()}`,
        {},
        controller.signal,
        10_000,
      );

      if (controller.signal.aborted || sequence !== citySearchSequence.current) return;
      const matches = data.results || [];
      setCityMatches(matches);
      if (!matches.length) setCityError('검색 결과가 없습니다. 다른 도시 이름을 입력해 주세요.');
    } catch (error) {
      if (error.name !== 'AbortError' && sequence === citySearchSequence.current) {
        setCityError('도시 검색에 실패했습니다. 잠시 후 다시 시도해 주세요.');
      }
    }
  }

  function chooseCity(match) {
    const selected = {
      name: match.name,
      country: match.country || '',
      country_code: match.country_code || '',
      latitude: Number(match.latitude),
      longitude: Number(match.longitude),
      timezone: match.timezone || 'UTC',
    };
    selected.key = makeCityKey(selected);
    setCity(selected);
    setCityMatches([]);
    setCityQuery('');
    setCityError('');
    setTab('weather');
  }

  function toggleFavorite() {
    setFavorites((previous) =>
      previous.some((item) => item.key === cityKey)
        ? previous.filter((item) => item.key !== cityKey)
        : [...previous, city],
    );
  }

  function addToComparison(targetCity = city) {
    setComparison((previous) => {
      if (previous.some((item) => item.key === targetCity.key)) return previous;
      return [...previous, targetCity].slice(-3);
    });
  }

  function cachePlaces(key, value) {
    const cache = placeCache.current;
    cache.delete(key);
    cache.set(key, { ...value, savedAt: Date.now() });
    while (cache.size > CACHE_MAX_ITEMS) {
      cache.delete(cache.keys().next().value);
    }
  }

  async function searchPlaces(rawQuery = placeQuery, region = searchArea, category = placeCategory) {
    const term = cleanSearchText(rawQuery);
    const cacheKey = `${city.key}|${region.key}|${category}|${term.toLocaleLowerCase() || 'nearby'}`;

    if (
      activePlaceSearchKey.current === cacheKey &&
      placeSearchController.current &&
      !placeSearchController.current.signal.aborted
    ) return;

    placeSearchController.current?.abort();
    const controller = new AbortController();
    placeSearchController.current = controller;
    activePlaceSearchKey.current = cacheKey;
    const sequence = ++placeSearchSequence.current;

    setPlaceBusy(true);
    setPlaceError('');
    setPlaceNotice('');

    const cached = placeCache.current.get(cacheKey);
    if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS) {
      setPlaces(cached.places);
      setPlaceSource(cached.source);
      setPlaceNotice(cached.notice || '');
      setFocusedPlace(cached.places[0] || null);
      setPlaceBusy(false);
      activePlaceSearchKey.current = '';
      return;
    }

    try {
      let results = [];
      let source = '';
      let notice = '';
      let overpassFailed = false;

      try {
        results = await searchOverpass(term, region, category, controller.signal);
        if (results.length) source = 'OpenStreetMap · Overpass';
      } catch (error) {
        if (controller.signal.aborted) return;
        overpassFailed = true;
      }

      if (controller.signal.aborted || sequence !== placeSearchSequence.current) return;

      if (!results.length) {
        try {
          results = await searchPhotonFallback(term, region, category, controller.signal);
          if (results.length) {
            source = 'OpenStreetMap · Photon';
            notice = overpassFailed
              ? 'Overpass 응답이 지연되어 Photon으로 다시 검색했습니다.'
              : 'Overpass에서 찾지 못해 Photon 검색 결과를 표시합니다.';
          }
        } catch (error) {
          if (controller.signal.aborted) return;
          setPlaces([]);
          setPlaceSource('');
          setPlaceError('장소 검색 서버가 응답하지 않았습니다. 날씨와 지도는 계속 사용할 수 있어요. 잠시 후 다시 시도해 주세요.');
          return;
        }
      }

      if (controller.signal.aborted || sequence !== placeSearchSequence.current) return;

      if (!results.length && overpassFailed) {
        setPlaceError('검색 서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.');
        setPlaces([]);
        setPlaceSource('');
        return;
      }

      if (!results.length) {
        notice = '검색 결과가 없습니다. 검색어를 바꾸거나 지도를 다른 지역으로 옮겨 보세요.';
      }

      setPlaces(results);
      setPlaceSource(source);
      setPlaceNotice(notice);
      setFocusedPlace(results[0] || null);
      cachePlaces(cacheKey, { places: results, source, notice });
    } catch (error) {
      if (!controller.signal.aborted && sequence === placeSearchSequence.current) {
        setPlaceError('장소를 검색하지 못했습니다. 잠시 후 다시 시도해 주세요.');
      }
    } finally {
      if (!controller.signal.aborted && sequence === placeSearchSequence.current) {
        setPlaceBusy(false);
        activePlaceSearchKey.current = '';
      }
    }
  }

  function useBrandSuggestion(brand) {
    setPlaceQuery(brand);
    const region = mapAreaChanged ? mapViewArea : searchArea;
    setSearchArea(region);
    searchPlaces(brand, region, placeCategory);
  }

  function choosePlaceCategory(category) {
    setPlaceCategory(category);
    setPlaceQuery('');
    const region = mapAreaChanged ? mapViewArea : searchArea;
    setSearchArea(region);
    searchPlaces('', region, category);
  }

  function submitPlaceSearch(event) {
    event.preventDefault();
    const region = mapAreaChanged ? mapViewArea : searchArea;
    setSearchArea(region);
    searchPlaces(placeQuery, region, placeCategory);
  }

  function searchVisibleMapArea() {
    setSearchArea(mapViewArea);
    searchPlaces(placeQuery, mapViewArea, placeCategory);
  }

  const comparisonEmpty = comparison.length === 0;
  const mapAreaChanged = !sameRegion(mapViewArea, searchArea);
  const searchRadiusKm = Math.max(0.5, searchArea.radiusMeters / 1000);

  return (
    <div className="shell">
      <header className="site-header">
        <a className="brand" href="#top" aria-label="GlobeMate 홈">
          <span className="brand-mark" aria-hidden="true">G</span>
          <span>GlobeMate</span>
        </a>

        <nav aria-label="주요 메뉴">
          <button
            className={tab === 'weather' ? 'on' : ''}
            onClick={() => setTab('weather')}
          >
            날씨와 장소
          </button>
          <button
            className={tab === 'compare' ? 'on' : ''}
            onClick={() => setTab('compare')}
          >
            도시 비교
          </button>
        </nav>

        <form className="city-search" onSubmit={searchCity}>
          <label className="sr-only" htmlFor="city-search-input">전 세계 도시 검색</label>
          <input
            id="city-search-input"
            value={cityQuery}
            onChange={(event) => setCityQuery(event.target.value)}
            placeholder="전 세계 도시 검색 (예: Tokyo, Japan)"
            autoComplete="off"
          />
          <button type="submit">검색</button>
        </form>
      </header>

      <main id="top">
        <section className="intro">
          <div>
            <p className="eyebrow">YOUR WORLD, YOUR WEATHER</p>
            <h1>어디로 떠나볼까요?</h1>
            <p className="intro-copy">전 세계 도시의 날씨를 확인하고 여행지 주변 장소를 탐색하세요.</p>
          </div>
          <div className="local-clock" aria-label={`${city.name} 현지 시간`}>
            <span>LOCAL TIME <b>{city.name.toUpperCase()}</b></span>
            <strong>{localTime}</strong>
          </div>
        </section>

        {cityMatches.length > 0 && (
          <section className="city-results panel" aria-label="도시 검색 결과">
            <div className="section-heading-row">
              <div>
                <p className="eyebrow">CITY SEARCH</p>
                <h2>도시를 선택하세요</h2>
              </div>
              <button className="text-button" onClick={() => setCityMatches([])}>닫기</button>
            </div>
            <div className="city-result-list">
              {cityMatches.map((match) => (
                <button key={`${match.id}-${match.latitude}`} onClick={() => chooseCity(match)}>
                  <strong>{match.name}</strong>
                  <span>{[match.admin1, match.country].filter(Boolean).join(', ')}</span>
                </button>
              ))}
            </div>
          </section>
        )}
        {cityError && <p className="notice notice-error" role="alert">{cityError}</p>}

        {tab === 'weather' ? (
          <>
            <section className="dashboard-grid" aria-label="현재 날씨와 장소 탐색">
              <div className="weather-column">
                <section className="current-weather">
                  <div className="current-weather-copy">
                    <p className="eyebrow">CURRENT WEATHER</p>
                    <h2>{city.name}<span>{city.country ? ` · ${city.country}` : ''}</span></h2>
                    <div className="current-reading">
                      <strong>{current ? `${Math.round(current.temperature_2m)}°` : '--°'}</strong>
                      <span aria-hidden="true">{current ? weatherEmoji(current.weather_code) : '🌍'}</span>
                    </div>
                    <p className="weather-condition">
                      {current
                        ? `${weatherNames[current.weather_code] || '날씨 정보'} · 체감 ${Math.round(current.apparent_temperature)}°C`
                        : weatherBusy
                          ? '날씨 정보를 불러오는 중입니다.'
                          : '날씨 정보를 확인할 수 없습니다.'}
                    </p>
                    <div className="weather-actions">
                      <button className="light-button" onClick={toggleFavorite}>
                        {favorites.some((item) => item.key === cityKey) ? '★ 즐겨찾기 해제' : '☆ 즐겨찾기 추가'}
                      </button>
                      <button className="ghost-button" onClick={() => addToComparison()}>
                        + 도시 비교
                      </button>
                    </div>
                  </div>
                  <div className="weather-sun" aria-hidden="true">{current ? weatherEmoji(current.weather_code) : '☁️'}</div>
                </section>

                <div className="weather-metrics" aria-label="현재 기상 지표">
                  <article className="metric panel">
                    <span>습도</span>
                    <strong>{current ? `${current.relative_humidity_2m}%` : '--'}</strong>
                  </article>
                  <article className="metric panel">
                    <span>풍속</span>
                    <strong>{current ? `${Math.round(current.wind_speed_10m)} km/h` : '--'}</strong>
                  </article>
                  <article className="metric panel">
                    <span>강수량</span>
                    <strong>{current ? `${current.precipitation} mm` : '--'}</strong>
                  </article>
                  <article className="metric panel">
                    <span>체감 온도</span>
                    <strong>{current ? `${Math.round(current.apparent_temperature)}°` : '--'}</strong>
                  </article>
                </div>
                {weatherError && <p className="notice notice-error" role="alert">{weatherError}</p>}
              </div>

              <section className="places-panel panel" aria-labelledby="places-title">
                <div className="places-heading">
                  <div>
                    <p className="eyebrow">LOCAL DISCOVERY</p>
                    <h2 id="places-title">여행지 주변 추천</h2>
                    <p>{searchArea.source === 'city'
                      ? `${city.name} 중심 반경 ${searchRadiusKm.toFixed(0)}km`
                      : `현재 지도 영역 중심 반경 ${searchRadiusKm.toFixed(1)}km`}</p>
                  </div>
                  <span className="free-data-badge">무료 공개 데이터</span>
                </div>

                <form
                  className="place-search-form"
                  onSubmit={submitPlaceSearch}
                >
                  <label className="sr-only" htmlFor="place-search-input">브랜드 또는 상호명 검색</label>
                  <input
                    id="place-search-input"
                    value={placeQuery}
                    onChange={(event) => setPlaceQuery(event.target.value)}
                    placeholder="브랜드 또는 장소명 (예: 이디야, 박물관)"
                    maxLength={80}
                  />
                  <button type="submit">
                    {placeBusy ? <><span className="spinner" /> 새 검색</> : '검색'}
                  </button>
                </form>

                <div className="place-categories" aria-label="장소 추천 카테고리">
                  {PLACE_CATEGORIES.map((category) => (
                    <button
                      key={category.id}
                      className={placeCategory === category.id ? 'selected' : ''}
                      onClick={() => choosePlaceCategory(category.id)}
                    >
                      {category.label}
                    </button>
                  ))}
                </div>
                <div className="brand-shortcuts" aria-label="브랜드 빠른 검색">
                  <span>브랜드 검색</span>
                  {['이디야', '빽다방', '스타벅스'].map((brand) => (
                    <button key={brand} onClick={() => useBrandSuggestion(brand)}>{brand}</button>
                  ))}
                </div>

                {placeError && <p className="notice notice-error" role="alert">{placeError}</p>}
                {placeNotice && <p className="notice notice-info" role="status">{placeNotice}</p>}

                <div className="places-map-layout">
                  <div className="map-frame" aria-label={`${city.name} 주변 지도`}>
                    <MapContainer
                      key={city.key}
                      center={[city.latitude, city.longitude]}
                      zoom={13}
                      minZoom={3}
                      maxZoom={19}
                      scrollWheelZoom
                    >
                      <TileLayer
                        attribution='&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
                        url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
                        maxZoom={19}
                      />
                      <MapFocus point={focusedPlace} />
                      <MapRegionWatcher onChange={updateMapViewArea} />
                      <Marker position={[city.latitude, city.longitude]} icon={markerIcon}>
                        <Popup>{city.name} 중심</Popup>
                      </Marker>
                      {places.map((place) => (
                        <Marker
                          key={place.id}
                          position={[place.latitude, place.longitude]}
                          icon={markerIcon}
                          eventHandlers={{ click: () => setFocusedPlace(place) }}
                        >
                          <Popup>
                            <div className="map-popup">
                              <strong>{place.name}</strong>
                              <span>{place.type}</span>
                              <span>{place.address || '주소 정보가 등록되지 않았습니다.'}</span>
                              <OpenStreetMapLink place={place} />
                            </div>
                          </Popup>
                        </Marker>
                      ))}
                    </MapContainer>
                    {mapAreaChanged && (
                      <button className="map-area-search" onClick={searchVisibleMapArea}>
                        이 영역에서 다시 검색
                      </button>
                    )}
                    {placeBusy && <div className="map-loading">장소를 찾고 있어요</div>}
                  </div>

                  <div className="place-results" aria-live="polite">
                    <div className="results-heading">
                      <strong>검색 결과</strong>
                      <span>{places.length}곳</span>
                    </div>
                    {places.length > 0 ? (
                      <div className="place-result-list">
                        {places.map((place, index) => (
                          <button
                            className={`place-result ${focusedPlace?.id === place.id ? 'selected' : ''}`}
                            key={place.id}
                            onClick={() => setFocusedPlace(place)}
                          >
                            <span className="result-index">{String(index + 1).padStart(2, '0')}</span>
                            <span className="result-copy">
                              <strong>{place.name}</strong>
                              <span>{place.address || place.type}</span>
                            </span>
                            <span className="result-chevron" aria-hidden="true">↗</span>
                          </button>
                        ))}
                      </div>
                    ) : (
                      <div className="empty-results">
                        {placeBusy ? '검색이 끝나면 결과가 여기에 표시됩니다.' : '검색어를 입력하거나 카페·음식점 검색을 선택하세요.'}
                      </div>
                    )}
                    {placeSource && <p className="data-source">검색 출처: {placeSource}</p>}
                  </div>
                </div>
                <p className="map-attribution-note">지도와 장소 정보는 OpenStreetMap 공개 데이터를 사용합니다. 결과는 등록 정보와 검색 지역에 따라 달라질 수 있습니다.</p>
              </section>
            </section>

            <section className="forecast-grid" aria-label="날씨 예보">
              <section className="panel forecast-panel">
                <div className="section-heading-row">
                  <div>
                    <p className="eyebrow">HOURLY FORECAST</p>
                    <h2>시간별 예보</h2>
                  </div>
                  <span className="forecast-caption">현지 시간 기준</span>
                </div>
                <div className="hourly-list">
                  {hourly
                    ? hourly.time.slice(0, 24).filter((_, index) => index % 3 === 0).map((time) => {
                        const index = hourly.time.indexOf(time);
                        const label = new Date(time).toLocaleTimeString('ko-KR', {
                          hour: '2-digit',
                          hour12: false,
                          timeZone: city.timezone,
                        });
                        return (
                          <div className="hour-item" key={time}>
                            <span>{label}</span>
                            <b aria-hidden="true">{weatherEmoji(hourly.weather_code[index])}</b>
                            <strong>{Math.round(hourly.temperature_2m[index])}°</strong>
                            <small>강수 {hourly.precipitation_probability?.[index] ?? '--'}%</small>
                          </div>
                        );
                      })
                    : <p className="muted">{weatherBusy ? '예보를 불러오는 중입니다.' : '시간별 예보를 표시할 수 없습니다.'}</p>}
                </div>
              </section>

              <section className="panel tip-panel">
                <p className="eyebrow">TRAVEL INSIGHT</p>
                <h2>오늘의 여행 팁</h2>
                <p>{weatherTip}</p>
                <span className="tip-mark" aria-hidden="true">✦</span>
              </section>
            </section>

            <section className="panel weekly-panel">
              <div className="section-heading-row">
                <div>
                  <p className="eyebrow">7-DAY OUTLOOK</p>
                  <h2>주간 날씨 예보</h2>
                </div>
                <span className="forecast-caption">최고 기온 / 최저 기온</span>
              </div>
              <div className="weekly-list">
                {daily
                  ? daily.time.map((day, index) => (
                      <div className="day-item" key={day}>
                        <span>{index === 0 ? '오늘' : new Date(`${day}T12:00:00`).toLocaleDateString('ko-KR', { weekday: 'short' })}</span>
                        <b aria-hidden="true">{weatherEmoji(daily.weather_code[index])}</b>
                        <strong>{Math.round(daily.temperature_2m_max[index])}° / {Math.round(daily.temperature_2m_min[index])}°</strong>
                      </div>
                    ))
                  : <p className="muted">{weatherBusy ? '주간 예보를 불러오는 중입니다.' : '주간 예보를 표시할 수 없습니다.'}</p>}
              </div>
            </section>

            <section className="bottom-grid">
              <section className="panel saved-panel">
                <div className="section-heading-row">
                  <div>
                    <p className="eyebrow">SAVED CITIES</p>
                    <h2>즐겨찾기 도시</h2>
                  </div>
                  <span className="count-badge">{favorites.length}</span>
                </div>
                {favorites.length ? (
                  <div className="saved-list">
                    {favorites.map((favorite) => (
                      <div className="saved-city" key={favorite.key}>
                        <button className="saved-city-name" onClick={() => setCity(favorite)}>
                          <strong>{favorite.name}</strong>
                          <span>{favorite.country}</span>
                        </button>
                        <button
                          className="icon-button"
                          aria-label={`${favorite.name} 비교에 추가`}
                          onClick={() => addToComparison(favorite)}
                        >
                          +
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="muted">도시 날씨 카드에서 ☆를 눌러 즐겨찾기에 추가하세요.</p>
                )}
              </section>

              <section className="panel app-note-panel">
                <p className="eyebrow">GLOBEMATE</p>
                <h2>날씨를 알고, 여행을 더 가깝게</h2>
                <p>도시 정보와 주변 장소를 한 화면에서 확인할 수 있도록 구성했습니다.</p>
                <button className="text-button" onClick={() => setTab('compare')}>
                  도시 비교 열기 <span aria-hidden="true">↗</span>
                </button>
              </section>
            </section>
          </>
        ) : (
          <section className="panel comparison-panel">
            <div className="section-heading-row">
              <div>
                <p className="eyebrow">CITY COMPARISON</p>
                <h2>도시 날씨 비교</h2>
                <p className="intro-copy">날씨 화면에서 추가한 도시를 나란히 확인합니다.</p>
              </div>
              <button className="text-button" onClick={() => setTab('weather')}>날씨와 장소로 돌아가기</button>
            </div>
            {comparisonEmpty ? (
              <div className="comparison-empty">
                <span aria-hidden="true">＋</span>
                <p>아직 비교할 도시가 없습니다.</p>
                <button className="primary-link-button" onClick={() => setTab('weather')}>도시 추가하기</button>
              </div>
            ) : (
              <div className="comparison-list">
                {comparison.map((item) => (
                  <article className="comparison-city" key={item.key}>
                    <button
                      className="remove-city"
                      aria-label={`${item.name} 비교에서 제거`}
                      onClick={() => setComparison((previous) => previous.filter((entry) => entry.key !== item.key))}
                    >
                      ×
                    </button>
                    <p className="eyebrow">CITY</p>
                    <h3>{item.name}</h3>
                    <p>{item.country || '국가 정보 없음'}</p>
                    <span>{item.latitude.toFixed(2)}, {item.longitude.toFixed(2)}</span>
                    <button className="text-button" onClick={() => { setCity(item); setTab('weather'); }}>
                      이 도시 보기
                    </button>
                  </article>
                ))}
              </div>
            )}
            <p className="comparison-footnote">도시 비교 기능은 선택한 도시를 빠르게 전환해 날씨를 확인하도록 지원합니다.</p>
          </section>
        )}
      </main>

      <footer>
        <span>GlobeMate</span>
        <span>Explore the world</span>
      </footer>
    </div>
  );
}
