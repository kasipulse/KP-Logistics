// Small helpers shared by the sign-up page and the checklist.
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const VEHICLES = { bakkie: 'Open bakkie', closedbakkie: 'Canopy bakkie', panelvan: 'Panel van' };

// What we expect of a vehicle. Shown to drivers before they pay for any test.
export const STANDARD = ['No rust holes, sharp edges or loose panels', 'All lights working and no cracked glass', 'Tyres in good condition', 'A clean, dry and solid loading area'];

export const input = (key, label, value, { type = 'text', auto = 'off', hint = '', mode = '', max = '' } = {}) =>
  `<label class="f">${label}<input id="${key}" data-k="${key}" type="${type}" autocomplete="${auto}" placeholder="${esc(hint)}" ${mode ? `inputmode="${mode}"` : ''} ${max ? `maxlength="${max}"` : ''} value="${esc(value)}"></label>`;
export const check = (key, label, on) => `<label class="ck"><input type="checkbox" id="${key}" data-k="${key}" ${on ? 'checked' : ''}><span>${label}</span></label>`;
export const option = (key, value, label, on) => `<button type="button" class="opt" data-a="opt" data-k="${key}" data-v="${esc(value)}" aria-pressed="${!!on}">${label}</button>`;

export function truck(v) {
  const wheel = (x) => `<circle cx="${x}" cy="162" r="21" fill="#131a28"/><circle cx="${x}" cy="162" r="10" fill="#cfd4dd"/><circle cx="${x}" cy="162" r="3.5" fill="#131a28"/>`;
  const cab = '<path d="M205 160V84q1-9 11-9h46q9 0 15 8l21 29 40 8q11 3 11 14v26z" fill="#fff"/><path d="M205 136h144v24H205z" fill="#dfe3ea"/><path d="M217 86h42l20 26h-62z" fill="#26324a"/><path d="M217 86h20l-14 26h-6z" fill="#4a5a7c"/><path d="M222 124h16" stroke="#8e97a8" stroke-width="4" stroke-linecap="round"/>';
  const bed = '<path d="M58 112h148v48H58z" fill="#fff"/><path d="M58 136h148v24H58z" fill="#dfe3ea"/><path d="M58 112h148v6H58z" fill="#26324a"/>';
  const load = '<path d="M140 50h44v63h-44z" fill="#e9edf3"/><path d="M172 50h12v63h-12z" fill="#c4cbd8"/><path d="M140 72h44" stroke="#8e97a8" stroke-width="2"/><path d="M146 58v9M146 78v14" stroke="#26324a" stroke-width="3" stroke-linecap="round"/><path d="M70 112V88q0-9 9-9h42q9 0 9 9v24z" fill="#7a2e0a"/><path d="M66 113V97q0-6 7-6t7 6v5h40v-5q0-6 7-6t7 6v16z" fill="#5c2106"/>';
  const canopy = '<path d="M62 113l8-34q1-4 6-4h130v38z" fill="#26324a"/><path d="M80 84h50v20H75zM138 84h58v20h-58z" fill="#4a5a7c"/>';
  const van = '<path d="M58 160V60q0-10 10-10h196q11 0 18 9l31 49 26 9q11 3 11 14v29z" fill="#fff"/><path d="M58 136h292v24H58z" fill="#dfe3ea"/><path d="M248 66h16l27 42h-43z" fill="#26324a"/><path d="M236 60v96M150 60v96" stroke="#c4cbd8" stroke-width="2"/><text x="102" y="112" font-family="Archivo,Arial" font-weight="800" font-size="34" fill="#ff7a1a" text-anchor="middle">KP</text>';
  return `<svg viewBox="0 0 400 196" role="img" aria-label="${VEHICLES[v]} on the road"><circle cx="318" cy="58" r="34" fill="#ffd9a8"/><path d="M0 176V122h26V96h24v26h20V84h30v38h34V70h6V34h6v36h6v52h40V98h28v24h40V88h24v34h36v-18h30v18h50v54z" fill="#f06405"/><path d="M0 176h400v20H0z" fill="#26324a"/><path d="M10 187h380" stroke="#ffd9a8" stroke-width="3" stroke-dasharray="26 20"/><ellipse cx="204" cy="181" rx="156" ry="5" fill="#131a28" opacity=".5"/>${v === 'panelvan' ? van : (v === 'bakkie' ? load : canopy) + bed + cab}<path d="M341 126h9v12h-9z" fill="#ffd9a8"/><path d="M57 124h6v14h-6z" fill="#b3261e"/>${wheel(108)}${wheel(300)}</svg>`;
}
