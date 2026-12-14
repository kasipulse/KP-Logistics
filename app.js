// Import Firebase SDKs
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getFirestore, doc, setDoc } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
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
const db = getFirestore(app);
const auth = getAuth(app);
const provider = new GoogleAuthProvider();

window.addEventListener("unhandledrejection", (event) => {
    console.error("UNHANDLED PROMISE REJECTION:", event.reason);
    alert("Something failed: " + (event.reason?.message || event.reason));
});

let currentUser = null;
let bookingDataToResume = null;
let calculatedDistanceKm = 15;
let pickupLat = null, pickupLng = null;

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
const CURRENT_FUEL_PRICES = { petrol: 30.28, diesel: 33.29 };
const WEIGHT_PREMIUMS = { base: 0, medium: 150, heavy: 350, bulk: 600 };

function getSelectedVehicle() {
    const selected = document.querySelector('input[name="vehicleType"]:checked');
    return selected ? selected.value : 'bakkie';
}
function getSelectedWeight() {
    const selected = document.querySelector('input[name="weightCategory"]:checked');
    return selected ? selected.value : 'base';
}

window.calculateRouteDistance = function () {
    const pickup = document.getElementById('pickup').value;
    const dropoff = document.getElementById('dropoff').value;
    if (!pickup || !dropoff || typeof google === 'undefined') return;

    const service = new google.maps.DistanceMatrixService();
    service.getDistanceMatrix({
        origins: [pickup], destinations: [dropoff], travelMode: 'DRIVING',
        unitSystem: google.maps.UnitSystem.METRIC, region: 'za'
    }, (response, status) => {
        if (status === 'OK') {
            const results = response.rows[0]?.elements[0];
            if (results && results.status === 'OK') calculatedDistanceKm = results.distance.value / 1000;
        }
        updateEstimateDisplay();
    });
};

function calculateFinalFare() {
    const vehicleType = getSelectedVehicle();
    const weightCategory = getSelectedWeight();
    const assistantCount = parseInt(document.getElementById('assistantCount')?.value) || 0;

    const basePrices = { bakkie: 350, closedbakkie: 400, panelvan: 520, medtruck: 890, "8ton": 2200, "8tonside": 2500, flatbed: 3000, towtruck: 1800 };
    const baseFee = basePrices[vehicleType] || 350;

    const consumptionRates = {
        petrol: { bakkie: 0.11, closedbakkie: 0.12, panelvan: 0.13, medtruck: 0.21, "8ton": 0.35, "8tonside": 0.38, flatbed: 0.42, towtruck: 0.30 },
        diesel: { bakkie: 0.08, closedbakkie: 0.09, panelvan: 0.10, medtruck: 0.16, "8ton": 0.35, "8tonside": 0.38, flatbed: 0.42, towtruck: 0.30 }
    };
    const fuelType = ['8ton', '8tonside', 'flatbed', 'towtruck'].includes(vehicleType) ? 'diesel' : 'petrol';
    const estimatedFuelCost = calculatedDistanceKm * (consumptionRates[fuelType][vehicleType] || 0.11) * CURRENT_FUEL_PRICES[fuelType];

    const weightFee = WEIGHT_PREMIUMS[weightCategory] || 0;
    const loaderFee = assistantCount * 200;

    const subtotal = baseFee + estimatedFuelCost + weightFee + loaderFee;
    const commission = subtotal * 0.12;

    return Math.round(subtotal + commission);
}

function updateEstimateDisplay() {
    const priceEstimateEl = document.getElementById('priceEstimate');
    const priceContainer = document.getElementById('priceEstimateContainer');
    const pickupInput = document.getElementById('pickup').value;
    const dropoffInput = document.getElementById('dropoff').value;
    if (!priceEstimateEl || !priceContainer) return;
    if (!pickupInput || !dropoffInput) {
        priceContainer.classList.add('hidden');
        return;
    }
    priceContainer.classList.remove('hidden');
    priceEstimateEl.innerText = `R ${calculateFinalFare()}.00`;
}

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
                const place = autocomplete.getPlace();
                if (place.geometry) { pickupLat = place.geometry.location.lat(); pickupLng = place.geometry.location.lng(); }
                window.calculateRouteDistance();
            });
        }
        if (dropoffInput) new google.maps.places.Autocomplete(dropoffInput, options);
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
    if (submitBtn) { submitBtn.disabled = true; submitBtn.innerText = "Connecting..."; }

    const finalCalculatedFare = calculateFinalFare();
    const paymentReference = 'KP_PAY_' + Math.floor((Math.random() * 1000000) + 1);

    try {
        const response = await fetch('/api/payments/yoco-initiate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ amountInCents: finalCalculatedFare * 100, bookingRef: paymentReference })
        });

        const resData = await response.json();

        if (resData.redirectUrl) {
            await setDoc(doc(db, "bookings", paymentReference), {
                ...data,
                clientEmail: currentUser.email,
                clientName: currentUser.displayName || "Client",
                clientUid: currentUser.uid,
                clientRating: 5.0,
                estimatedDistanceKm: `${calculatedDistanceKm.toFixed(1)} km`,
                estimatedFare: `R ${finalCalculatedFare}.00`,
                paymentReference: paymentReference,
                status: "Pending Payment",
                pickupLat: pickupLat, pickupLng: pickupLng,
                createdAt: new Date()
            });
            window.location.href = resData.redirectUrl;
        } else {
            alert("Could not load Yoco gateway.");
            if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = "Dispatch Driver"; }
        }
    } catch (error) {
        alert("Error connecting to payment gateway.");
        if (submitBtn) { submitBtn.disabled = false; submitBtn.innerText = "Dispatch Driver"; }
    }
}
