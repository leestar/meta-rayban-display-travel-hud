// Google-backed reverse-geocoding.
//
// Two calls in parallel per lookup:
//   1. Geocoding API      → city / region / country (structured address parts)
//   2. Places API (New)   → closest establishment name (used as placeName when
//      :searchNearby        we're within 30 m of a real POI)
//
// Returns the same shape lib/nominatim.js used to so callers don't change:
//   { placeName, city, region, country, countryCode, scale }
// where scale ∈ 'spot' | 'block' | 'neighborhood' | 'district'.

const KEY = process.env.GOOGLE_MAPS_API_KEY;
const GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const NEARBY_URL  = 'https://places.googleapis.com/v1/places:searchNearby';
const SPOT_RADIUS_M = 30;
const NEARBY_RADIUS_M = 80;            // tighter probe = cheaper, still covers the spot case

async function fetchGeocode(url) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`google geocode http ${r.status}`);
  const j = await r.json();
  if (j.status && j.status !== 'OK' && j.status !== 'ZERO_RESULTS') {
    throw new Error(`google geocode ${j.status}: ${j.error_message || ''}`);
  }
  return j;
}

async function fetchNearby(lat, lng) {
  const r = await fetch(NEARBY_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': KEY,
      // Field mask is mandatory in Places API (New); narrower mask = lower billing tier.
      'X-Goog-FieldMask': 'places.displayName,places.location,places.types',
    },
    body: JSON.stringify({
      maxResultCount: 10,
      rankPreference: 'DISTANCE',
      locationRestriction: { circle: { center: { latitude: lat, longitude: lng }, radius: NEARBY_RADIUS_M } },
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`google places http ${r.status}: ${body.slice(0, 200)}`);
  }
  return r.json();
}

function findComponent(comps, type) {
  return comps?.find((c) => c.types?.includes(type));
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dphi = toRad(lat2 - lat1);
  const dlam = toRad(lon2 - lon1);
  const a =
    Math.sin(dphi / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dlam / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export async function reverseGeocode(lat, lng) {
  if (!KEY) throw new Error('GOOGLE_MAPS_API_KEY not set');

  const [gc, near] = await Promise.all([
    fetchGeocode(`${GEOCODE_URL}?latlng=${lat},${lng}&key=${KEY}`),
    fetchNearby(lat, lng),
  ]);

  // --- Extract administrative components from the Geocoding result. ---
  let city = '', region = '', country = '', countryCode = '';
  for (const r of gc.results || []) {
    for (const c of r.address_components || []) {
      if (!city && c.types.includes('locality')) city = c.long_name;
      if (!region && c.types.includes('administrative_area_level_1')) region = c.long_name;
      if (!country && c.types.includes('country')) {
        country = c.long_name;
        countryCode = (c.short_name || '').toUpperCase();
      }
    }
    if (city && region && country) break;
  }
  if (!city) {
    // Rural / unincorporated fallback.
    for (const r of gc.results || []) {
      const c =
        findComponent(r.address_components, 'sublocality_level_1') ||
        findComponent(r.address_components, 'postal_town') ||
        findComponent(r.address_components, 'administrative_area_level_2');
      if (c) { city = c.long_name; break; }
    }
  }
  if (!city) city = 'this area';

  // --- "Are we standing inside a named POI?" (Places API New) ---
  const places = (near.places || [])
    .filter((p) => p.location && !(p.types || []).includes('locality'))
    .map((p) => ({
      name: p.displayName?.text || p.displayName || '',
      dist: haversine(lat, lng, p.location.latitude, p.location.longitude),
    }))
    .filter((p) => p.name)
    .sort((a, b) => a.dist - b.dist);

  if (places.length && places[0].dist <= SPOT_RADIUS_M) {
    return { placeName: places[0].name, city, region, country, countryCode, scale: 'spot' };
  }

  // --- Otherwise walk the Geocoding result types narrowest→broadest. ---
  // 'premise' / 'point_of_interest' aren't reliable for placeName here — for
  // residential addresses they surface as house-number components ('232'),
  // not POI names. Real POIs come from the Places Nearby probe above.
  const PREF = [
    ['route',        'block'],
    ['neighborhood', 'neighborhood'],
    ['sublocality',  'neighborhood'],
    ['locality',     'district'],
  ];
  for (const [type, scale] of PREF) {
    for (const r of gc.results || []) {
      if (!r.types?.includes(type)) continue;
      const c = findComponent(r.address_components, type);
      if (c) return { placeName: c.long_name, city, region, country, countryCode, scale };
    }
  }

  const fallback = gc.results?.[0]?.formatted_address?.split(',')[0] || 'this area';
  return { placeName: fallback, city, region, country, countryCode, scale: 'district' };
}

export function geocoderAvailable() {
  return !!KEY;
}
