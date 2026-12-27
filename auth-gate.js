import { initializeApp } from "https://www.gstatic.com/firebasejs/11.0.1/firebase-app.js";
import {
  getAuth,
  onAuthStateChanged,
  GoogleAuthProvider,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  sendPasswordResetEmail,
  signOut
} from "https://www.gstatic.com/firebasejs/11.0.1/firebase-auth.js";
import {
  getFirestore,
  doc,
  setDoc,
  serverTimestamp,
  increment
} from "https://www.gstatic.com/firebasejs/11.0.1/firebase-firestore.js";

// Firebase Console -> Project settings -> General से अपनी असली config भरें
const firebaseConfig = {
  apiKey: "AIzaSyC-J9BiEPHMXmkHD44kziigcqOvz4HdXno",
  authDomain: "sbm-jee-predictor-7669b.firebaseapp.com",
  projectId: "sbm-jee-predictor-7669b",
  storageBucket: "sbm-jee-predictor-7669b.firebasestorage.app",
  messagingSenderId: "593282705080",
  appId: "1:593282705080:web:0301f4bcd519ed9573f64d"
};

const app = initializeApp(firebaseConfig);
const auth = getAuth(app);
const db = getFirestore(app);

const overlay = document.getElementById("loginGateOverlay");
const appShell = document.getElementById("appShell");
const tabSignIn = document.getElementById("tabSignIn");
const tabCreateAccount = document.getElementById("tabCreateAccount");
const authHeading = document.getElementById("authHeading");
const authSubheading = document.getElementById("authSubheading");
const authSubmitBtn = document.getElementById("authSubmitBtn");
const emailAuthForm = document.getElementById("emailAuthForm");
const authEmail = overlay?.querySelector("#authEmail") || document.getElementById("authEmail");
const authPassword = overlay?.querySelector("#authPassword") || document.getElementById("authPassword");
const togglePasswordBtn = document.getElementById("togglePasswordBtn");
const forgotPasswordBtn = document.getElementById("forgotPasswordBtn");
const googleLoginBtn = overlay?.querySelector("#googleLoginBtn") || document.getElementById("googleLoginBtn");
const authErrorMsg = document.getElementById("authErrorMsg");
const userStatusText = document.getElementById("userStatusText");
const logoutBtn = document.getElementById("logoutBtn");

let authMode = "signin";
let currentUser = null;

function setAuthMessage(msg, isError = true) {
  if (!authErrorMsg) return;
  authErrorMsg.textContent = msg;
  authErrorMsg.style.color = isError ? "#dc2626" : "#15803d";
}

function setAuthMode(mode) {
  authMode = mode;
  const isSignup = mode === "signup";

  tabSignIn?.classList.toggle("active", !isSignup);
  tabCreateAccount?.classList.toggle("active", isSignup);
  tabSignIn?.setAttribute("aria-selected", String(!isSignup));
  tabCreateAccount?.setAttribute("aria-selected", String(isSignup));

  if (authHeading) {
    authHeading.textContent = isSignup ? "Create account" : "Welcome back";
  }
  if (authSubheading) {
    authSubheading.textContent = isSignup
      ? "Register to access JEE College Predictor and save your session."
      : "Enter your credentials to access your JEE counselling dashboard.";
  }
  if (authSubmitBtn) {
    authSubmitBtn.textContent = isSignup ? "Create Account" : "Sign In";
  }
  if (authPassword) {
    authPassword.autocomplete = isSignup ? "new-password" : "current-password";
  }
  setAuthMessage("", false);
}

function setAppUnlocked(unlocked) {
  if (overlay) {
    overlay.style.display = unlocked ? "none" : "flex";
  }
  if (appShell) {
    appShell.classList.toggle("app-locked", !unlocked);
  }
  if (logoutBtn) {
    logoutBtn.style.display = unlocked ? "inline-flex" : "none";
  }
}

tabSignIn?.addEventListener("click", () => setAuthMode("signin"));
tabCreateAccount?.addEventListener("click", () => setAuthMode("signup"));

togglePasswordBtn?.addEventListener("click", () => {
  if (!authPassword || !togglePasswordBtn) return;
  const isHidden = authPassword.type === "password";
  authPassword.type = isHidden ? "text" : "password";
  togglePasswordBtn.textContent = isHidden ? "Hide" : "Show";
});

forgotPasswordBtn?.addEventListener("click", async () => {
  const email = authEmail?.value.trim() || "";
  if (!email) {
    setAuthMessage("पासवर्ड रीसेट के लिए पहले Email Address डालें।", true);
    return;
  }
  try {
    await sendPasswordResetEmail(auth, email);
    setAuthMessage("पासवर्ड रीसेट लिंक आपके ईमेल पर भेज दिया गया है।", false);
  } catch (err) {
    setAuthMessage(err?.message || "रीसेट ईमेल नहीं भेजा जा सका।", true);
  }
});

async function logUserVisit(user) {
  const sessionKey = `sbm_visit_logged_${user.uid}`;
  const alreadyLoggedInSession = sessionStorage.getItem(sessionKey) === "1";

  const payload = {
    uid: user.uid,
    email: user.email || "",
    displayName: user.displayName || "",
    lastLoginAt: serverTimestamp()
  };

  if (!alreadyLoggedInSession) {
    payload.visitsCount = increment(1);
  }

  await setDoc(doc(db, "users", user.uid), payload, { merge: true });
  sessionStorage.setItem(sessionKey, "1");
}

onAuthStateChanged(auth, async (user) => {
  currentUser = user || null;

  if (!currentUser) {
    setAppUnlocked(false);
    if (userStatusText) userStatusText.textContent = "Login Required";
    window.dispatchEvent(new CustomEvent("sbm:auth-changed", { detail: { user: null } }));
    return;
  }

  setAppUnlocked(true);
  setAuthMessage("", false);

  if (userStatusText) {
    userStatusText.textContent = currentUser.email || currentUser.displayName || "Logged In";
  }

  try {
    await logUserVisit(currentUser);
  } catch (err) {
    console.warn("User visit log failed:", err);
  }

  window.dispatchEvent(new CustomEvent("sbm:auth-changed", { detail: { user: currentUser } }));
});

emailAuthForm?.addEventListener("submit", async (e) => {
  e.preventDefault();
  const email = authEmail?.value.trim() || "";
  const password = authPassword?.value || "";

  if (!email || password.length < 6) {
    setAuthMessage("कृपया सही Email और कम से कम 6 अक्षरों का Password डालें।", true);
    return;
  }

  if (authSubmitBtn) authSubmitBtn.disabled = true;
  setAuthMessage("", false);

  try {
    if (authMode === "signup") {
      await createUserWithEmailAndPassword(auth, email, password);
    } else {
      await signInWithEmailAndPassword(auth, email, password);
    }
  } catch (err) {
    setAuthMessage(err?.message || "लॉगिन/रजिस्ट्रेशन असफल रहा।", true);
  } finally {
    if (authSubmitBtn) authSubmitBtn.disabled = false;
  }
});

googleLoginBtn?.addEventListener("click", async () => {
  if (googleLoginBtn) googleLoginBtn.disabled = true;
  setAuthMessage("", false);

  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
  } catch (err) {
    setAuthMessage(err?.message || "Google लॉगिन असफल रहा।", true);
  } finally {
    if (googleLoginBtn) googleLoginBtn.disabled = false;
  }
});

logoutBtn?.addEventListener("click", async () => {
  try {
    await signOut(auth);
  } catch (err) {
    console.warn("Logout failed:", err);
  }
});

export function requireAuthenticatedUser() {
  if (!currentUser) {
    setAppUnlocked(false);
    throw new Error("AUTH_REQUIRED");
  }
  return currentUser;
}

window.requireAuthenticatedUser = requireAuthenticatedUser;
window.sbmAuthGate = {
  getCurrentUser: () => currentUser,
  requireAuthenticatedUser,
  logout: () => signOut(auth)
};