// Shared by the driver pages: login session, server calls and uploads.
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getAuth, signInWithCustomToken, signOut, onAuthStateChanged } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

// The app name 'driver' keeps this login separate from a customer login on the same phone.
const auth = getAuth(initializeApp({
  apiKey: "AIzaSyABtMzUk8hZ0fJgPG3Osz2lQ64RkmBS3kw",
  authDomain: "kp-logistics-1a015.firebaseapp.com",
  projectId: "kp-logistics-1a015",
  appId: "1:334125590321:web:2adf74f76c7a68c6ddb210"
}, 'driver'));

localStorage.removeItem('kp_driver_id'); // left over from the old login

export const onDriver = (callback) => onAuthStateChanged(auth, callback);
export const isLoggedIn = () => !!auth.currentUser;
// The Android app adds KPApp to our pages. In a normal browser there is none, and all of this does nothing.
const listeners = {};
if (window.KPApp) {
  window.KPApp.onmessage = (e) => {
    const m = JSON.parse(e.data);
    (listeners[m.type] || []).forEach((fn) => fn(m));
  };
}
export const inApp = !!window.KPApp;
export const tellApp = (type, data = {}) => { if (inApp) window.KPApp.postMessage(JSON.stringify({ ...data, type })); };
export const fromApp = (type, fn) => { (listeners[type] ||= []).push(fn); };

export async function logOut() {
  if (inApp) {
    await apiPost('/api/driver/push-token', { token: '' }).catch(() => {});
    tellApp('logout');
  }
  return signOut(auth);
}

async function send(path, options) {
  const headers = { ...options.headers };
  if (auth.currentUser) headers.Authorization = 'Bearer ' + await auth.currentUser.getIdToken();
  const r = await fetch(path, { ...options, headers });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(data.error || `Request failed (${r.status})`), { status: r.status, code: data.code });
  return data;
}

export const apiGet = (path) => send(path, { method: 'GET' });
export const apiPost = (path, body = {}) =>
  send(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
export const uploadFile = (kind, file) =>
  send(`/api/driver/upload/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });

export const uploadVideo = (kind, file) =>
  send(`/api/driver/upload-video/${kind}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: file });

// Log in, register or reset a PIN: each returns a one-time token that starts the session.
export async function startSession(path, body) {
  const { customToken } = await apiPost(path, body);
  await signInWithCustomToken(auth, customToken);
}

// Shrinks a photo before upload.
export async function shrinkPhoto(file, maxWidth = 800) {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = () => reject(new Error('That photo could not be read. Please choose a JPG or PNG.'));
      i.src = url;
    });
    const scale = Math.min(1, maxWidth / img.width);
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(img.width * scale);
    canvas.height = Math.round(img.height * scale);
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
    return await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
  } finally {
    URL.revokeObjectURL(url);
  }
}

export const TICKET_TYPES = [
  ['payment', 'My pay or wallet'], ['customer', 'The customer'], ['damage', 'Damaged or missing goods'],
  ['vehicle', 'Breakdown or vehicle'], ['app', 'The app is not working'], ['other', 'Something else']
];
