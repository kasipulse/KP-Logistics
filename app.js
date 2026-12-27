// Import Firebase SDKs
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, GoogleAuthProvider, signInWithPopup, onAuthStateChanged, signOut } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

const firebaseConfig = {
    apiKey: "AIzaSyABtMzUk8hZ0fJgPG3Osz2lQ64RkmBS3kw",
    authDomain: "kp-logistics-1a015.firebaseapp.com",
    projectId: "kp-logistics-1a015",
    storageBucket: "kp-logistics-1a015.firebasestorage.app",
    messagingSenderId: "334125590321",
    appId: "1:334125590321:web:2adf74f76c7a68c6ddb210"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const provider = new GoogleAuthProvider();

window.addEventListener("unhandledrejection", (event) => {
    console.error("UNHANDLED PROMISE REJECTION:", event.reason);
    alert("Something failed: " + (event.reason?.message || event.reason));
});

let currentUser = null;
let bookingDataToResume = null;
let calculatedDistanceKm = null; // unknown until a route is found: never guess a price
let distanceFor = '';
let distanceState = 'idle'; // idle, looking, found or failed

const loginModal = document.getElementById('loginModal');
const userSessionBanner = document.getElementById('userSessionBanner');
const userEmailDisplay = document.getElementById('userEmailDisplay');
const modalGoogleBtn = document.getElementById('modalGoogleBtn');
const bookingForm = document.getElementById('bookingForm');

function showLoginModal() { if (loginModal) loginModal.classList.remove('hidden'); }
window.closeLoginModal = function () { if (loginModal) loginModal.classList.add('hidden'); }
window.logoutUser = function () { signOut(auth); };

// --- LOGIN BUTTON (POPUP) ---
if (modalGoogleBtn) {
    modalGoogleBtn.addEventListener('click', () => {
        signInWithPopup(auth, provider)
            .then((result) => {
                console.log("Popup login success:", result.user.email);
            })
            .catch((error) => {
                console.error("Popup login error:", error);

                if (error.code === 'auth/popup-closed-by-user' ||
                    error.code === 'auth/cancelled-popup-request') {
                    // User closed popup — silent
                    return;
                }

                if (error.code === 'auth/popup-blocked') {
                    alert("Your browser blocked the login popup. Please allow popups for this site and try again.");
                } else if (error.code === 'auth/unauthorized-domain') {
                    alert("This domain is not authorized for Google login. Please contact support.");
                } else {
                    alert("Google login failed: " + error.message);
                }
            });
    });
}

// --- AUTH STATE ---
onAuthStateChanged(auth, (user) => {
    if (user) {
        currentUser = user;
        closeLoginModal();
        if (userSessionBanner) userSessionBanner.style.display = 'flex';
        if (userEmailDisplay) userEmailDisplay.textContent = user.email;

        const savedBooking = localStorage.getItem('pendingBooking');
        if (savedBooking) {
            const parsed = JSON.parse(savedBooking);
            localStorage.removeItem('pendingBooking');

            setTimeout(() => {
                try {
                    document.getElementById('pickup').value = parsed.pickup || '';
                    document.getElementById('dropoff').value = parsed.dropoff || '';
                    document.getElementById('bookingZone').value = parsed.zone || 'East Rand';
                    document.getElementById('phone').value = parsed.phone || '';
                    document.getElementById('assistantCount').value = parsed.assistantCount || 0;

                    const vRadio = document.querySelector(`input[name="vehicleType"][value="${parsed.vehicleType}"]`);
                    if (vRadio) vRadio.checked = true;

                    const wRadio = document.querySelector(`input[name="weightCategory"][value="${parsed.weightCategory}"]`);
                    if (wRadio) wRadio.checked = true;

                    processBooking(parsed);
                } catch (e) {
                    console.error("Resume booking error:", e);
                }
            }, 300);
        } else if (bookingDataToResume) {
            processBooking(bookingDataToResume);
            bookingDataToResume = null;
        }
    } else {
        currentUser = null;
        if (userSessionBanner) userSessionBanner.style.display = 'none';
    }
});

// --- PRICING & ROUTE ---
// Prices come from the server, so the estimate and the charge always use the same numbers.
let fareConfig = null;
fetch('/api/fare-config').then((r) => (r.ok ? r.json() : null)).then((config) => {
    fareConfig = config;
    updateEstimateDisplay();
}).catch((e) => console.error("Could not load prices:", e));

function getSelectedVehicle() {
    const selected = document.querySelector('input[name="vehicleType"]:checked');
    return selected ? selected.value : 'bakkie';
}
function getSelectedWeight() {
    const selected = document.querySelector('input[name="weightCategory"]:checked');
    return selected ? selected.value : 'base';
}

function browserDistance(pickup, dropoff) {
    return new Promise((resolve) => {
        if (typeof google === 'undefined' || !google.maps?.DistanceMatrixService) return resolve(null);
        setTimeout(() => resolve(null), 6000);
        new google.maps.DistanceMatrixService().getDistanceMatrix({
            origins: [pickup], destinations: [dropoff], travelMode: 'DRIVING',
            unitSystem: google.maps.UnitSystem.METRIC, region: 'za'
        }, (response, status) => {
            const result = status === 'OK' ? response.rows[0]?.elements[0] : null;
            resolve(result?.status === 'OK' ? result.distance.value / 1000 : null);
        });
    });
}

async function serverDistance(pickup, dropoff) {
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), 12000);
    try {
        const r = await fetch('/api/distance', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pickup, dropoff }), signal: stop.signal
        });
        return r.ok ? (await r.json()).distanceKm ?? null : null;
    } catch (e) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

function wantedRoute() {
    const pickup = document.getElementById('pickup').value.trim();
    const dropoff = document.getElementById('dropoff').value.trim();
    return pickup && dropoff ? `${pickup}|${dropoff}` : '';
}

window.calculateRouteDistance = async function () {
    const wanted = wantedRoute();
    if (wanted === distanceFor && distanceState !== 'failed') return;
    distanceFor = wanted;
    distanceState = wanted ? 'looking' : 'idle';
    calculatedDistanceKm = null;
    updateEstimateDisplay();
    if (!wanted) return;

    const pickup = document.getElementById('pickup').value.trim();
    const dropoff = document.getElementById('dropoff').value.trim();
    let km = null;
    for (let attempt = 0; attempt < 2 && km === null; attempt++) {
        if (attempt) await new Promise((done) => setTimeout(done, 1500));
        if (distanceFor === wanted) km = await browserDistance(pickup, dropoff).catch(() => null);
        if (km === null && distanceFor === wanted) km = await serverDistance(pickup, dropoff);
        if (distanceFor !== wanted) return; // the addresses changed while we waited
    }
    calculatedDistanceKm = km;
    distanceState = km === null ? 'failed' : 'found';
    updateEstimateDisplay();
};

function calculateFinalFare() {
    const vehicleType = getSelectedVehicle();
    const weightCategory = getSelectedWeight();
    const assistantCount = parseInt(document.getElementById('assistantCount')?.value) || 0;

    if (!fareConfig || calculatedDistanceKm === null) return null;
    const { basePrices, weightPremiums, fuelPerKm, helperFee, commissionRate } = fareConfig;

    // Fuel covers the drive there and back.
    const transport = basePrices[vehicleType] + fuelPerKm[vehicleType] * calculatedDistanceKm * 2;
    return Math.round(transport * (1 + commissionRate)) + weightPremiums[weightCategory] + assistantCount * helperFee;
}

function updateEstimateDisplay() {
    const priceEstimateEl = document.getElementById('priceEstimate');
    const priceContainer = document.getElementById('priceEstimateContainer');
    const pickupInput = document.getElementById('pickup').value;
    const dropoffInput = document.getElementById('dropoff').value;
    if (!priceEstimateEl || !priceContainer) return;
    // Catches addresses filled in without the usual events, such as autofill
    if (wantedRoute() !== distanceFor && !['pickup', 'dropoff'].includes(document.activeElement?.id)) {
        window.calculateRouteDistance();
        return;
    }
    if (!pickupInput || !dropoffInput || !fareConfig) {
        priceContainer.classList.add('hidden');
        return;
    }
    priceContainer.classList.remove('hidden');
    const fare = calculateFinalFare();
    const failed = distanceState === 'failed';
    priceEstimateEl.innerText = fare !== null ? `R ${fare}.00` : failed ? 'No price yet' : 'Working out…';
    let retry = document.getElementById('priceRetry');
    if (!retry) {
        retry = document.createElement('button');
        retry.id = 'priceRetry';
        retry.type = 'button';
        retry.className = 'mt-2 text-sm font-bold text-orange-800 underline text-left';
        retry.textContent = 'We could not find that route. Check both addresses, then tap here to try again.';
        retry.addEventListener('click', () => window.calculateRouteDistance());
        priceContainer.appendChild(retry);
    }
    retry.classList.toggle('hidden', !failed);
}

window.updateEstimateDisplay = updateEstimateDisplay; // the helper +/- buttons in index.html use this

// --- DOM READY ---
document.addEventListener('DOMContentLoaded', () => {
    const dropoffInput = document.getElementById('dropoff');
    const pickupInput = document.getElementById('pickup');

    if (dropoffInput) dropoffInput.addEventListener('blur', window.calculateRouteDistance);
    if (pickupInput) pickupInput.addEventListener('blur', window.calculateRouteDistance);

    document.querySelectorAll('input[name="vehicleType"]').forEach(radio => {
        radio.addEventListener('change', updateEstimateDisplay);
    });
    document.querySelectorAll('input[name="weightCategory"]').forEach(radio => {
        radio.addEventListener('change', updateEstimateDisplay);
    });
    document.getElementById('assistantCount')?.addEventListener('input', updateEstimateDisplay);

    if (typeof google !== 'undefined' && google.maps && google.maps.places) {
        const options = { componentRestrictions: { country: "za" } };
        if (pickupInput) {
            const autocomplete = new google.maps.places.Autocomplete(pickupInput, options);
            autocomplete.addListener('place_changed', () => {
                window.calculateRouteDistance();
            });
        }
        if (dropoffInput) {
            new google.maps.places.Autocomplete(dropoffInput, options)
                .addListener('place_changed', () => window.calculateRouteDistance());
        }
    }

    const urlParams = new URLSearchParams(window.location.search);
    if (urlParams.get('payment') === 'success' && urlParams.get('ref')) {
        window.location.href = `/track.html?ref=${encodeURIComponent(urlParams.get('ref'))}`;
    }
});

// --- FORM INTERCEPTION ---
if (bookingForm) {
    bookingForm.addEventListener('submit', async (e) => {
        e.preventDefault();

        if (!document.getElementById('safetyCheck').checked) {
            alert("Please confirm that your details are accurate.");
            return;
        }

        const data = {
            pickup: document.getElementById('pickup').value,
            dropoff: document.getElementById('dropoff').value,
            zone: document.getElementById('bookingZone').value,
            vehicleType: getSelectedVehicle(),
            weightCategory: getSelectedWeight(),
            phone: document.getElementById('phone').value,
            assistantCount: parseInt(document.getElementById('assistantCount').value) || 0
        };

        if (!currentUser) {
            bookingDataToResume = data;
            localStorage.setItem('pendingBooking', JSON.stringify(data));
            showLoginModal();
            return;
        }

        processBooking(data);
    });
}

// --- BOOKING PROCESS ---
async function processBooking(data) {
    const submitBtn = bookingForm.querySelector('button[type="submit"]');
    const originalLabel = submitBtn ? submitBtn.innerHTML : '';
    const resetBtn = () => { if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = originalLabel; } };
    if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = "Connecting..."; }

    try {
        const shownFare = calculateFinalFare();
        if (shownFare === null) {
            window.calculateRouteDistance();
            alert('We are still working out your price. Please wait for it to show, then try again.');
            resetBtn();
            return;
        }
        const response = await fetch('/api/bookings', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: 'Bearer ' + await currentUser.getIdToken()
            },
            body: JSON.stringify(data)
        });
        const booking = await response.json().catch(() => ({}));

        if (!response.ok || !booking.redirectUrl) {
            alert(booking.error || "Could not start your booking. Please try again.");
            resetBtn();
            return;
        }

        // The server sets the final price. Ask first if it differs from the estimate on screen.
        if (booking.fareRand !== shownFare) {
            const priceEl = document.getElementById('priceEstimate');
            if (priceEl) priceEl.innerText = `R ${booking.fareRand}.00`;
            if (!confirm(`Your confirmed price is R ${booking.fareRand}.00. Continue to payment?`)) {
                resetBtn();
                return;
            }
        }
        window.location.href = booking.redirectUrl;
    } catch (error) {
        console.error("Booking error:", error);
        alert("Could not connect. Please check your internet and try again.");
        resetBtn();
    }
}
