// The map behind the driver screens. The pages keep working when it cannot load.
const ROUTES = 'https://router.project-osrm.org';
const EAST_RAND = [-26.2, 28.28];

let loading = null;
function loadLeaflet() {
  return loading ||= new Promise((resolve, reject) => {
    const css = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css' });
    const js = Object.assign(document.createElement('script'), { src: 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js', onload: resolve, onerror: reject });
    document.head.append(css, js);
  });
}

// [lat, lng], or null when we do not have it
export const point = (lat, lng) => (Number.isFinite(lat) && Number.isFinite(lng) ? [lat, lng] : null);

export function metres(a, b) {
  const r = Math.PI / 180;
  const h = Math.sin((b[0] - a[0]) * r / 2) ** 2 + Math.cos(a[0] * r) * Math.cos(b[0] * r) * Math.sin((b[1] - a[1]) * r / 2) ** 2;
  return 12742000 * Math.asin(Math.sqrt(h));
}

// The way by road, or null
export async function road(from, to) {
  if (!from || !to) return null;
  try {
    const r = await fetch(`${ROUTES}/route/v1/driving/${from[1]},${from[0]};${to[1]},${to[0]}?overview=full&geometries=geojson`, { signal: AbortSignal.timeout(8000) });
    const way = (await r.json()).routes?.[0];
    return way ? { line: way.geometry.coordinates.map(([lng, lat]) => [lat, lng]), km: way.distance / 1000, min: Math.max(1, Math.round(way.duration / 60)) } : null;
  } catch (e) { return null; }
}

export const kmText = (km) => (km < 10 ? `${km.toFixed(1)} km` : `${Math.round(km)} km`);

// cover() says how many pixels at the top and bottom lie under cards
export async function openMap(box, cover) {
  try { await loadLeaflet(); } catch (e) { return null; }
  const L = window.L;
  const map = L.map(box, { zoomControl: false, attributionControl: false }).setView(EAST_RAND, 11);
  L.control.attribution({ position: 'bottomright', prefix: false }).addTo(map);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap' }).addTo(map);
  const layer = L.layerGroup().addTo(map);
  const pin = (className, html, size) => L.divIcon({ className, html, iconSize: [size, size] });
  const ME = pin('', '<svg viewBox="0 0 40 40" width="40" height="40"><circle cx="20" cy="20" r="18" fill="#fff" stroke="#131a28" stroke-width="2"/><path d="M20 9l8 20-8-5-8 5z" fill="#131a28"/></svg>', 40);
  const PICKUP = pin('', '<svg viewBox="0 0 30 30" width="30" height="30"><circle cx="15" cy="15" r="11" fill="#ff7a1a" stroke="#fff" stroke-width="5"/></svg>', 30);
  const DROPOFF = pin('', '<svg viewBox="0 0 30 30" width="30" height="30"><rect x="4" y="4" width="22" height="22" rx="4" fill="#131a28" stroke="#fff" stroke-width="5"/></svg>', 30);
  let me = null;
  let points = [];

  function fit() {
    map.invalidateSize({ animate: false });
    const { top, bottom } = cover();
    box.querySelector('.leaflet-bottom.leaflet-right').style.bottom = `${bottom}px`; // keep the map credit in sight
    const free = innerHeight - top - bottom;
    if (points.length === 1 || (points.length && free < 130)) { // no room for a whole route
      map.setView(points[0], 14, { animate: false });
      map.panBy([0, (bottom - top) / 2], { animate: false });
    } else if (points.length) {
      const edge = Math.min(28, free / 6);
      map.fitBounds(points, { paddingTopLeft: [36, top + edge], paddingBottomRight: [36, bottom + edge], maxZoom: 15, animate: false });
    }
  }
  addEventListener('resize', fit);

  return {
    fit,
    // Only moves the driver
    move(pos) { if (me && pos) me.setLatLng(pos); },
    // ways: [{ line, dashed }]
    draw({ at, pickup, dropoff, ways = [] }) {
      layer.clearLayers();
      for (const w of ways) {
        L.polyline(w.line, { color: '#fff', weight: 10, opacity: 0.9 }).addTo(layer);
        L.polyline(w.line, { color: w.dashed ? '#4a5468' : '#131a28', weight: 6, dashArray: w.dashed ? '1 11' : null }).addTo(layer);
      }
      if (pickup) L.marker(pickup, { icon: PICKUP, interactive: false, keyboard: false }).addTo(layer);
      if (dropoff) L.marker(dropoff, { icon: DROPOFF, interactive: false, keyboard: false }).addTo(layer);
      me = at ? L.marker(at, { icon: ME, interactive: false, keyboard: false, zIndexOffset: 500 }).addTo(layer) : null;
      points = [at, pickup, dropoff, ...ways.flatMap((w) => w.line)].filter(Boolean);
      fit();
    },
  };
}
