// Single source of truth for prices. The browser shows an estimate; this decides what is charged.
const COMMISSION_RATE = 0.12;
const RETURN_BASE_FACTOR = 0.5;
const HELPER_FEE = 200;
const MAX_HELPERS = 10;
const BASE_PRICES = { bakkie: 350, closedbakkie: 400, panelvan: 520, medtruck: 890, '8ton': 2200, '8tonside': 2500, flatbed: 3000, towtruck: 1800 };
const WEIGHT_PREMIUMS = { base: 0, medium: 150, heavy: 350, bulk: 600 };
// Rand per litre. Update monthly in Render with FUEL_PRICE_PETROL and FUEL_PRICE_DIESEL; these are the December 2026 inland prices.
function fuelPrice(name, fallback) {
  if (!process.env[name]) return fallback;
  const price = Number(process.env[name]);
  if (price >= 10 && price <= 100) return price;
  console.error(`[Fare] ${name} is not a valid price per litre, using R${fallback}`);
  return fallback;
}
const FUEL_PRICES = { petrol: fuelPrice('FUEL_PRICE_PETROL', 26.72), diesel: fuelPrice('FUEL_PRICE_DIESEL', 30.66) };
const FUEL_RATES = {
  petrol: { bakkie: 0.11, closedbakkie: 0.12, panelvan: 0.13, medtruck: 0.21, '8ton': 0.35, '8tonside': 0.38, flatbed: 0.42, towtruck: 0.30 },
  diesel: { bakkie: 0.08, closedbakkie: 0.09, panelvan: 0.10, medtruck: 0.16, '8ton': 0.35, '8tonside': 0.38, flatbed: 0.42, towtruck: 0.30 },
};
const DIESEL_VEHICLES = ['8ton', '8tonside', 'flatbed', 'towtruck'];
const ZONES = ['East Rand', 'Johannesburg', 'Pretoria', 'West Rand', 'Vaal'];

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

function fuelCost(vehicleType, km) {
  const fuelType = DIESEL_VEHICLES.includes(vehicleType) ? 'diesel' : 'petrol';
  return km * (FUEL_RATES[fuelType][vehicleType] || 0.11) * FUEL_PRICES[fuelType];
}

// Base price and fuel there and back, plus 12%. Load and helper fees are added after that, at the advertised price.
function calcBookingFare({ vehicleType, weightCategory, assistantCount, distanceKm }) {
  if (!has(BASE_PRICES, vehicleType)) throw new Error('Unknown vehicle type');
  if (!has(WEIGHT_PREMIUMS, weightCategory)) throw new Error('Unknown weight category');
  if (!Number.isInteger(assistantCount) || assistantCount < 0 || assistantCount > MAX_HELPERS) throw new Error('Bad helper count');
  if (!Number.isFinite(distanceKm) || distanceKm < 0) throw new Error('Bad distance');
  const transport = BASE_PRICES[vehicleType] + fuelCost(vehicleType, distanceKm * 2);
  const helperRand = assistantCount * HELPER_FEE;
  return { fareRand: Math.round(transport * (1 + COMMISSION_RATE)) + WEIGHT_PREMIUMS[weightCategory] + helperRand, helperRand };
}

// The driver gets helper money in full; commission is only on the rest. Older bookings have no helperRand.
function splitFare(tripFare, helperRand = 0) {
  const commission = Math.round((tripFare - helperRand) * COMMISSION_RATE * 100) / 100;
  return { helperRand, commission, tripNet: Math.round((tripFare - commission) * 100) / 100 };
}

function calcReturnFare(b) {
  const base = (BASE_PRICES[b.vehicleType] || 350) * RETURN_BASE_FACTOR;
  if (b.fuelBothWays) return Math.round(base); // the drive back is already in the fare
  const km = parseFloat(String(b.estimatedDistanceKm || '').replace(/[^0-9.]/g, '')) || 15;
  return Math.round(base + fuelCost(b.vehicleType, km));
}

// What the booking page needs to show the same price.
const fareConfig = () => ({
  basePrices: BASE_PRICES, weightPremiums: WEIGHT_PREMIUMS, helperFee: HELPER_FEE, commissionRate: COMMISSION_RATE,
  fuelPerKm: Object.fromEntries(Object.keys(BASE_PRICES).map((v) => [v, fuelCost(v, 1)])),
});

module.exports = { BASE_PRICES, WEIGHT_PREMIUMS, ZONES, MAX_HELPERS, has, calcBookingFare, splitFare, calcReturnFare, fareConfig };
