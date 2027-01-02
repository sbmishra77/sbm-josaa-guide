// 1) Firebase Config — अपना असली config यहाँ डालें
const FIREBASE_CONFIG = {
  apiKey: "AIzaSyC-J9BiEPHMXmkHD44kziigcqOvz4HdXno",
  authDomain: "sbm-jee-predictor-7669b.firebaseapp.com",
  projectId: "sbm-jee-predictor-7669b",
  storageBucket: "sbm-jee-predictor-7669b.firebasestorage.app",
  messagingSenderId: "593282705080",
  appId: "1:593282705080:web:0301f4bcd519ad9573f64d",
  measurementId: "G-RE06QQPDV3"
};

// Testing / Launch Master Switch:
// false = अभी सभी users के लिए FREE mode (testing के लिए)
// true  = Paywall + 3 Free + paidQueryCredits + isPaid चालू
const PAYWALL_STORAGE_KEY = "sbm_paywall_enabled";
let PAYWALL_ENABLED = (() => {
  try {
    const saved = localStorage.getItem(PAYWALL_STORAGE_KEY);
    return saved === null ? false : saved === "true";
  } catch {
    return false;
  }
})();

const FREE_QUERY_LIMIT = 3;
let db = null;
let currentUser = null;
let userProfile = { freeQueriesUsed: 0, paidQueryCredits: 0, mockPdfCredits: 0, isPaid: false };
let isAdmin = false;
let unsubscribeUserProfile = null;

let rawDataset = [];
let groupedTrends = [];
let lastResults = [];
let choiceList = [];

function escapeHtml(val) {
  return String(val ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function trackUserAndVisit(user) {
  if (!db || !user) return;

  const ref = db.collection("users").doc(user.uid);
  const statsRef = db.collection("site_stats").doc("overview");
  const sessionKey = `sbm_visited_${user.uid}`;
  const isNewSessionVisit = !sessionStorage.getItem(sessionKey);

  try {
    let isFirstEverUser = false;

    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const prev = snap.exists ? snap.data() : {};
      isFirstEverUser = !snap.exists;

      const nextVisitCount = Number(prev.visitCount || 0) + (isNewSessionVisit ? 1 : 0);

      tx.set(
        ref,
        {
          uid: user.uid,
          email: (user.email || prev.email || "").trim(),
          displayName: user.displayName || prev.displayName || "",
          role: prev.role || "student",
          freeQueriesUsed: Number(prev.freeQueriesUsed || 0),
          paidQueryCredits: Number(prev.paidQueryCredits || 0),
          isPaid: Boolean(prev.isPaid),
          visitCount: nextVisitCount,
          lastLoginAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedAt: firebase.firestore.FieldValue.serverTimestamp()
        },
        { merge: true }
      );
    });

    if (isNewSessionVisit) {
      const statsPayload = {
        totalVisits: firebase.firestore.FieldValue.increment(1),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      };
      if (isFirstEverUser) {
        statsPayload.uniqueVisitors = firebase.firestore.FieldValue.increment(1);
      }
      await statsRef.set(statsPayload, { merge: true });
      sessionStorage.setItem(sessionKey, "1");
    }
  } catch (err) {
    console.error("trackUserAndVisit failed:", err);
  }
}

function initFirebase() {
  if (!window.firebase || FIREBASE_CONFIG.apiKey === "YOUR_API_KEY") return;
  if (!firebase.apps.length) firebase.initializeApp(FIREBASE_CONFIG);
  db = firebase.firestore();

  firebase.auth().onAuthStateChanged(async (user) => {
    currentUser = user;
    const logoutBtn = document.getElementById("logoutBtn");
    const openAuthBtn = document.getElementById("openAuthBtn");
    if (logoutBtn) logoutBtn.style.display = user ? "inline-block" : "none";
    if (openAuthBtn) openAuthBtn.textContent = user ? user.email : "Login / Account";

    if (unsubscribeUserProfile) {
      unsubscribeUserProfile();
      unsubscribeUserProfile = null;
    }

    if (user) {
      const ref = db.collection("users").doc(user.uid);
      await trackUserAndVisit(user);

      unsubscribeUserProfile = ref.onSnapshot((docSnap) => {
        const data = docSnap.data() || {};
        userProfile = {
          freeQueriesUsed: Number(data.freeQueriesUsed || 0),
          paidQueryCredits: Number(data.paidQueryCredits || 0),
          mockPdfCredits: Number(data.mockPdfCredits || 0),
          isPaid: Boolean(data.isPaid)
        };
        updateQuotaUI();
      });
    } else {
      const localUsed = Number(localStorage.getItem("sbm_guest_queries") || "0");
      const localCredits = Number(localStorage.getItem("sbm_guest_credits") || "0");
      userProfile = {
        freeQueriesUsed: Number.isFinite(localUsed) ? localUsed : 0,
        paidQueryCredits: Number.isFinite(localCredits) ? localCredits : 0,
        mockPdfCredits: 0,
        isPaid: false
      };
      updateQuotaUI();
    }

    await checkAdminRole(user);
    bindFreeModeControlEvents();
    await syncFreeModeControlFromFirestore();

    if (isAdmin && typeof loadAdminDashboard === "function") {
      await loadAdminDashboard();
    }
  });

  // Sync with auth-gate.js (Firebase v11 Modular overlay)
  window.addEventListener("sbm:auth-changed", (ev) => {
    const u = ev?.detail?.user || null;
    const logoutBtn = document.getElementById("logoutBtn");
    const openAuthBtn = document.getElementById("openAuthBtn");
    if (logoutBtn) logoutBtn.style.display = u ? "inline-block" : "none";
    if (openAuthBtn) openAuthBtn.textContent = u?.email ? u.email : "Login / Account";
  });
}

function updateQuotaUI() {
  const quotaText = document.getElementById("quotaText");
  const statusText = document.getElementById("userStatusText");
  const freeLeft = Math.max(0, FREE_QUERY_LIMIT - Number(userProfile.freeQueriesUsed || 0));
  const paidCredits = Math.max(0, Number(userProfile.paidQueryCredits || 0));

  if (quotaText) {
    if (!PAYWALL_ENABLED) {
      quotaText.textContent = "FREE TESTING MODE";
    } else if (userProfile.isPaid) {
      quotaText.textContent = "UNLIMITED";
    } else {
      quotaText.textContent = `Free: ${freeLeft}/${FREE_QUERY_LIMIT} | Pack: ${paidCredits}`;
    }
  }

  if (statusText) {
    const modeLabel = PAYWALL_ENABLED ? "Paid/Quota Mode" : "Free Testing Mode";
    if (currentUser) {
      statusText.textContent = userProfile.isPaid
        ? `VIP Paid Member (${modeLabel})`
        : `Logged in: ${currentUser.email} (${modeLabel})`;
    } else {
      statusText.textContent = `Guest Mode (${modeLabel})`;
    }
  }

  const toggleBtn = document.getElementById("adminTogglePaywallBtn");
  if (toggleBtn) {
    toggleBtn.textContent = PAYWALL_ENABLED
      ? "Paywall: ON (Click to Turn OFF)"
      : "Paywall: OFF (Click to Turn ON)";
  }
}

async function checkAdminRole(user) {
  isAdmin = false;
  const adminBtn = document.getElementById("adminNavBtn");
  const adminMsg = document.getElementById("adminStatusMsg");

  if (!user || !db) {
    if (adminBtn) adminBtn.style.display = "none";
    if (adminMsg) adminMsg.textContent = "Admin verification pending... (Login required)";
    return;
  }

  try {
    const adminDoc = await db.collection("admins").doc(user.uid).get();
    isAdmin = adminDoc.exists && adminDoc.data()?.active === true;
  } catch (err) {
    isAdmin = false;
    if (adminMsg) adminMsg.textContent = `Admin check error: ${err.message}`;
  }

  if (adminBtn) adminBtn.style.display = isAdmin ? "block" : "none";
  if (adminMsg) {
    adminMsg.textContent = isAdmin
      ? `Verified Admin: ${user.email} (UID: ${user.uid}) | Paywall=${PAYWALL_ENABLED ? "ON" : "OFF"}`
      : "यह अकाउंट Admin के रूप में पंजीकृत नहीं है।";
  }
}

function getFreeModeControlElements() {
  const badge = document.getElementById("freeModeIndicator");
  const saveBtn =
    document.getElementById("saveFreeModeBtn") ||
    [...document.querySelectorAll("button")].find((b) =>
      (b.textContent || "").includes("Save Free Mode State")
    );
  const checkbox =
    document.getElementById("freeModeToggle") ||
    document.getElementById("freeModeCheckbox") ||
    saveBtn?.closest("div, section, form")?.querySelector('input[type="checkbox"]');

  return { badge, saveBtn, checkbox };
}

function setFreeModeIndicatorText(text) {
  const { badge } = getFreeModeControlElements();
  if (badge) badge.textContent = text;
}

async function syncFreeModeControlFromFirestore() {
  const { checkbox } = getFreeModeControlElements();
  setFreeModeIndicatorText("Mode: Checking...");

  if (!db) {
    setFreeModeIndicatorText(PAYWALL_ENABLED ? "Mode: Paywall ON" : "Mode: Free Mode ON");
    return;
  }

  try {
    const snap = await db.collection("app_config").doc("access_control").get();
    const hasRemote = snap.exists && typeof snap.data()?.paywallEnabled === "boolean";
    const remotePaywall = hasRemote ? Boolean(snap.data().paywallEnabled) : PAYWALL_ENABLED;

    PAYWALL_ENABLED = remotePaywall;
    try {
      localStorage.setItem(PAYWALL_STORAGE_KEY, String(PAYWALL_ENABLED));
    } catch { /* ignore */ }

    if (checkbox) checkbox.checked = !PAYWALL_ENABLED;
    updateQuotaUI();
    setFreeModeIndicatorText(PAYWALL_ENABLED ? "Mode: Paywall ON" : "Mode: Free Mode ON");
  } catch (err) {
    console.warn("Free mode sync warning:", err);
    if (checkbox) checkbox.checked = !PAYWALL_ENABLED;
    setFreeModeIndicatorText(PAYWALL_ENABLED ? "Mode: Paywall ON" : "Mode: Free Mode ON");
  }
}

function bindFreeModeControlEvents() {
  const { saveBtn, checkbox } = getFreeModeControlElements();

  if (checkbox && checkbox.dataset.bound !== "1") {
    checkbox.dataset.bound = "1";
    checkbox.addEventListener("change", () => {
      const freeModeOn = checkbox.checked;
      setFreeModeIndicatorText(freeModeOn ? "Mode: Free Mode ON (Unsaved)" : "Mode: Paywall ON (Unsaved)");
    });
  }

  if (saveBtn && saveBtn.dataset.bound !== "1") {
    saveBtn.dataset.bound = "1";
    saveBtn.addEventListener("click", async () => {
      const statusEl = document.getElementById("adminStatusMsg");
      if (!isAdmin) {
        if (statusEl) statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।";
        return;
      }

      const freeModeOn = Boolean(checkbox?.checked);
      const nextPaywallEnabled = !freeModeOn;
      const oldText = saveBtn.textContent;

      saveBtn.disabled = true;
      saveBtn.textContent = "Saving...";

      try {
        await setPaywallEnabled(nextPaywallEnabled);
        setFreeModeIndicatorText(freeModeOn ? "Mode: Free Mode ON" : "Mode: Paywall ON");
      } catch (err) {
        console.error("Save Free Mode State failed:", err);
        setFreeModeIndicatorText("Mode: Save Error");
        if (statusEl) statusEl.textContent = `Free Mode सेव नहीं हो सका: ${err.message || err}`;
      } finally {
        saveBtn.disabled = false;
        saveBtn.textContent = oldText;
      }
    });
  }
}

async function setPaywallEnabled(enabled) {
  PAYWALL_ENABLED = Boolean(enabled);
  try {
    localStorage.setItem(PAYWALL_STORAGE_KEY, String(PAYWALL_ENABLED));
  } catch { /* ignore */ }

  if (isAdmin && db && currentUser) {
    try {
      await db.collection("app_config").doc("access_control").set(
        {
          paywallEnabled: PAYWALL_ENABLED,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedBy: currentUser.uid
        },
        { merge: true }
      );
    } catch (err) {
      console.warn("Config sync warning:", err);
    }
  }

  updateQuotaUI();
  const statusEl = document.getElementById("adminStatusMsg");
  if (statusEl) {
    statusEl.textContent = PAYWALL_ENABLED
      ? "Paywall चालू (ON) हो गया — Free(3) + Pack(+3) + VIP लागू।"
      : "Paywall बंद (OFF) हो गया — अभी सभी users के लिए FREE testing चालू है।";
  }
}

async function setStudentPaidStatus(uid, isPaid) {
  if (!isAdmin || !db || !uid) return;
  await db.collection("users").doc(uid).set(
    {
      isPaid: Boolean(isPaid),
      updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
      updatedBy: currentUser.uid
    },
    { merge: true }
  );
  if (currentUser && currentUser.uid === uid) {
    userProfile.isPaid = Boolean(isPaid);
    updateQuotaUI();
  }
  const statusEl = document.getElementById("adminStatusMsg");
  if (statusEl) {
    statusEl.textContent = `UID ${uid} के लिए Paid Rights = ${Boolean(isPaid)} अपडेट हो गया।`;
  }
}

async function setAllUsersFreeMode(freeModeOn) {
  if (!isAdmin || !db || !currentUser) {
    throw new Error("पहले Admin अकाउंट से लॉगिन करें।");
  }
  const enableFree = Boolean(freeModeOn);
  await setPaywallEnabled(!enableFree);

  const { checkbox } = getFreeModeControlElements();
  if (checkbox) checkbox.checked = enableFree;
  setFreeModeIndicatorText(enableFree ? "Mode: Free Mode ON" : "Mode: Paywall ON");

  const modeStatusEl = document.getElementById("adminFreeModeStatus");
  if (modeStatusEl) {
    modeStatusEl.textContent = enableFree
      ? "सभी यूज़र्स के लिए Free Mode ON हो गया (Firestore app_config/access_control अपडेटेड)।"
      : "सभी यूज़र्स के लिए Paywall Mode ON हो गया (3 Free + Pack/VIP लागू)।";
  }
}

window.setUserAccessMode = async function (uid, mode) {
  if (!isAdmin || !db || !uid) return;
  const statusEl = document.getElementById("adminStatusMsg");
  const userRef = db.collection("users").doc(uid);

  if (mode === "vip") {
    await userRef.set(
      {
        isPaid: true,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: currentUser?.uid || "admin"
      },
      { merge: true }
    );
  } else if (mode === "pack3") {
    await addStudentQueryPack(uid, 3, "admin-quick-pack");
  } else if (mode === "pdf1") {
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(userRef);
      const cur = snap.exists ? Number(snap.data()?.mockPdfCredits || 0) : 0;
      tx.set(
        userRef,
        {
          mockPdfCredits: cur + 1,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedBy: currentUser?.uid || "admin"
        },
        { merge: true }
      );
    });
  } else if (mode === "reset_free") {
    await userRef.set(
      {
        isPaid: false,
        freeQueriesUsed: 0,
        paidQueryCredits: 0,
        mockPdfCredits: 0,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: currentUser?.uid || "admin"
      },
      { merge: true }
    );
  }

  if (statusEl) {
    statusEl.textContent = `UID ${uid} पर "${mode}" लागू हो गया।`;
  }
  await loadAdminDashboard();
};

async function addStudentQueryPack(uid, packSize = 3, utrRef = "") {
  if (!isAdmin || !db || !uid) return;
  const userRef = db.collection("users").doc(uid);
  const inc = Number(packSize) || 3;
  let updatedCredits = 0;

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(userRef);
    const currentCredits = snap.exists ? Number(snap.data()?.paidQueryCredits || 0) : 0;
    updatedCredits = currentCredits + inc;
    tx.set(
      userRef,
      {
        paidQueryCredits: updatedCredits,
        lastPaymentUtr: utrRef || "manual-admin",
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: currentUser.uid
      },
      { merge: true }
    );
  });

  if (currentUser && currentUser.uid === uid) {
    userProfile.paidQueryCredits = updatedCredits;
    updateQuotaUI();
  }

  const statusEl = document.getElementById("adminStatusMsg");
  if (statusEl) {
    statusEl.textContent = `UID ${uid} को +${inc} Queries मिल गईं (Total Pack Credits: ${updatedCredits})।`;
  }
}

const UPI_PAYEE_ID = "shashibhushan.mshr-3@okaxis";
const UPI_PAYEE_NAME = "Dr SB Mishra";

function buildUpiQrUrl(amount = 100, packCode = "3Q") {
  const uidTag = currentUser?.uid ? currentUser.uid.slice(0, 8) : "GUEST";
  const tn = encodeURIComponent(`SBM_${uidTag}_${packCode}`);
  const pn = encodeURIComponent(UPI_PAYEE_NAME);
  const pa = encodeURIComponent(UPI_PAYEE_ID);
  return `upi://pay?pa=${pa}&pn=${pn}&am=${Number(amount).toFixed(2)}&cu=INR&tn=${tn}`;
}

function renderDynamicQr(containerId, amount = 100, packCode = "3Q") {
  const box = document.getElementById(containerId);
  if (!box) return;

  if (!currentUser) {
    box.innerHTML = `<div class="muted-sm">अपनी UID के साथ ₹100 QR जनरेट करने के लिए पहले Login करें।</div>`;
    return;
  }

  const upiUrl = buildUpiQrUrl(amount, packCode);
  box.innerHTML = "";

  if (typeof window.QRCode === "function") {
    new window.QRCode(box, { text: upiUrl, width: 168, height: 168 });
  } else {
    const img = document.createElement("img");
    img.alt = "UPI QR Code";
    img.width = 168;
    img.height = 168;
    img.src = `https://api.qrserver.com/v1/create-qr-code/?size=168x168&data=${encodeURIComponent(upiUrl)}`;
    box.appendChild(img);
  }
}

async function loadAdminPayments() {
  const tbody = document.getElementById("adminPaymentsBody");
  if (!tbody || !db || !isAdmin) return;

  tbody.innerHTML = `<tr><td colspan="6">पेमेंट रिकॉर्ड्स लोड हो रहे हैं...</td></tr>`;

  try {
    const snap = await db.collection("payment_requests").limit(200).get();
    const items = [];
    snap.forEach((doc) => items.push({ id: doc.id, data: doc.data() || {} }));

    items.sort((a, b) => {
      const ta = a.data.createdAt?.toMillis ? a.data.createdAt.toMillis() : 0;
      const tb = b.data.createdAt?.toMillis ? b.data.createdAt.toMillis() : 0;
      return tb - ta;
    });

    tbody.innerHTML = items.length
      ? items.map(({ id, data: d }) => {
          const status = d.status || "pending";
          const packType = d.packType || "queries_3";
          const credits = Number(d.packCredits || d.packQueries || 3);
          const uid = d.uid || "";
          const email = d.email || d.userEmail || "-";
          const amount = Number(d.amount || 100);
          const utr = d.utr || "-";
          const packLabel =
            packType === "mock_pdf"
              ? `Mock PDF (+${Number(d.mockPdfCredits || 1)})`
              : `Queries (+${credits})`;

          const actionButtons =
            status === "pending"
              ? `
                <button type="button" onclick="approvePaymentRequest('${escapeHtml(id)}')">Approve</button>
                <button type="button" onclick="rejectPaymentRequest('${escapeHtml(id)}')">Reject</button>
              `
              : `<span>${escapeHtml(status)}</span>`;

          return `
            <tr>
              <td>
                ${escapeHtml(email)}<br>
                <small><code>${escapeHtml(uid)}</code></small>
              </td>
              <td>${escapeHtml(packLabel)}</td>
              <td>₹${amount.toLocaleString()}</td>
              <td><code>${escapeHtml(utr)}</code></td>
              <td>${escapeHtml(status)}</td>
              <td style="display:flex; gap:4px; flex-wrap:wrap;">
                ${actionButtons}
              </td>
            </tr>
          `;
        }).join("")
      : `<tr><td colspan="6">अभी कोई पेमेंट रिकॉर्ड नहीं मिला।</td></tr>`;
  } catch (err) {
    console.error("loadAdminPayments error:", err);
    tbody.innerHTML = `<tr><td colspan="6">पेमेंट रिकॉर्ड्स लोड नहीं हो सके: ${escapeHtml(err?.message || String(err))}</td></tr>`;
  }
}

window.approvePaymentRequest = async function (reqId) {
  if (!db || !isAdmin || !reqId) return;
  const reqRef = db.collection("payment_requests").doc(reqId);

  await db.runTransaction(async (tx) => {
    const reqSnap = await tx.get(reqRef);
    if (!reqSnap.exists) return;
    const req = reqSnap.data() || {};
    if (req.status !== "pending") return;

    const userRef = db.collection("users").doc(req.uid);
    const userSnap = await tx.get(userRef);
    const u = userSnap.exists ? userSnap.data() || {} : {};

    if (req.packType === "mock_pdf") {
      const nextPdf = Number(u.mockPdfCredits || 0) + Number(req.packCredits || 1);
      tx.set(userRef, { mockPdfCredits: nextPdf, lastMockPaymentUtr: req.utr || "" }, { merge: true });
    } else {
      const nextQ = Number(u.paidQueryCredits || 0) + Number(req.packQueries || req.packCredits || 3);
      tx.set(userRef, { paidQueryCredits: nextQ, lastPaymentUtr: req.utr || "" }, { merge: true });
    }

    tx.update(reqRef, {
      status: "approved",
      verifiedBy: currentUser?.uid || "admin",
      verifiedAt: firebase.firestore.FieldValue.serverTimestamp()
    });
  });

  await loadAdminPayments();
  await loadAdminDashboard();
};

window.rejectPaymentRequest = async function (reqId) {
  if (!db || !isAdmin || !reqId) return;
  await db.collection("payment_requests").doc(reqId).update({
    status: "rejected",
    verifiedBy: currentUser?.uid || "admin",
    verifiedAt: firebase.firestore.FieldValue.serverTimestamp()
  });
  await loadAdminPayments();
};

document.getElementById("adminRefreshPaymentsBtn")?.addEventListener("click", loadAdminPayments);

document.getElementById("submitMockUtrBtn")?.addEventListener("click", async () => {
  const input = document.getElementById("mockPayUtrInput");
  const statusEl = document.getElementById("mockUtrStatusMsg");
  const utr = (input?.value || "").trim();

  if (!currentUser || !db) {
    if (statusEl) statusEl.textContent = "पहले Login करें ताकि आपका UID सेव हो सके।";
    return;
  }
  if (utr.length < 6) {
    if (statusEl) statusEl.textContent = "कृपया सही UTR / Transaction ID डालें।";
    return;
  }

  try {
    await db.collection("payment_requests").add({
      uid: currentUser.uid,
      email: currentUser.email || "",
      amount: 100,
      packType: "mock_pdf",
      packCredits: 1,
      utr,
      status: "pending",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    if (input) input.value = "";
    if (statusEl) statusEl.textContent = "UTR दर्ज हो गया। Admin वेरिफ़िकेशन के बाद Mock PDF क्रेडिट जुड़ जाएगा।";
  } catch (err) {
    if (statusEl) statusEl.textContent = `त्रुटि: ${err.message || err}`;
  }
});

function openModal(mode = "auth") {
  const authSec = document.getElementById("authSection");
  const paySec = document.getElementById("paywallSection");
  const msg = document.getElementById("authMsg");
  const modal = document.getElementById("authModal");

  if (authSec) authSec.style.display = mode === "auth" ? "block" : "none";
  if (paySec) paySec.style.display = mode === "paywall" ? "block" : "none";
  if (mode === "paywall") renderDynamicQr("paywallDynamicQr", 100, "3Q");
  if (msg) msg.textContent = "";
  if (modal) modal.classList.add("open");
}

function closeModal() {
  document.getElementById("authModal")?.classList.remove("open");
}

async function consumeQueryOrBlock() {
  if (!PAYWALL_ENABLED) return true;
  if (userProfile.isPaid) return true;

  // 1) Free queries quota (3)
  const freeUsed = Number(userProfile.freeQueriesUsed || 0);
  if (freeUsed < FREE_QUERY_LIMIT) {
    userProfile.freeQueriesUsed = freeUsed + 1;
    if (currentUser && db) {
      try {
        await db.collection("users").doc(currentUser.uid).set(
          { freeQueriesUsed: userProfile.freeQueriesUsed },
          { merge: true }
        );
      } catch (err) {
        console.warn("Free quota save warning:", err);
      }
    } else {
      localStorage.setItem("sbm_guest_queries", String(userProfile.freeQueriesUsed));
    }
    updateQuotaUI();
    return true;
  }

  // 2) Paid query pack credits (+3 pack)
  const paidCredits = Number(userProfile.paidQueryCredits || 0);
  if (paidCredits > 0) {
    const nextCredits = paidCredits - 1;
    userProfile.paidQueryCredits = nextCredits;
    if (currentUser && db) {
      try {
        await db.runTransaction(async (tx) => {
          const ref = db.collection("users").doc(currentUser.uid);
          const snap = await tx.get(ref);
          const liveCredits = snap.exists ? Number(snap.data()?.paidQueryCredits || 0) : paidCredits;
          const finalCredits = Math.max(0, liveCredits - 1);
          userProfile.paidQueryCredits = finalCredits;
          tx.set(ref, { paidQueryCredits: finalCredits }, { merge: true });
        });
      } catch (err) {
        console.warn("Paid credit deduct warning:", err);
      }
    } else {
      localStorage.setItem("sbm_guest_credits", String(userProfile.paidQueryCredits));
    }
    updateQuotaUI();
    return true;
  }

  // 3) Quota khatam -> Paywall
  openModal("paywall");
  return false;
}

function detectYear(row, fallbackYear = 2026) {
  if (row.year) return Number(row.year);
  const src = String(row.source_file || "");
  const m = src.match(/(202\d)/);
  return m ? Number(m[1]) : fallbackYear;
}

function extractRoundFromFilename(filename = "") {
  const m = String(filename).match(/(?:^|[_-\s])r(?:ound)?[_-\s]?([1-6])(?:\b|[_.-])/i);
  return m ? Number(m[1]) : null;
}

function normalizeRows(raw, fallbackYear = 2026, fallbackRound = null) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((r) => {
      const orRaw = r.opening_rank ?? r["Opening Rank"] ?? r.or;
      const crRaw = r.closing_rank ?? r["Closing Rank"] ?? r.cr;

      const orNum = orRaw === "" || orRaw === null || orRaw === undefined ? NaN : Number(orRaw);
      const crNum = crRaw === "" || crRaw === null || crRaw === undefined ? NaN : Number(crRaw);

      const hasOr = Number.isFinite(orNum);
      const hasCr = Number.isFinite(crNum);

      let low = hasOr ? orNum : null;
      let high = hasCr ? crNum : null;
      if (hasOr && hasCr && orNum > crNum) {
        low = crNum;
        high = orNum;
      }

      const rawRound =
        r.round ??
        r.Round ??
        r.ROUND ??
        r.round_no ??
        r["Round No"] ??
        r.roundName ??
        fallbackRound;

      const parsedRound = normalizeRoundNum(rawRound);

      return {
        year: detectYear(r, fallbackYear),
        round: parsedRound ?? (rawRound != null ? String(rawRound).trim() : ""),
        institute: String(r.institute ?? r.Institute ?? "").trim(),
        program: String(r.program ?? r["Academic Program Name"] ?? "").trim(),
        quota: String(r.quota ?? r.Quota ?? "").trim(),
        seat_type: String(r.seat_type ?? r["Seat Type"] ?? "").trim(),
        gender: String(r.gender ?? r.Gender ?? "").trim(),
        or: low,
        cr: high
      };
    })
    .filter((x) => x.institute && x.cr !== null);
}

async function parseDatasetFiles(files, fallbackYear = 2026) {
  let mergedNormalized = [];
  let rawExportRows = [];

  for (const file of files) {
    const lower = file.name.toLowerCase();
    const m = file.name.match(/(202\d)/);
    const yr = m ? Number(m[1]) : fallbackYear;

    let rows = [];
    if (lower.endsWith(".json")) {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error(`${file.name} का रूट Array होना चाहिए।`);
      rows = parsed;
    } else if (lower.endsWith(".xlsx") || lower.endsWith(".xls") || lower.endsWith(".csv")) {
      if (!window.XLSX) {
        throw new Error("Excel parser (XLSX) लोड नहीं हुआ। इंटरनेट/CDN चेक करें।");
      }
      const buffer = await file.arrayBuffer();
      const workbook = XLSX.read(buffer, { type: "array" });
      const firstSheetName = workbook.SheetNames[0];
      const sheet = workbook.Sheets[firstSheetName];
      rows = XLSX.utils.sheet_to_json(sheet, { defval: "" });
    } else {
      throw new Error(`${file.name} समर्थित नहीं है। कृपया .xlsx, .xls, .csv या .json चुनें।`);
    }

    const fileRound = extractRoundFromFilename(file.name);
    const normalized = normalizeRows(rows, yr, fileRound).map((r) => ({
      ...r,
      year: r.year || yr
    }));
    mergedNormalized = mergedNormalized.concat(normalized);
    rawExportRows = rawExportRows.concat(normalized);
  }

  return { normalized: mergedNormalized, rawExportRows };
}

function buildMultiYearIndex(rows, yearFilter = "ALL", roundFilter = "ALL") {
  const filteredRows = rows.filter((r) => {
    if (yearFilter !== "ALL" && String(r.year) !== String(yearFilter)) return false;
    if (roundFilter !== "ALL" && String(r.round) !== String(roundFilter)) return false;
    return true;
  });

  const map = new Map();
  for (const r of filteredRows) {
    const key = `${r.institute}||${r.program}||${r.quota}||${r.seat_type}||${r.gender}`;
    if (!map.has(key)) {
      map.set(key, {
        institute: r.institute,
        program: r.program,
        quota: r.quota,
        seat_type: r.seat_type,
        gender: r.gender,
        byYear: new Map()
      });
    }
    const entry = map.get(key);
    const prev = entry.byYear.get(r.year);
    if (!prev || r.cr > prev.cr) {
      entry.byYear.set(r.year, { cr: r.cr, or: r.or, round: r.round });
    }
  }

  const yearsPresent = [...new Set(rows.map((r) => r.year))].sort();
  const metaEl = document.getElementById("yearMetaNote");
  if (metaEl) {
    metaEl.textContent =
      `उपलब्ध वर्ष: ${yearsPresent.join(", ")} | फ़िल्टर: Year=${yearFilter}, Round=${roundFilter}`;
  }

  groupedTrends = [...map.values()].map((g) => {
    const yearEntries = [...g.byYear.entries()].sort((a, b) => a[0] - b[0]);
    const avgCr = Math.round(yearEntries.reduce((s, [, v]) => s + v.cr, 0) / yearEntries.length);
    const latest = yearEntries[yearEntries.length - 1][1];
    const earliest = yearEntries[0][1];
    let trend = "Stable";
    const orEntries = yearEntries.map(([, v]) => v.or).filter((v) => Number.isFinite(v));
    const avgOr = orEntries.length
      ? Math.round(orEntries.reduce((s, v) => s + v, 0) / orEntries.length)
      : null;

    if (yearEntries.length >= 2) {
      if (latest.cr > earliest.cr * 1.05) trend = "Relaxing ↑";
      else if (latest.cr < earliest.cr * 0.95) trend = "Tighter ↓";
    }
    return {
      ...g,
      avgCr,
      avgOr,
      latestOr: latest.or ?? null,
      latestCr: latest.cr,
      yearsCount: yearEntries.length,
      yearsLabel: yearEntries.map(([y]) => y).join("-"),
      trend
    };
  });

  populateChoiceSelectors();
}

function calcProbability(rank, avgCr, margin) {
  if (rank <= avgCr * 0.78) return { pct: 92, label: "Safe", cls: "high" };
  if (rank <= avgCr * 0.95) return { pct: 76, label: "Safe", cls: "high" };
  if (rank <= avgCr) return { pct: 55, label: "Moderate", cls: "mid" };
  if (rank <= avgCr + margin * 0.5) return { pct: 32, label: "Dream", cls: "low" };
  if (rank <= avgCr + margin) return { pct: 14, label: "Dream", cls: "low" };
  return { pct: 4, label: "Low Shot", cls: "low" };
}

function formatChanceLabel(pct) {
  const safePct = Number(pct) || 0;
  return `${safePct}% Chance`;
}

const DEFAULT_ROUNDS_BY_YEAR = {
  2026: [1, 2, 3, 4, 5],
  2025: [1, 2, 3, 4, 5, 6],
  2024: [1, 2, 3, 4, 5],
  2023: [1, 2, 3, 4, 5, 6],
  2022: [1, 2, 3, 4, 5, 6]
};

const ROUND_LABELS = {
  1: "Round 1 (First)",
  2: "Round 2 (Second)",
  3: "Round 3 (Third)",
  4: "Round 4 (Fourth)",
  5: "Round 5 (Fifth)",
  6: "Round 6 (Sixth)"
};

function normalizeRoundNum(val) {
  if (typeof val === "number") return val;
  const s = String(val ?? "").trim().toLowerCase();
  const wordMap = {
    first: 1,
    second: 2,
    third: 3,
    fourth: 4,
    fifth: 5,
    sixth: 6
  };
  if (wordMap[s]) return wordMap[s];
  const match = s.match(/(\d+)/);
  return match ? Number(match[1]) : null;
}

function syncRoundOptionsForYear() {
  const yearEl = document.getElementById("yearSelect");
  const roundEl = document.getElementById("roundSelect");
  if (!yearEl || !roundEl) return;

  const selectedYear = yearEl.value;
  const prevRound = roundEl.value;
  const roundSet = new Set();

  if (Array.isArray(rawDataset) && rawDataset.length) {
    for (const r of rawDataset) {
      if (selectedYear !== "ALL" && String(r.year) !== String(selectedYear)) continue;
      const n = normalizeRoundNum(r.round);
      if (Number.isInteger(n) && n > 0) roundSet.add(n);
    }
  }

  let rounds = [...roundSet].sort((a, b) => a - b);
  if (!rounds.length && selectedYear !== "ALL") {
    rounds = DEFAULT_ROUNDS_BY_YEAR[Number(selectedYear)] || [];
  }

  const allLabel =
    selectedYear !== "ALL"
      ? `सभी राउंड (1–${rounds.length || 5})`
      : "सभी राउंड";

  roundEl.innerHTML = `<option value="ALL">${escapeHtml(allLabel)}</option>`;
  for (const r of rounds) {
    const opt = document.createElement("option");
    opt.value = String(r);
    opt.textContent = ROUND_LABELS[r] || `Round ${r}`;
    roundEl.appendChild(opt);
  }

  const canKeep = [...roundEl.options].some((o) => o.value === prevRound);
  roundEl.value = canKeep ? prevRound : "ALL";
}

function bindDynamicYearRoundSync() {
  const yearEl = document.getElementById("yearSelect");
  if (!yearEl || yearEl.dataset.roundSyncBound) return;
  yearEl.dataset.roundSyncBound = "1";
  yearEl.addEventListener("change", () => {
    syncRoundOptionsForYear();
  });
}

async function runPredict(chargeQuota = true) {
  bindDynamicYearRoundSync();
  syncRoundOptionsForYear();

  if (typeof window.requireAuthenticatedUser === "function") {
    try {
      window.requireAuthenticatedUser();
    } catch {
      return;
    }
  }

  if (chargeQuota) {
    const rankVal = Number(document.getElementById("rankInput")?.value || 0);
    if (!rankVal || rankVal < 1) {
      alert("कृपया पहले अपनी सही All India Rank दर्ज करें।");
      return;
    }
    const allowed = await consumeQueryOrBlock();
    if (!allowed) return;
  }

  const rank = Number(document.getElementById("rankInput")?.value || 0);
  const yearVal = document.getElementById("yearSelect")?.value || "ALL";
  const roundVal = document.getElementById("roundSelect")?.value || "ALL";
  const quotaVal = document.getElementById("quotaSelect")?.value || "ALL";
  const seatVal = document.getElementById("seatSelect")?.value || "ALL";
  const genderVal = document.getElementById("genderSelect")?.value || "ALL";
  const margin = Number(document.getElementById("marginInput")?.value || 0);

  buildMultiYearIndex(rawDataset, yearVal, roundVal);

  const matches = [];
  for (const g of groupedTrends) {
    if (quotaVal !== "ALL" && g.quota.toLowerCase() !== quotaVal.toLowerCase()) continue;
    if (seatVal !== "ALL" && g.seat_type.toLowerCase() !== seatVal.toLowerCase()) continue;
    if (genderVal !== "ALL" && g.gender.toLowerCase() !== genderVal.toLowerCase()) continue;
    if (rank > g.avgCr + margin) continue;

    const prob = calcProbability(rank, g.avgCr, margin);
    matches.push({ ...g, probPct: prob.pct, tag: prob.label, probCls: prob.cls });
  }

  matches.sort((a, b) => b.probPct - a.probPct || a.avgCr - b.avgCr);
  lastResults = matches;
  renderResults(matches);
  renderChoiceTable();
}

function renderResults(rows) {
  const highChance = rows.filter((r) => r.probPct >= 70).length;
  const midChance = rows.filter((r) => r.probPct >= 45 && r.probPct < 70).length;
  const lowChance = rows.filter((r) => r.probPct < 45).length;

  document.getElementById("statsBar").innerHTML = `
    <span class="badge">कुल विकल्प: ${rows.length}</span>
    <span class="badge safe">High Probability (70%+): ${highChance}</span>
    <span class="badge mod">Moderate Probability (45–69%): ${midChance}</span>
    <span class="badge dream">Low Probability (&lt;45%): ${lowChance}</span>
  `;

  const tbody = document.getElementById("resultBody");
  if (!rows.length) {
    tbody.innerHTML = `<tr><td colspan="10">इस रैंक/फ़िल्टर पर कोई विकल्प नहीं मिला।</td></tr>`;
    return;
  }

  tbody.innerHTML = rows.slice(0, 250).map((r, i) => `
    <tr>
      <td>${i + 1}</td>
      <td><span class="prob-pill ${escapeHtml(r.probCls)}">${escapeHtml(r.probPct)}%</span></td>
      <td><span class="tag ${escapeHtml(r.probCls)}">${escapeHtml(formatChanceLabel(r.probPct))}</span></td>
      <td>${escapeHtml(r.institute)}</td>
      <td>${escapeHtml(r.program)}</td>
      <td>${escapeHtml(r.quota)} / ${escapeHtml(r.seat_type)}</td>
      <td>${r.avgOr ? Number(r.avgOr).toLocaleString() : "-"}</td>
      <td>${r.latestCr ? Number(r.latestCr).toLocaleString() : "-"}</td>
      <td>${Number(r.avgCr).toLocaleString()}</td>
      <td>${escapeHtml(r.trend)} (${escapeHtml(r.yearsLabel)})</td>
    </tr>
  `).join("");
}

function populateChoiceSelectors() {
  const insts = [...new Set(groupedTrends.map((g) => g.institute))].sort();
  const instSel = document.getElementById("choiceInstituteSelect");
  if (!instSel) return;
  const prevInst = instSel.value;
  instSel.innerHTML = insts.map((x) => `<option value="${escapeHtml(x)}">${escapeHtml(x)}</option>`).join("");
  if (prevInst && insts.includes(prevInst)) instSel.value = prevInst;
  updateProgramSelector();
}

function updateProgramSelector() {
  const inst = document.getElementById("choiceInstituteSelect")?.value;
  const progSel = document.getElementById("choiceProgramSelect");
  if (!inst || !progSel) return;
  const progs = [...new Set(groupedTrends.filter((g) => g.institute === inst).map((g) => g.program))].sort();
  progSel.innerHTML = progs.map((p) => `<option value="${escapeHtml(p)}">${escapeHtml(p)}</option>`).join("");
}

function renderChoiceTable() {
  const rank = Number(document.getElementById("rankInput").value) || 0;
  const margin = Number(document.getElementById("marginInput").value) || 0;
  const quotaVal = document.getElementById("quotaSelect").value;
  const seatVal = document.getElementById("seatSelect").value;
  const genderVal = document.getElementById("genderSelect").value;

  const tbody = document.getElementById("choiceBody");
  if (!tbody) return;
  if (!choiceList.length) {
    tbody.innerHTML = `<tr><td colspan="5">ऊपर से Institute और Branch चुनकर Add Choice दबाएँ, या Auto-Build Ideal Order चलाएँ।</td></tr>`;
    return;
  }

  tbody.innerHTML = choiceList.map((c, idx) => {
    const match = groupedTrends.find(
      (g) =>
        g.institute === c.institute &&
        g.program === c.program &&
        (quotaVal === "ALL" || g.quota.toLowerCase() === quotaVal.toLowerCase()) &&
        (seatVal === "ALL" || g.seat_type.toLowerCase() === seatVal.toLowerCase()) &&
        (genderVal === "ALL" || g.gender.toLowerCase() === genderVal.toLowerCase())
    ) || groupedTrends.find((g) => g.institute === c.institute && g.program === c.program);

    const avgCr = match ? match.avgCr : null;
    const prob = avgCr ? calcProbability(rank, avgCr, margin) : { pct: 0, label: "No Data", cls: "low" };
    const statusText = avgCr ? formatChanceLabel(prob.pct) : "No Data";

    return `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(c.institute)}</td>
        <td>${escapeHtml(c.program)}</td>
        <td>${avgCr ? Number(avgCr).toLocaleString() : "-"}</td>
        <td><span class="prob-pill ${escapeHtml(prob.cls)}">${escapeHtml(statusText)}</span></td>
      </tr>
    `;
  }).join("");
}

function resetChoiceScreen() {
  choiceList = [];
  const tbody = document.getElementById("choiceBody");
  if (tbody) tbody.innerHTML = "";
  renderChoiceTable();
}

function resetPredictorScreen() {
  const rankEl = document.getElementById("rankInput");
  if (rankEl) rankEl.value = "";

  const marginEl = document.getElementById("marginInput");
  if (marginEl) marginEl.value = "";

  const tbody = document.getElementById("resultBody");
  if (tbody) tbody.innerHTML = "";

  const statsBar = document.getElementById("statsBar");
  if (statsBar) statsBar.innerHTML = "";

  const emptyMsg = document.getElementById("predictorEmptyState");
  if (emptyMsg) {
    emptyMsg.textContent = "कृपया अपनी All India Rank भरें और 'प्रेडिक्ट करें' पर क्लिक करें।";
  }
}

function autoBuildChoices() {
  resetChoiceScreen();
  if (!lastResults.length) runPredict(false);
  const lowProb = lastResults.filter((r) => r.probPct < 45).slice(0, 12);
  const midProb = lastResults.filter((r) => r.probPct >= 45 && r.probPct < 72).slice(0, 15);
  const highProb = lastResults.filter((r) => r.probPct >= 72).slice(0, 12);
  choiceList = [...lowProb, ...midProb, ...highProb].map((r) => ({
    institute: r.institute,
    program: r.program
  }));
  renderChoiceTable();
}

function renderRoundAnalytics() {
  const counts = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0 };
  rawDataset.forEach((r) => {
    const n = normalizeRoundNum(r.round);
    if (n && counts[n] !== undefined) counts[n] += 1;
  });
  const maxVal = Math.max(1, ...Object.values(counts));
  const box = document.getElementById("roundBars");
  if (!box) return;
  box.innerHTML = Object.entries(counts).map(([round, count]) => `
    <div class="bar-row">
      <div class="bar-meta"><span>Round ${escapeHtml(round)}</span><span>${Number(count).toLocaleString()} records</span></div>
      <div class="bar-track"><div class="bar-fill" style="width:${((count / maxVal) * 100).toFixed(1)}%"></div></div>
    </div>
  `).join("");
}

function switchView(viewName) {
  document.querySelectorAll(".nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  document.querySelectorAll(".view").forEach((s) => s.classList.toggle("active", s.id === `view-${viewName}`));
  document.getElementById("sidebar")?.classList.remove("open");
}

// Event Listeners
document.querySelectorAll(".nav-item").forEach((b) => b.addEventListener("click", () => {
  if (b.dataset.view === "admin" && !isAdmin) {
    openModal("auth");
    const msg = document.getElementById("authMsg");
    if (msg) msg.textContent = "Admin Panel के लिए Admin अकाउंट से लॉगिन करें।";
    return;
  }
  if (b.dataset.view === "choice") resetChoiceScreen();
  if (b.dataset.view === "predictor") resetPredictorScreen();
  switchView(b.dataset.view);
}));

document.getElementById("menuToggle")?.addEventListener("click", () => document.getElementById("sidebar")?.classList.toggle("open"));
document.getElementById("jumpChoiceBtn")?.addEventListener("click", () => {
  resetChoiceScreen();
  switchView("choice");
});
document.getElementById("runBtn")?.addEventListener("click", () => runPredict(true));
document.getElementById("choiceInstituteSelect")?.addEventListener("change", updateProgramSelector);
document.getElementById("addChoiceBtn")?.addEventListener("click", () => {
  choiceList.push({
    institute: document.getElementById("choiceInstituteSelect").value,
    program: document.getElementById("choiceProgramSelect").value
  });
  renderChoiceTable();
});
document.getElementById("autoChoiceBtn")?.addEventListener("click", autoBuildChoices);
document.getElementById("printBtn")?.addEventListener("click", () => window.print());

document.getElementById("exportCsvBtn")?.addEventListener("click", () => {
  if (!lastResults.length) return;
  const lines = ["Priority,Prob_Pct,Category,Institute,Program,Quota,Seat_Type,Avg_CR,Trend"];
  lastResults.forEach((r, i) => lines.push([i + 1, r.probPct, r.tag, r.institute, r.program, r.quota, r.seat_type, r.avgCr, r.trend].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(",")));
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "SBM_MultiYear_Predictions.csv";
  a.click();
});

document.getElementById("exportChoiceCsvBtn")?.addEventListener("click", () => {
  const rank = Number(document.getElementById("rankInput").value) || 0;
  const margin = Number(document.getElementById("marginInput").value) || 0;
  const lines = ["Choice_No,Institute,Program,Avg_CR,Probability_Pct,Status"];
  choiceList.forEach((c, i) => {
    const g = groupedTrends.find((x) => x.institute === c.institute && x.program === c.program);
    const p = g ? calcProbability(rank, g.avgCr, margin) : { pct: 0, label: "No Data" };
    lines.push([i + 1, c.institute, c.program, g ? g.avgCr : "", p.pct, p.label].map((v) => `"${String(v).replace(/"/g, '""')}"`).join(","));
  });
  const blob = new Blob(["\uFEFF" + lines.join("\n")], { type: "text/csv;charset=utf-8;" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "SBM_Choice_Filling_Order.csv";
  a.click();
});

// Auth Modal Events (explicit DOM lookups, no implicit globals)
document.getElementById("openAuthBtn")?.addEventListener("click", () => openModal("auth"));
document.getElementById("openAdminLoginBtn")?.addEventListener("click", () => {
  openModal("auth");
  const msg = document.getElementById("authMsg");
  if (msg) msg.textContent = "Admin ईमेल/पासवर्ड या Google से लॉगिन करें।";
});
document.getElementById("closeModalBtn")?.addEventListener("click", closeModal);

document.getElementById("loginBtn")?.addEventListener("click", async () => {
  const emailEl = document.getElementById("modalAuthEmail");
  const passEl = document.getElementById("modalAuthPassword");
  const msgEl = document.getElementById("authMsg");
  if (!db) return;
  try {
    await firebase.auth().signInWithEmailAndPassword(emailEl?.value?.trim() || "", passEl?.value || "");
    closeModal();
  } catch (e) {
    if (msgEl) msgEl.textContent = e.message;
  }
});

document.getElementById("signupBtn")?.addEventListener("click", async () => {
  const emailEl = document.getElementById("modalAuthEmail");
  const passEl = document.getElementById("modalAuthPassword");
  const msgEl = document.getElementById("authMsg");
  if (!db) return;
  try {
    await firebase.auth().createUserWithEmailAndPassword(emailEl?.value?.trim() || "", passEl?.value || "");
    closeModal();
  } catch (e) {
    if (msgEl) msgEl.textContent = e.message;
  }
});

document.getElementById("modalGoogleLoginBtn")?.addEventListener("click", async () => {
  const msgEl = document.getElementById("authMsg");
  if (!db) return;
  try {
    await firebase.auth().signInWithPopup(new firebase.auth.GoogleAuthProvider());
    closeModal();
  } catch (e) {
    if (msgEl) msgEl.textContent = e.message;
  }
});

document.getElementById("logoutBtn")?.addEventListener("click", () => firebase.auth().signOut());

document.getElementById("payNowBtn")?.addEventListener("click", async () => {
  const msgEl = document.getElementById("authMsg");
  if (msgEl) {
    msgEl.textContent = "मैन्युअल UPI QR से ₹100 भेजें और नीचे UTR दर्ज करें (या Admin से +3 Queries पैक लें)।";
  }
});

// Admin Panel Events
document.getElementById("adminUploadBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  if (!isAdmin) {
    if (statusEl) statusEl.textContent = "केवल Verified Admin ही डेटा अपलोड कर सकता है।";
    return;
  }

  const fileInput = document.getElementById("adminJsonFile");
  const yearVal = Number(document.getElementById("adminYearInput")?.value) || 2026;
  const files = fileInput?.files ? [...fileInput.files] : [];

  if (!files.length) {
    if (statusEl) statusEl.textContent = "कृपया कम से कम एक Excel (.xlsx/.xls), CSV या JSON फ़ाइल चुनें।";
    return;
  }

  try {
    if (statusEl) statusEl.textContent = "फ़ाइल पढ़ी जा रही है और JSON में बदली जा रही है...";
    const { normalized } = await parseDatasetFiles(files, yearVal);

    if (!normalized.length) {
      throw new Error("फ़ाइल में मान्य cutoff rows नहीं मिलीं (Institute/Closing Rank कॉलम चेक करें)।");
    }

    const normalizeRoundKey = (val) => {
      if (typeof normalizeRoundNum === "function") {
        const n = normalizeRoundNum(val);
        if (Number.isInteger(n) && n > 0) return String(n);
      }
      const s = String(val ?? "").trim().toLowerCase();
      const map = {
        first: "1",
        second: "2",
        third: "3",
        fourth: "4",
        fifth: "5",
        sixth: "6"
      };
      if (map[s]) return map[s];
      const match = s.match(/(\d+)/);
      return match ? match[1] : s;
    };

    const makeKey = (r) =>
      [
        Number(r.year) || yearVal,
        normalizeRoundKey(r.round),
        String(r.institute ?? "").trim(),
        String(r.program ?? "").trim(),
        String(r.quota ?? "").trim(),
        String(r.seat_type ?? "").trim(),
        String(r.gender ?? "").trim(),
        String(r.or ?? "").trim(),
        String(r.cr ?? "").trim()
      ].join("||");

    const mergedMap = new Map();
    const existingRows = Array.isArray(rawDataset) ? rawDataset : [];

    for (const r of existingRows) {
      const key = makeKey(r);
      if (!mergedMap.has(key)) {
        mergedMap.set(key, r);
      }
    }

    let addedOrUpdatedCount = 0;
    let duplicateSkippedCount = 0;

    for (const r of normalized) {
      const key = makeKey(r);
      if (mergedMap.has(key)) {
        duplicateSkippedCount++;
        continue;
      }
      mergedMap.set(key, r);
      addedOrUpdatedCount++;
    }

    rawDataset = [...mergedMap.values()];
    document.getElementById("recordCount").textContent = `लोड रिकॉर्ड्स: ${rawDataset.length.toLocaleString()}`;
    renderRoundAnalytics();
    if (typeof syncRoundOptionsForYear === "function") {
      syncRoundOptionsForYear();
    }
    if (typeof populateMatrixFilters === "function") {
      populateMatrixFilters(true);
    }
    if (typeof renderRoundMatrixAnalytics === "function") {
      renderRoundMatrixAnalytics();
    }

    const rankVal = Number(document.getElementById("rankInput")?.value || 0);
    if (rankVal > 0) {
      await runPredict(false);
    }

    const yearTotalCount = rawDataset.filter((r) => Number(r.year) === Number(yearVal)).length;

    if (db && currentUser) {
      await db.collection("dataset_meta").doc(`year_${yearVal}`).set(
        {
          year: yearVal,
          files: files.map((f) => f.name),
          sourceType: "excel-or-json-auto-converted",
          uploadedBatchCount: normalized.length,
          recordsCount: yearTotalCount,
          totalMergedRecords: rawDataset.length,
          updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
          updatedBy: currentUser.uid
        },
        { merge: true }
      );
    }

    if (statusEl) {
      statusEl.textContent =
        `सफल: ${yearVal} के ${addedOrUpdatedCount.toLocaleString()} रिकॉर्ड्स जुड़े ` +
        `(Duplicates skipped: ${duplicateSkippedCount.toLocaleString()} | ${yearVal} Total: ${yearTotalCount.toLocaleString()} | Dataset: ${rawDataset.length.toLocaleString()})।`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `अपलोड त्रुटि: ${err.message}`;
  }
});

async function loadAdminDashboard() {
  const tbody = document.getElementById("adminUsersBody");
  const statusEl = document.getElementById("adminStatusMsg");
  if (!db) {
    if (statusEl) statusEl.textContent = "Firestore initialized नहीं है।";
    return;
  }
  if (!isAdmin) {
    if (statusEl) statusEl.textContent = "केवल Verified Admin ही Dashboard देख सकता है।";
    return;
  }

  if (tbody) {
    tbody.innerHTML = `<tr><td colspan="6">डेटा लोड हो रहा है...</td></tr>`;
  }

  try {
    let stats = {};
    try {
      const statsSnap = await db.collection("site_stats").doc("overview").get();
      if (statsSnap.exists) stats = statsSnap.data() || {};
    } catch (statsErr) {
      console.warn("site_stats read warning:", statsErr);
    }

    const usersSnap = await db.collection("users").limit(200).get();
    if (!tbody) return;

    const docs = [];
    usersSnap.forEach((doc) => {
      docs.push({ id: doc.id, data: doc.data() || {} });
    });

    docs.sort((a, b) => {
      const ta = a.data.lastLoginAt?.toMillis ? a.data.lastLoginAt.toMillis() : 0;
      const tb = b.data.lastLoginAt?.toMillis ? b.data.lastLoginAt.toMillis() : 0;
      return tb - ta;
    });

    let paidCount = 0;
    let sumVisits = 0;

    const rows = docs.map(({ id: uid, data: u }) => {
      const isPaid = Boolean(u.isPaid ?? u.paid);
      if (isPaid) paidCount++;
      const visits = Number(u.visitCount || u.visitsCount || 0);
      sumVisits += visits;
      const queriesUsed = Number(u.freeQueriesUsed ?? u.queriesUsed ?? 0);

      return `
        <tr>
          <td>${escapeHtml(u.email || u.displayName || "-")}</td>
          <td>
            <code>${escapeHtml(uid)}</code>
            <button type="button" onclick="copyUidAndFill('${escapeHtml(uid)}')">Copy</button>
          </td>
          <td>${visits.toLocaleString()}</td>
          <td>${queriesUsed.toLocaleString()}</td>
          <td>${isPaid ? "PAID (ON)" : "FREE (OFF)"}</td>
          <td>
            <button type="button" onclick="toggleStudentPaid('${escapeHtml(uid)}', ${!isPaid})">
              ${isPaid ? "Turn OFF" : "Turn ON"}
            </button>
          </td>
        </tr>
      `;
    });

    tbody.innerHTML = rows.length
      ? rows.join("")
      : `<tr><td colspan="6">अभी कोई स्टूडेंट रिकॉर्ड नहीं मिला।</td></tr>`;

    const uniqueEl = document.getElementById("statUniqueVisitors");
    const totalEl = document.getElementById("statTotalVisits");
    const paidEl = document.getElementById("statPaidUsers");

    if (uniqueEl) {
      uniqueEl.textContent = `Unique Visitors: ${Number(stats.uniqueVisitors ?? docs.length).toLocaleString()}`;
    }
    if (totalEl) {
      totalEl.textContent = `Total Visits: ${Number(stats.totalVisits ?? sumVisits).toLocaleString()}`;
    }
    if (paidEl) {
      paidEl.textContent = `Paid Students: ${paidCount}`;
    }

    if (statusEl) {
      statusEl.textContent = `Dashboard अपडेटेड: कुल ${docs.length} यूज़र रिकॉर्ड मिले।`;
    }

        if (typeof loadAdminPayments === "function") {
      await loadAdminPayments();
    }

  } catch (err) {
    console.error("loadAdminDashboard error:", err);
    if (tbody) {
      tbody.innerHTML = `<tr><td colspan="6">Error: ${escapeHtml(err.message || String(err))}</td></tr>`;
    }
    if (statusEl) {
      statusEl.textContent = `Dashboard Error: ${err.message || err}`;
    }
  }
}

window.loadAdminDashboard = loadAdminDashboard;

window.copyUidAndFill = function (uid) {
  navigator.clipboard?.writeText(uid).catch(() => {});
  const uidInput = document.getElementById("adminStudentUid");
  if (uidInput) uidInput.value = uid;
};

window.toggleStudentPaid = async function (uid, nextPaidState) {
  if (!db || !isAdmin) return;
  try {
    await db.collection("users").doc(uid).set(
      {
        isPaid: Boolean(nextPaidState),
        updatedAt: firebase.firestore.FieldValue.serverTimestamp()
      },
      { merge: true }
    );
    await loadAdminDashboard();
  } catch (err) {
    console.error("toggleStudentPaid error:", err);
    const statusEl = document.getElementById("adminStatusMsg");
    if (statusEl) statusEl.textContent = `Update Error: ${err.message || err}`;
  }
};

async function loadAdminQueries() {
  const tbody = document.getElementById("adminQueriesBody");
  const statusEl = document.getElementById("adminStatusMsg");
  if (!tbody) return;

  if (!db) {
    tbody.innerHTML = `<tr><td colspan="4">Firestore initialized नहीं है।</td></tr>`;
    return;
  }
  if (!isAdmin) {
    tbody.innerHTML = `<tr><td colspan="4">Admin लॉगिन के बाद क्वेरीज़ दिखेंगी...</td></tr>`;
    return;
  }

  tbody.innerHTML = `<tr><td colspan="4">क्वेरीज़ लोड हो रही हैं...</td></tr>`;

  try {
    const snap = await db.collection("queries").limit(200).get();
    const items = [];
    snap.forEach((doc) => {
      items.push({ id: doc.id, data: doc.data() || {} });
    });

    items.sort((a, b) => {
      const ta = a.data.createdAt?.toMillis ? a.data.createdAt.toMillis() : 0;
      const tb = b.data.createdAt?.toMillis ? b.data.createdAt.toMillis() : 0;
      return tb - ta;
    });

    if (!items.length) {
      tbody.innerHTML = `<tr><td colspan="4">अभी कोई स्टूडेंट क्वेरी नहीं मिली।</td></tr>`;
      return;
    }

    tbody.innerHTML = items.map(({ id, data: q }) => {
      const student = q.studentEmail || q.uid || "Guest";
      const yrRank = `${q.yearRound || "-"} / Rank: ${q.rank || "-"}`;
      const status = q.status || "open";
      const isResolved = status === "resolved";

      return `
        <tr>
          <td>${escapeHtml(student)}</td>
          <td>${escapeHtml(yrRank)}</td>
          <td>${escapeHtml(q.message || "")}</td>
          <td>
            <span>${escapeHtml(status)}</span>
            <button type="button" style="margin-left:8px;" onclick="toggleQueryStatus('${escapeHtml(id)}', '${isResolved ? "open" : "resolved"}')">
              ${isResolved ? "Reopen" : "Mark Done"}
            </button>
          </td>
        </tr>
      `;
    }).join("");
  } catch (err) {
    console.error("loadAdminQueries error:", err);
    tbody.innerHTML = `<tr><td colspan="4">Error: ${escapeHtml(err.message || String(err))}</td></tr>`;
    if (statusEl) statusEl.textContent = `Queries Error: ${err.message || err}`;
  }
}

window.loadAdminQueries = loadAdminQueries;

window.toggleQueryStatus = async function (docId, nextStatus) {
  if (!db || !isAdmin || !docId) return;
  try {
    await db.collection("queries").doc(docId).set(
      {
        status: nextStatus,
        updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
        updatedBy: currentUser?.uid || null
      },
      { merge: true }
    );
    await loadAdminQueries();
  } catch (err) {
    console.error("toggleQueryStatus error:", err);
  }
};

document.getElementById("adminRefreshDashboardBtn")?.addEventListener("click", async () => {
  await loadAdminDashboard();
  await loadAdminQueries();
});

document.getElementById("adminRefreshQueriesBtn")?.addEventListener("click", async () => {
  await loadAdminQueries();
});

// Helper: Round को "R1", "R2", "R3", "R4", "R5", "R6" में normalize करना
function normalizeRoundValue(rawRound, fallbackRound = "") {
  const candidate = String(rawRound ?? "").trim() || String(fallbackRound ?? "").trim();
  if (!candidate) return "";

  const lower = candidate.toLowerCase();
  const wordMap = {
    first: "R1",
    second: "R2",
    third: "R3",
    fourth: "R4",
    fifth: "R5",
    sixth: "R6"
  };
  if (wordMap[lower]) return wordMap[lower];

  const match = candidate.match(/(\d+)/);
  if (match) return `R${Number(match[1])}`;

  return candidate.toUpperCase();
}

// Helper: JSON फ़ाइल डाउनलोड करने के लिए
function triggerJsonDownload(data, filename) {
  const blob = new Blob([JSON.stringify(data, null, 2)], {
    type: "application/json;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

// Helper: rows को clean + deduplicated बनाना (round blank न रहे)
function buildCleanExportRows(rows, yearVal, fallbackRound = "") {
  const uniqueMap = new Map();

  for (const r of rows || []) {
    const normalizedRound = normalizeRoundValue(
      r.round ?? r.Round ?? r.ROUND ?? r.round_no ?? r.roundName,
      fallbackRound
    );
    const cleanRow = {
      ...r,
      year: Number(r.year ?? r.Year ?? yearVal) || yearVal,
      round: normalizedRound
    };

    const key = [
      cleanRow.year,
      cleanRow.round,
      cleanRow.institute ?? "",
      cleanRow.program ?? "",
      cleanRow.quota ?? "",
      cleanRow.seat_type ?? "",
      cleanRow.gender ?? "",
      cleanRow.or ?? "",
      cleanRow.cr ?? ""
    ].join("||");

    if (!uniqueMap.has(key)) {
      uniqueMap.set(key, cleanRow);
    }
  }

  return [...uniqueMap.values()];
}

// Excel/CSV/JSON को सीधे cleaned JSON फ़ाइल में डाउनलोड करने के लिए
// (यदि HTML में adminRoundSelect हो तो selected round के हिसाब से, वरना ALL rounds की cleaned JSON और उपलब्ध rounds की अलग-अलग JSON)
document.getElementById("adminDownloadJsonBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  const fileInput = document.getElementById("adminJsonFile");
  const yearVal = Number(document.getElementById("adminYearInput")?.value) || 2026;
  const roundSelectVal = document.getElementById("adminRoundSelect")?.value || "ALL";
  const files = fileInput?.files ? [...fileInput.files] : [];

  if (!files.length) {
    if (statusEl) statusEl.textContent = "पहले Excel या CSV फ़ाइल चुनें।";
    return;
  }

  try {
    const fallbackRound = roundSelectVal !== "ALL" ? roundSelectVal : "";
    const { rawExportRows } = await parseDatasetFiles(files, yearVal);
    const cleanExportRows = buildCleanExportRows(rawExportRows, yearVal, fallbackRound);

    if (!cleanExportRows.length) {
      if (statusEl) statusEl.textContent = "फ़ाइल में एक्सपोर्ट करने योग्य रिकॉर्ड नहीं मिले।";
      return;
    }

    const blankRoundCount = cleanExportRows.filter((r) => !r.round).length;

    // 1) Combined year JSON डाउनलोड
    const combinedFilename =
      roundSelectVal !== "ALL"
        ? `data_${yearVal}_${normalizeRoundValue(roundSelectVal)}_cleaned.json`
        : `data_${yearVal}_cleaned.json`;
    triggerJsonDownload(cleanExportRows, combinedFilename);

    // 2) यदि ALL चुना है, तो हर round की अलग-अलग JSON भी डाउनलोड करें (थोड़े अंतराल के साथ)
    const roundsPresent = [...new Set(cleanExportRows.map((r) => r.round).filter(Boolean))].sort();
    let separateCount = 0;

    if (roundSelectVal === "ALL" && roundsPresent.length > 1) {
      roundsPresent.forEach((rnd, idx) => {
        const roundRows = cleanExportRows.filter((r) => r.round === rnd);
        setTimeout(() => {
          triggerJsonDownload(roundRows, `data_${yearVal}_${rnd}_cleaned.json`);
        }, (idx + 1) * 350);
        separateCount++;
      });
    }

    if (statusEl) {
      const roundInfo = separateCount
        ? ` + ${separateCount} round-wise files (${roundsPresent.join(", ")})`
        : ` | Round: ${roundsPresent.join(", ") || "N/A"}`;
      const warnInfo = blankRoundCount
        ? ` | चेतावनी: ${blankRoundCount} rows में round खाली है`
        : "";
      statusEl.textContent =
        `${combinedFilename} तैयार (${cleanExportRows.length.toLocaleString()} unique रिकॉर्ड्स${roundInfo}${warnInfo})।`;
    }
  } catch (err) {
    if (statusEl) statusEl.textContent = `JSON कन्वर्ज़न त्रुटि: ${err.message}`;
  }
});

document.getElementById("adminGrantPaidBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  const uid = document.getElementById("adminStudentUid")?.value.trim();
  if (!isAdmin) return (statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।");
  if (!uid) return (statusEl.textContent = "कृपया Student UID डालें।");
  try {
    await setStudentPaidStatus(uid, true);
  } catch (err) {
    statusEl.textContent = `Rights अपडेट नहीं हो सके: ${err.message}`;
  }
});

document.getElementById("adminRevokePaidBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  const uid = document.getElementById("adminStudentUid")?.value.trim();
  if (!isAdmin) return (statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।");
  if (!uid) return (statusEl.textContent = "कृपया Student UID डालें।");
  try {
    await setStudentPaidStatus(uid, false);
  } catch (err) {
    statusEl.textContent = `Rights हटाए नहीं जा सके: ${err.message}`;
  }
});

document.getElementById("adminTogglePaywallBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  if (!isAdmin) {
    if (statusEl) statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।";
    return;
  }
  await setPaywallEnabled(!PAYWALL_ENABLED);
});

// Admin: Add +3 Queries Pack (₹100 UPI manual verification)
document.getElementById("adminAddPackBtn")?.addEventListener("click", async () => {
  const statusEl = document.getElementById("adminStatusMsg");
  const uid = document.getElementById("adminStudentUid")?.value.trim();
  const utr = document.getElementById("adminUtrInput")?.value.trim() || "";

  if (!isAdmin) {
    if (statusEl) statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।";
    return;
  }
  if (!uid) {
    if (statusEl) statusEl.textContent = "कृपया Student UID डालें।";
    return;
  }

  try {
    await addStudentQueryPack(uid, 3, utr);
  } catch (err) {
    if (statusEl) statusEl.textContent = `Pack जोड़ने में त्रुटि: ${err.message}`;
  }
});

const adminAddMockPdfBtn = document.getElementById("adminAddMockPdfBtn");
if (adminAddMockPdfBtn) {
  adminAddMockPdfBtn.addEventListener("click", async () => {
    const uid = document.getElementById("adminStudentUid")?.value.trim();
    const utr = document.getElementById("adminUtrInput")?.value.trim() || "";
    const statusEl = document.getElementById("adminStatusMsg");

    if (!isAdmin || !db || !currentUser) {
      if (statusEl) statusEl.textContent = "पहले Admin अकाउंट से लॉगिन करें।";
      return;
    }
    if (!uid) {
      if (statusEl) statusEl.textContent = "कृपया Student UID डालें।";
      return;
    }

    try {
      const userRef = db.collection("users").doc(uid);
      let updatedPdfCredits = 0;

      await db.runTransaction(async (tx) => {
        const snap = await tx.get(userRef);
        const currentCredits = snap.exists ? Number(snap.data()?.mockPdfCredits || 0) : 0;
        updatedPdfCredits = currentCredits + 1;
        tx.set(
          userRef,
          {
            mockPdfCredits: updatedPdfCredits,
            lastMockPaymentUtr: utr || "manual-admin",
            updatedAt: firebase.firestore.FieldValue.serverTimestamp(),
            updatedBy: currentUser.uid
          },
          { merge: true }
        );
      });

      if (statusEl) {
        statusEl.textContent = `UID ${uid} के लिए +1 Mock PDF Credit जुड़ गया (Total: ${updatedPdfCredits})।`;
      }
    } catch (err) {
      console.error("Mock PDF Credit Error:", err);
      if (statusEl) {
        statusEl.textContent = `त्रुटि: ${err?.message || err}`;
      }
    }
  });
}

// Student: Submit UTR request to Firestore (zero-cost queue for Admin review)
document.getElementById("submitUtrBtn")?.addEventListener("click", async () => {
  const utrEl = document.getElementById("payUtrInput");
  const msgEl = document.getElementById("utrStatusMsg");
  const utr = utrEl?.value.trim() || "";

  if (!currentUser || !db) {
    if (msgEl) msgEl.textContent = "कृपया पहले Login करें ताकि आपका UID रिकॉर्ड हो सके।";
    return;
  }
  if (utr.length < 6) {
    if (msgEl) msgEl.textContent = "कृपया सही UTR / Transaction Ref नंबर डालें।";
    return;
  }

  try {
    await db.collection("payment_requests").add({
      uid: currentUser.uid,
      email: currentUser.email || "",
      amount: 100,
      packQueries: 3,
      utr,
      status: "pending",
      createdAt: firebase.firestore.FieldValue.serverTimestamp()
    });
    if (utrEl) utrEl.value = "";
    if (msgEl) msgEl.textContent = "UTR दर्ज हो गया। वेरिफ़िकेशन के बाद +3 Queries जुड़ जाएँगी।";
  } catch (err) {
    if (msgEl) msgEl.textContent = `दर्ज नहीं हो सका: ${err.message}`;
  }
});

(async function init() {
  initFirebase();
  const candidateYears = [2026, 2025, 2024, 2023, 2022];
  let merged = [];

  for (const yr of candidateYears) {
    try {
      const res = await fetch(`Data/data_${yr}_cleaned.json`);
      if (!res.ok) {
        console.warn(`Year ${yr} fetch status:`, res.status);
        continue;
      }
      const rawJson = await res.json();
      const normalized = normalizeRows(rawJson, yr).map((row) => ({
        ...row,
        round: row.round && String(row.round).trim() ? String(row.round).trim() : "Round N/A"
      }));

      console.log(`Year ${yr}: raw=${Array.isArray(rawJson) ? rawJson.length : 0}, normalized=${normalized.length}`);
      merged = merged.concat(normalized);
    } catch (err) {
      console.error(`Year ${yr} load error:`, err);
    }
  }

  if (merged.length) {
    rawDataset = merged;
    document.getElementById("recordCount").textContent = `लोड रिकॉर्ड्स: ${rawDataset.length.toLocaleString()}`;
    syncRoundOptionsForYear();
    renderRoundAnalytics();
    window.allCutoffRows = rawDataset;
    renderCutoffInfographic(window.allCutoffRows);
    resetPredictorScreen();
    populateMatrixFilters(true);

    const matrixRoundSelect = document.getElementById("matrixRoundSelect");
    const matrixYearSelect = document.getElementById("matrixYearSelect");
    if (matrixRoundSelect && matrixYearSelect) {
      const syncMatrixRounds = () => {
        const selectedYear = matrixYearSelect.value;
        const roundsForYear = [...new Set(
          rawDataset
            .filter((r) => selectedYear === "ALL" || String(r.year) === String(selectedYear))
            .map((r) => String(r.round || "").trim())
            .filter(Boolean)
        )];
        const existingValues = new Set([...matrixRoundSelect.options].map((o) => o.value));
        roundsForYear.forEach((rnd) => {
          if (!existingValues.has(rnd)) {
            const opt = document.createElement("option");
            opt.value = rnd;
            opt.textContent = rnd;
            matrixRoundSelect.appendChild(opt);
          }
        });
      };

      syncMatrixRounds();
      matrixYearSelect.addEventListener("change", () => {
        syncMatrixRounds();
        renderRoundMatrixAnalytics();
      });
    }

    renderRoundMatrixAnalytics();
  } else {
    document.getElementById("recordCount").textContent = "Data/data_2026_cleaned.json उपलब्ध नहीं";
  }
})();

(function initAdvancedMockTool() {
  const tbody = document.getElementById("mockTestsBody");
  const addRowBtn = document.getElementById("addMockRowBtn");
  const analyzeBtn = document.getElementById("runMockAnalysisBtn");
  const pdfBtn = document.getElementById("downloadMockPdfBtn");
  const unlockBtn = document.getElementById("unlockMockPdfBtn");
  const paymentBox = document.getElementById("mockPaymentBox");
  const resultBox = document.getElementById("mockAnalysisResult");

  if (!tbody) return;

  function createRow(name = "", p = "", c = "", m = "", rank = "") {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input type="text" class="mt-name" value="${escapeHtml(name)}" placeholder="उदा. RBTS-01" style="width:110px;" /></td>
      <td><input type="number" class="mt-p" min="-25" max="100" value="${p}" style="width:70px;" /></td>
      <td><input type="number" class="mt-c" min="-25" max="100" value="${c}" style="width:70px;" /></td>
      <td><input type="number" class="mt-m" min="-25" max="100" value="${m}" style="width:70px;" /></td>
      <td class="mt-total">-</td>
      <td><input type="number" class="mt-rank" min="1" value="${rank}" style="width:70px;" /></td>
      <td class="mt-gap">-</td>
      <td><button type="button" class="btn secondary mt-del">✕</button></td>
    `;
    tbody.appendChild(tr);
  }

  createRow("RBTS-01", 49, 90, 37, 5);
  createRow("RBTS-02", "", "", "", "");
  createRow("RBTS-03", "", "", "", "");

  function computeSummary() {
    const target = Number(document.getElementById("mockTargetScore")?.value || 170);
    const rows = [...tbody.querySelectorAll("tr")];
    let count = 0, sumP = 0, sumC = 0, sumM = 0, sumT = 0, bestT = -999, bestRank = Infinity;

    rows.forEach((tr) => {
      const pVal = tr.querySelector(".mt-p")?.value;
      const cVal = tr.querySelector(".mt-c")?.value;
      const mVal = tr.querySelector(".mt-m")?.value;
      if (pVal === "" && cVal === "" && mVal === "") {
        tr.querySelector(".mt-total").textContent = "-";
        tr.querySelector(".mt-gap").textContent = "-";
        return;
      }
      const p = Number(pVal || 0);
      const c = Number(cVal || 0);
      const m = Number(mVal || 0);
      const total = p + c + m;
      const gap = total - target;
      const rank = Number(tr.querySelector(".mt-rank")?.value || 0);

      tr.querySelector(".mt-total").textContent = total;
      tr.querySelector(".mt-gap").textContent = gap >= 0 ? `+${gap}` : `${gap}`;

      count++;
      sumP += p;
      sumC += c;
      sumM += m;
      sumT += total;
      if (total > bestT) bestT = total;
      if (rank > 0 && rank < bestRank) bestRank = rank;
    });

    if (!count) {
      if (resultBox) resultBox.innerHTML = "कृपया कम से कम एक टेस्ट के अंक दर्ज करें।";
      return null;
    }

    const avgP = (sumP / count).toFixed(1);
    const avgC = (sumC / count).toFixed(1);
    const avgM = (sumM / count).toFixed(1);
    const avgT = (sumT / count).toFixed(1);
    const avgGap = (avgT - target).toFixed(1);

    const weakest =
      Number(avgP) <= Number(avgC) && Number(avgP) <= Number(avgM)
        ? "Physics"
        : Number(avgC) <= Number(avgP) && Number(avgC) <= Number(avgM)
        ? "Chemistry"
        : "Mathematics";

    const strongest =
      Number(avgP) >= Number(avgC) && Number(avgP) >= Number(avgM)
        ? "Physics"
        : Number(avgC) >= Number(avgP) && Number(avgC) >= Number(avgM)
        ? "Chemistry"
        : "Mathematics";

    const student = (document.getElementById("mockStudentName")?.value || "Student").trim();
    if (resultBox) {
      resultBox.innerHTML = `
        <p><strong>Student:</strong> ${escapeHtml(student)} | <strong>Tests Reviewed:</strong> ${count}</p>
        <p><strong>Average Score:</strong> ${avgT} / 300 (${((avgT / 300) * 100).toFixed(2)}%) | <strong>Avg Gap to ${target}:</strong> ${avgGap >= 0 ? "+" : ""}${avgGap}</p>
        <p><strong>Subject Averages:</strong> Physics ${avgP} | Chemistry ${avgC} | Maths ${avgM}</p>
        <p><strong>Highest Score:</strong> ${bestT} | <strong>Best Batch Rank:</strong> ${bestRank < Infinity ? bestRank : "-"}</p>
        <p><strong>Strength:</strong> ${strongest} | <strong>Highest-Priority Improvement:</strong> ${weakest}</p>
      `;
    }

    return { count, avgT, avgP, avgC, avgM, bestT, bestRank, weakest, strongest };
  }

  function buildPrintReport() {
    const reportEl = document.getElementById("mockPrintReport");
    if (!reportEl || !tbody) return;

    const studentName = (document.getElementById("mockStudentName")?.value || "Student").trim();
    const targetScore = Number(document.getElementById("mockTargetScore")?.value || 170);
    const rows = [...tbody.querySelectorAll("tr")];

    const records = [];
    rows.forEach((tr, idx) => {
      const name = tr.querySelector(".mt-name")?.value?.trim() || `Test-${idx + 1}`;
      const pVal = tr.querySelector(".mt-p")?.value;
      const cVal = tr.querySelector(".mt-c")?.value;
      const mVal = tr.querySelector(".mt-m")?.value;
      const rankRaw = tr.querySelector(".mt-rank")?.value;
      if (pVal === "" && cVal === "" && mVal === "") return;

      const p = Number(pVal || 0);
      const c = Number(cVal || 0);
      const m = Number(mVal || 0);
      const total = p + c + m;
      const pct = ((total / 300) * 100).toFixed(2);
      const gap = total - targetScore;
      const rank = rankRaw !== "" ? Number(rankRaw) : null;
      records.push({ name, p, c, m, total, pct, rank, gap });
    });

    if (!records.length) return;

    const n = records.length;
    const sumP = records.reduce((s, r) => s + r.p, 0);
    const sumC = records.reduce((s, r) => s + r.c, 0);
    const sumM = records.reduce((s, r) => s + r.m, 0);
    const sumT = records.reduce((s, r) => s + r.total, 0);
    const avgT = (sumT / n).toFixed(1);
    const avgPct = ((sumT / (n * 300)) * 100).toFixed(2);
    const avgGap = (Number(avgT) - targetScore).toFixed(1);

    const ranks = records.map((r) => r.rank).filter((x) => Number.isFinite(x) && x > 0);
    const avgRank = ranks.length ? (ranks.reduce((a, b) => a + b, 0) / ranks.length).toFixed(1) : "-";
    const bestRank = ranks.length ? Math.min(...ranks) : "-";

    const bestTest = records.reduce((a, b) => (b.total > a.total ? b : a), records[0]);
    const lowestTest = records.reduce((a, b) => (b.total < a.total ? b : a), records[0]);

    const rangeInfo = (key) => {
      const vals = records.map((r) => r[key]);
      return {
        min: Math.min(...vals),
        max: Math.max(...vals),
        avg: (vals.reduce((a, b) => a + b, 0) / n).toFixed(1)
      };
    };
    const phy = rangeInfo("p");
    const chem = rangeInfo("c");
    const math = rangeInfo("m");

    const subjects = [
      { name: "Physics", avg: Number(phy.avg), info: phy },
      { name: "Chemistry", avg: Number(chem.avg), info: chem },
      { name: "Mathematics", avg: Number(math.avg), info: math }
    ].sort((a, b) => a.avg - b.avg);

    const weakestSub = subjects[0];
    const strongestSub = subjects[2];

    let biggestJump = null;
    let biggestDrop = null;
    for (let i = 1; i < records.length; i++) {
      const diff = records[i].total - records[i - 1].total;
      if (!biggestJump || diff > biggestJump.diff) {
        biggestJump = { from: records[i - 1].name, to: records[i].name, diff };
      }
      if (!biggestDrop || diff < biggestDrop.diff) {
        biggestDrop = { from: records[i - 1].name, to: records[i].name, diff };
      }
    }

    const m1 = Math.min(targetScore, Math.max(150, Math.round(Number(avgT) + 7)));
    const m2 = Math.min(targetScore, Math.max(m1 + 10, Math.round((Number(avgT) + targetScore) / 2)));

    const testRowsHtml = records
      .map(
        (r) => `
          <tr>
            <td>${escapeHtml(r.name)}</td>
            <td>${r.p}</td>
            <td>${r.c}</td>
            <td>${r.m}</td>
            <td><strong>${r.total}</strong></td>
            <td>${r.pct}%</td>
            <td>${r.rank ?? "-"}</td>
            <td>${r.gap >= 0 ? `+${r.gap}` : r.gap}</td>
          </tr>
        `
      )
      .join("");

    const seqText = records.map((r) => `${r.name}: ${r.total}`).join(" → ");
    const todayStr = new Date().toLocaleDateString("en-IN", {
      day: "2-digit",
      month: "short",
      year: "numeric"
    });

    reportEl.innerHTML = `
      <div class="mpr-header">
        <div class="mpr-kicker">JEE MAIN MOCK TEST REVIEW • ACADEMIC SESSION 2026–27</div>
        <h1>ACADEMIC PERFORMANCE ANALYSIS</h1>
        <p><strong>Student:</strong> ${escapeHtml(studentName)} &nbsp;|&nbsp; <strong>Target Benchmark:</strong> ${targetScore}/300 &nbsp;|&nbsp; <strong>Date:</strong> ${todayStr}</p>
        <p class="mpr-brand">Prepared by: Dr. S. B. Mishra (संकलन - डॉ. एस. बी. मिश्रा) | AG-2, SGSITS, Indore</p>
      </div>

      <section class="mpr-sec">
        <h2>1. Executive Summary</h2>
        <p>
          <strong>${escapeHtml(studentName)}</strong> has completed <strong>${n}</strong> mock test(s) with an aggregate score of
          <strong>${sumT}/${n * 300}</strong> (<strong>${avgPct}%</strong>) and an average of <strong>${avgT}/300</strong>.
          Peak performance was recorded in <strong>${escapeHtml(bestTest.name)}</strong> (<strong>${bestTest.total}/300</strong>),
          while the strongest priority for score stability is <strong>${weakestSub.name}</strong> (avg <strong>${weakestSub.avg}/100</strong>).
        </p>
        <div class="mpr-kpi-grid">
          <div class="mpr-kpi"><span>Tests Reviewed</span><strong>${n}</strong></div>
          <div class="mpr-kpi"><span>Average Score</span><strong>${avgT}/300</strong></div>
          <div class="mpr-kpi"><span>Highest Score</span><strong>${bestTest.total}/300</strong></div>
          <div class="mpr-kpi"><span>Best Batch Rank</span><strong>${bestRank}</strong></div>
          <div class="mpr-kpi"><span>Avg Batch Rank</span><strong>${avgRank}</strong></div>
          <div class="mpr-kpi"><span>Avg Gap vs ${targetScore}</span><strong>${Number(avgGap) >= 0 ? `+${avgGap}` : avgGap}</strong></div>
        </div>
      </section>

      <section class="mpr-sec">
        <h2>2. Test-wise Performance Record</h2>
        <table class="mpr-table">
          <thead>
            <tr>
              <th>Test Name</th><th>Phy</th><th>Chem</th><th>Maths</th><th>Total</th><th>%</th><th>Rank</th><th>Gap vs ${targetScore}</th>
            </tr>
          </thead>
          <tbody>
            ${testRowsHtml}
            <tr class="mpr-avg-row">
              <td><strong>Average (${n} Tests)</strong></td>
              <td><strong>${phy.avg}</strong></td>
              <td><strong>${chem.avg}</strong></td>
              <td><strong>${math.avg}</strong></td>
              <td><strong>${avgT}</strong></td>
              <td><strong>${avgPct}%</strong></td>
              <td><strong>${avgRank}</strong></td>
              <td><strong>${Number(avgGap) >= 0 ? `+${avgGap}` : avgGap}</strong></td>
            </tr>
          </tbody>
        </table>
      </section>

      <section class="mpr-sec page-break">
        <h2>3. Subject-wise Diagnostic Analysis</h2>
        <div class="mpr-card">
          <h3>Physics — ${weakestSub.name === "Physics" ? "Highest-Priority Improvement Area" : strongestSub.name === "Physics" ? "Primary Strength" : "Developing Subject"}</h3>
          <p><strong>Average:</strong> ${phy.avg}/100 &nbsp;|&nbsp; <strong>Range:</strong> ${phy.min} to ${phy.max}</p>
          <p><strong>Recommendation:</strong> Classify every lost mark into concept gap, formula recall, calculation, or time pressure. Maintain an error-and-formula log and prioritize accuracy before attempt volume.</p>
        </div>
        <div class="mpr-card">
          <h3>Chemistry — ${strongestSub.name === "Chemistry" ? "Current Strength (Protect Consistency)" : weakestSub.name === "Chemistry" ? "Highest-Priority Improvement Area" : "Moderate / Variable"}</h3>
          <p><strong>Average:</strong> ${chem.avg}/100 &nbsp;|&nbsp; <strong>Range:</strong> ${chem.min} to ${chem.max}</p>
          <p><strong>Recommendation:</strong> Lock NCERT/reaction recall with spaced revision and short mixed tests so paper-to-paper drops are minimized without cutting Physics remediation time.</p>
        </div>
        <div class="mpr-card">
          <h3>Mathematics — ${strongestSub.name === "Mathematics" ? "Current Strength" : weakestSub.name === "Mathematics" ? "Highest-Priority Improvement Area" : "Encouraging / Speed-Sensitive"}</h3>
          <p><strong>Average:</strong> ${math.avg}/100 &nbsp;|&nbsp; <strong>Range:</strong> ${math.min} to ${math.max}</p>
          <p><strong>Recommendation:</strong> Track question-selection discipline and time-boxed sets. Revisit high-scoring tests to replicate successful chapter rotation.</p>
        </div>
      </section>

      <section class="mpr-sec">
        <h2>4. Test Trend &amp; Consistency</h2>
        <p><strong>Sequence:</strong> ${escapeHtml(seqText)}</p>
        <p>
          <strong>Lowest Test:</strong> ${escapeHtml(lowestTest.name)} (${lowestTest.total}/300).
          ${biggestJump ? `<strong>Largest Jump:</strong> ${escapeHtml(biggestJump.from)} → ${escapeHtml(biggestJump.to)} (${biggestJump.diff >= 0 ? "+" : ""}${biggestJump.diff}).` : ""}
          ${biggestDrop ? `<strong>Sharpest Dip:</strong> ${escapeHtml(biggestDrop.from)} → ${escapeHtml(biggestDrop.to)} (${biggestDrop.diff}).` : ""}
        </p>
        <p><strong>Guidance:</strong> Evaluate progress using 3-test rolling averages rather than single-paper spikes or dips.</p>
      </section>

      <section class="mpr-sec">
        <h2>5. Target Analysis &amp; Milestones (Goal: ${targetScore}+)</h2>
        <table class="mpr-table">
          <thead><tr><th>Stage</th><th>Benchmark</th><th>Focus</th></tr></thead>
          <tbody>
            <tr><td>Present Average</td><td>${avgT}/300</td><td>Baseline established across ${n} test(s)</td></tr>
            <tr><td>Milestone 1</td><td>${m1}+/300</td><td>Repeatable floor by cutting avoidable errors</td></tr>
            <tr><td>Milestone 2</td><td>${m2}+/300</td><td>Lift ${weakestSub.name} baseline while holding ${strongestSub.name}</td></tr>
            <tr><td>Target Benchmark</td><td>${targetScore}+/300</td><td>Consistent exam-day readiness</td></tr>
          </tbody>
        </table>
      </section>

      <section class="mpr-sec page-break">
        <h2>6. Recommended Action Plan &amp; Weekly Review Dashboard</h2>
        <ul>
          <li><strong>Post-Test Audit:</strong> Re-solve incorrect, guessed, and skipped questions without solutions; tag root cause.</li>
          <li><strong>Daily Balance:</strong> Give extra focused block to <strong>${weakestSub.name}</strong> plus timed mixed practice in the other two subjects.</li>
          <li><strong>Weekly Dashboard:</strong> Track (1) 3-test average, (2) ${weakestSub.name} score &amp; error tags, (3) ${strongestSub.name} variance, (4) batch rank in comparable tests, (5) re-attempt accuracy on old mistakes.</li>
        </ul>
      </section>

      <section class="mpr-sec">
        <h2>7. Overall Academic Assessment</h2>
        <p>
          <strong>Mentor's Note:</strong> ${escapeHtml(studentName)} shows clear upside (peak ${bestTest.total}/300). Convert test attempts into structured error correction so strong days become the norm.
        </p>
      </section>

      <section class="mpr-sec">
        <h2>8. Data Notes &amp; Limitations</h2>
        <p class="mpr-muted">
          Generated solely from user-entered mock scores in SBM JEE College Predictor. Chapter-wise accuracy, attempt counts, time-per-question, and percentile estimates require separate coaching logs.
        </p>
      </section>
    `;
  }

  addRowBtn?.addEventListener("click", () => createRow());
  tbody.addEventListener("click", (e) => {
    if (e.target.classList.contains("mt-del")) {
      e.target.closest("tr")?.remove();
    }
  });
  analyzeBtn?.addEventListener("click", computeSummary);

  pdfBtn?.addEventListener("click", async () => {
    const summary = computeSummary();
    if (!summary) return;
    buildPrintReport();

    const credits = Number(userProfile?.mockPdfCredits || 0);
    const canPrint = Boolean(userProfile?.isPaid) || credits > 0;

    if (!canPrint) {
      if (paymentBox) {
        paymentBox.style.display = "flex";
        renderDynamicQr("mockDynamicQr", 100, "PDF");
        paymentBox.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      return;
    }

    if (!userProfile?.isPaid && currentUser && db) {
      try {
        const userRef = db.collection("users").doc(currentUser.uid);
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(userRef);
          const live = snap.exists ? Number(snap.data()?.mockPdfCredits || 0) : 0;
          const next = Math.max(0, live - 1);
          userProfile.mockPdfCredits = next;
          tx.set(userRef, { mockPdfCredits: next }, { merge: true });
        });
      } catch (err) {
        console.warn("Mock PDF credit deduct warning:", err);
      }
    }

    if (paymentBox) paymentBox.style.display = "none";
    window.print();
  });

    unlockBtn?.addEventListener("click", () => {
    const canPrint = Boolean(userProfile?.isPaid) || Number(userProfile?.mockPdfCredits || 0) > 0;
    const statusEl = document.getElementById("mockUtrStatusMsg");
    if (!canPrint) {
      renderDynamicQr("mockDynamicQr", 100, "PDF");
      if (statusEl) {
        statusEl.textContent = "पहले ₹100 UPI QR से भुगतान करके UTR भेजें; Admin Approve करने के बाद ही PDF खुलेगी।";
      }
      return;
    }
    const summary = computeSummary();
    if (!summary) return;
    buildPrintReport();
    if (paymentBox) paymentBox.style.display = "none";
    window.print();
  });
})();

(function initSidebarViews() {
  function openViewByName(viewName) {
    if (!viewName) return;
    const views = document.querySelectorAll(".view");
    let matched = false;

    views.forEach((sec) => {
      const isMatch = sec.id === `view-${viewName}`;
      sec.classList.toggle("active", isMatch);
      sec.style.display = isMatch ? "block" : "none";
      if (isMatch) matched = true;
    });

    if (!matched) return;

    document.querySelectorAll("[data-view]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-view") === viewName);
    });
  }

  document.addEventListener("click", (e) => {
    const navBtn = e.target.closest("[data-view]");
    if (!navBtn) return;
    const viewName = navBtn.getAttribute("data-view");
    if (viewName === "admin" && !isAdmin) return;
    e.preventDefault();
    openViewByName(viewName);
  });
})();

function ensureFirestoreBridge() {
  if (window.db && window.firestoreApi) return true;
  if (window.firebase && firebase.apps && firebase.apps.length) {
    window.auth = window.auth || firebase.auth();
    window.db = window.db || firebase.firestore();
    window.firestoreApi = window.firestoreApi || {
      collection: (dbRef, colName) => dbRef.collection(colName),
      addDoc: (colRef, data) => colRef.add(data),
      serverTimestamp: () => firebase.firestore.FieldValue.serverTimestamp()
    };
    return true;
  }
  return false;
}

document.addEventListener("click", async (e) => {
  const btn = e.target.closest("#studentQuerySubmitBtn");
  if (!btn) return;

  const statusEl = document.getElementById("studentQueryStatus");
  const rankVal = (document.getElementById("studentQueryRank")?.value || "").trim().slice(0, 20);
  const yearVal = (document.getElementById("studentQueryYear")?.value || "").trim().slice(0, 40);
  const msgVal = (document.getElementById("studentQueryText")?.value || "").trim().slice(0, 1000);

  if (!msgVal) {
    if (statusEl) statusEl.textContent = "कृपया अपना सवाल या कमेंट लिखें।";
    return;
  }

  if (!ensureFirestoreBridge()) {
    if (statusEl) statusEl.textContent = "Firestore ready नहीं है — Console चेक करें।";
    return;
  }

  const activeUser = window.auth?.currentUser || (typeof currentUser !== "undefined" ? currentUser : null);

  try {
    btn.disabled = true;
    const { collection, addDoc, serverTimestamp } = window.firestoreApi;
    await addDoc(collection(window.db, "queries"), {
      uid: activeUser?.uid || null,
      studentEmail: activeUser?.email || "Guest",
      rank: rankVal || "-",
      yearRound: yearVal || "-",
      message: msgVal,
      status: "open",
      createdAt: serverTimestamp()
    });
    document.getElementById("studentQueryText").value = "";
    if (statusEl) statusEl.textContent = "आपकी क्वेरी Firestore में सेव हो गई है!";
  } catch (err) {
    if (statusEl) statusEl.textContent = `क्वेरी सेव नहीं हो सकी: ${err.message}`;
  } finally {
    btn.disabled = false;
  }
});

function detectInstituteType(row) {
  const name = String(row.institute || row.Institute || row.college || "").toUpperCase();
  if (name.includes("INDIAN INSTITUTE OF INFORMATION TECHNOLOGY") || name.includes("IIIT")) return "IIIT";
  if (name.includes("INDIAN INSTITUTE OF TECHNOLOGY") || /\bIIT\b/.test(name)) return "IIT";
  if (name.includes("NATIONAL INSTITUTE OF TECHNOLOGY") || /\bNIT\b/.test(name)) return "NIT";
  return "GFTI";
}

function renderCutoffInfographic(datasetRows) {
  const instType = document.getElementById("analyticsInstituteType")?.value || "ALL";
  const year = document.getElementById("analyticsYear")?.value || "";
  const category = document.getElementById("analyticsCategory")?.value || "";
  const round = document.getElementById("analyticsRound")?.value || "";

  const filtered = (datasetRows || []).filter((r) => {
    if (instType !== "ALL" && detectInstituteType(r) !== instType) return false;
    if (year && String(r.year ?? r.Year ?? "") !== year) return false;
    if (category && String(r.category ?? r.Category ?? "") !== category) return false;
    if (round && String(r.round ?? r.Round ?? "") !== round) return false;
    return true;
  });

  const closings = filtered
    .map((r) => Number(r.closingRank ?? r.closing_rank ?? r.Closing ?? r.close))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);

  const openings = filtered
    .map((r) => Number(r.openingRank ?? r.opening_rank ?? r.Opening ?? r.open))
    .filter((n) => Number.isFinite(n) && n > 0);

  const countEl = document.getElementById("kpiCount");
  const openEl = document.getElementById("kpiOpen");
  const medEl = document.getElementById("kpiMedian");
  const closeEl = document.getElementById("kpiClose");
  const barsEl = document.getElementById("analyticsBars");

  if (countEl) countEl.textContent = filtered.length.toLocaleString();
  if (openEl) openEl.textContent = openings.length ? Math.min(...openings).toLocaleString() : "-";
  if (medEl) {
    const mid = closings.length ? closings[Math.floor(closings.length / 2)] : null;
    medEl.textContent = mid ? mid.toLocaleString() : "-";
  }
  if (closeEl) closeEl.textContent = closings.length ? Math.max(...closings).toLocaleString() : "-";

  if (!barsEl) return;
  const topBranches = filtered.slice(0, 8);
  const maxVal = Math.max(...closings, 1);

  barsEl.innerHTML = topBranches.length
    ? topBranches
        .map((r) => {
          const c = Number(r.closingRank ?? r.closing_rank ?? r.Closing ?? r.close) || 0;
          const pct = Math.max(6, Math.min(100, Math.round((c / maxVal) * 100)));
          const label = `${r.institute || r.college || ""} — ${r.branch || r.academicProgramName || ""}`;
          return `
            <div class="bar-row">
              <div class="bar-label" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
              <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
              <div class="bar-val">${c ? c.toLocaleString() : "-"}</div>
            </div>
          `;
        })
        .join("")
    : `<div class="muted">इस फ़िल्टर के लिए कोई रिकॉर्ड नहीं मिला।</div>`;
}

["analyticsInstituteType", "analyticsYear", "analyticsCategory", "analyticsRound"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => {
    renderCutoffInfographic(window.allCutoffRows || window.predictorData || []);
  });
});

function detectInstituteCategory(name) {
  const s = String(name || "").toUpperCase();
  if (s.includes("INDIAN INSTITUTE OF INFORMATION TECHNOLOGY") || /\bIIIT\b/.test(s)) return "IIIT";
  if (s.includes("INDIAN INSTITUTE OF TECHNOLOGY") || /\bIIT\b/.test(s)) return "IIT";
  if (s.includes("NATIONAL INSTITUTE OF TECHNOLOGY") || /\bNIT\b/.test(s)) return "NIT";
  return "GFTI";
}

function fillSelectOptions(selectEl, values, includeAllLabel = "All") {
  if (!selectEl) return;
  const prev = selectEl.value;
  const list = [...new Set(values.filter(Boolean))].sort((a, b) => String(a).localeCompare(String(b)));
  const opts = [];
  if (includeAllLabel !== null) {
    opts.push(`<option value="ALL">${escapeHtml(includeAllLabel)}</option>`);
  }
  for (const v of list) {
    opts.push(`<option value="${escapeHtml(String(v))}">${escapeHtml(String(v))}</option>`);
  }
  selectEl.innerHTML = opts.join("");
  if (prev && [...selectEl.options].some((o) => o.value === prev)) {
    selectEl.value = prev;
  }
}

function populateMatrixFilters(keepInstitute = true) {
  const rows = Array.isArray(rawDataset) ? rawDataset : [];
  const instTypeEl = document.getElementById("matrixInstTypeSelect");
  const instEl = document.getElementById("matrixInstituteSelect");
  const yearEl = document.getElementById("matrixYearSelect");
  const quotaEl = document.getElementById("matrixQuotaSelect");
  const seatEl = document.getElementById("matrixSeatTypeSelect");
  const genderEl = document.getElementById("matrixGenderSelect");
  if (!instEl) return;

  const instType = instTypeEl?.value || "ALL";
  const typeFiltered = rows.filter((r) => instType === "ALL" || detectInstituteCategory(r.institute) === instType);

  const prevInst = keepInstitute ? instEl.value : "";
  const institutes = [...new Set(typeFiltered.map((r) => r.institute).filter(Boolean))].sort();
  instEl.innerHTML = institutes
    .map((inst) => `<option value="${escapeHtml(inst)}">${escapeHtml(inst)}</option>`)
    .join("");

  if (prevInst && institutes.includes(prevInst)) {
    instEl.value = prevInst;
  } else if (institutes.length) {
    const bbsr = institutes.find((x) => x.toLowerCase().includes("bhubaneswar") || x.toLowerCase().includes("bhubaneshwar"));
    instEl.value = bbsr || institutes[0];
  }

  const selectedInst = instEl.value;
  const instRows = typeFiltered.filter((r) => r.institute === selectedInst);

  fillSelectOptions(yearEl, instRows.map((r) => String(r.year)), "All Years");
  fillSelectOptions(quotaEl, instRows.map((r) => r.quota), "ALL");
  fillSelectOptions(seatEl, instRows.map((r) => r.seat_type), "ALL");
  fillSelectOptions(genderEl, instRows.map((r) => r.gender), "ALL");
}

window.matrixSearchTriggered = false;

function resetMatrixTableToBlank(message = "कृपया Institute Type (IIT / NIT / IIIT / GFTI) और Institute चुनें, फिर Search Matrix दबाएँ।") {
  const headEl = document.getElementById("roundMatrixHead");
  const bodyEl = document.getElementById("roundMatrixBody");
  const noteEl = document.getElementById("matrixSummaryNote");

  if (headEl) headEl.innerHTML = "";
  if (bodyEl) {
    bodyEl.innerHTML = `<tr><td colspan="7" style="text-align:center;">${escapeHtml(message)}</td></tr>`;
  }
  if (noteEl) {
    noteEl.textContent = "Mode: Exact JSON Values (No Average) | Search Matrix दबाने पर डेटा दिखेगा";
  }
}

document.getElementById("matrixSearchBtn")?.addEventListener("click", () => {
  const instType = document.getElementById("matrixInstTypeSelect")?.value || "";
  const institute = document.getElementById("matrixInstituteSelect")?.value || "";

  if (!instType || instType === "ALL" || !institute) {
    window.matrixSearchTriggered = false;
    resetMatrixTableToBlank("पहले IIT / NIT / IIIT / GFTI और Institute चुनें, फिर Search Matrix दबाएँ।");
    return;
  }

  window.matrixSearchTriggered = true;
  renderRoundMatrixAnalytics();
});

function renderRoundMatrixAnalytics() {
  const headEl = document.getElementById("roundMatrixHead");
  const bodyEl = document.getElementById("roundMatrixBody");
  const noteEl = document.getElementById("matrixSummaryNote");
  if (!headEl || !bodyEl) return;

  // Hard guard: Search Matrix दबाए बिना कभी टेबल रेंडर न हो
  if (!window.matrixSearchTriggered) {
    resetMatrixTableToBlank();
    return;
  }

  const rows = Array.isArray(rawDataset) ? rawDataset : [];
  if (!rows.length) {
    headEl.innerHTML = "";
    bodyEl.innerHTML = `<tr><td>डेटा लोड नहीं हुआ है।</td></tr>`;
    return;
  }

  const instType = document.getElementById("matrixInstTypeSelect")?.value || "ALL";
  const institute = document.getElementById("matrixInstituteSelect")?.value || "";
  const year = document.getElementById("matrixYearSelect")?.value || "ALL";
  const quota = document.getElementById("matrixQuotaSelect")?.value || "ALL";
  const seatType = document.getElementById("matrixSeatTypeSelect")?.value || "ALL";
  const gender = document.getElementById("matrixGenderSelect")?.value || "ALL";
  const roundFilter = document.getElementById("matrixRoundSelect")?.value || "ALL";

  const filtered = rows.filter((r) => {
    if (instType !== "ALL" && detectInstituteCategory(r.institute) !== instType) return false;
    if (institute && r.institute !== institute) return false;
    if (year !== "ALL" && String(r.year) !== String(year)) return false;
    if (quota !== "ALL" && r.quota !== quota) return false;
    if (seatType !== "ALL" && r.seat_type !== seatType) return false;
    if (gender !== "ALL" && r.gender !== gender) return false;
    return true;
  });

  // Group rows by exact (Institute + Program + Quota + Seat Type + Gender) — NO averaging
  const grouped = new Map();
  const presentRoundsSet = new Set();

  for (const r of filtered) {
    const key = `${r.institute}||${r.program}||${r.quota}||${r.seat_type}||${r.gender}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        institute: r.institute,
        program: r.program,
        quota: r.quota,
        seat_type: r.seat_type,
        gender: r.gender,
        rounds: {}
      });
    }

    const rNum = normalizeRoundNum(r.round);
    const roundKey = rNum != null ? String(rNum) : (String(r.round || "").trim() || "Round N/A");

    grouped.get(key).rounds[roundKey] = { or: r.or, cr: r.cr };
    if (r.or != null || r.cr != null) {
      presentRoundsSet.add(roundKey);
    }
  }

  const availableRounds = [...presentRoundsSet].sort((a, b) => {
    const aNum = Number(a);
    const bNum = Number(b);
    const aIsNum = !Number.isNaN(aNum) && String(a).trim() !== "";
    const bIsNum = !Number.isNaN(bNum) && String(b).trim() !== "";
    if (aIsNum && bIsNum) return aNum - bNum;
    if (aIsNum) return -1;
    if (bIsNum) return 1;
    return String(a).localeCompare(String(b));
  });

  const roundsToShow =
    roundFilter === "ALL"
      ? availableRounds
      : availableRounds.filter((rd) => String(rd) === String(roundFilter));

  const roundSelectEl = document.getElementById("matrixRoundSelect");
  if (roundSelectEl) {
    const prevRound = roundSelectEl.value;
    const labelRange = availableRounds.length
      ? `${availableRounds[0]}–${availableRounds[availableRounds.length - 1]}`
      : "None";
    roundSelectEl.innerHTML =
      `<option value="ALL">All Rounds (${escapeHtml(labelRange)})</option>` +
      availableRounds
        .map((rd) => {
          const isNum = !Number.isNaN(Number(rd)) && String(rd).trim() !== "";
          const label = isNum ? `Round ${rd}` : String(rd);
          return `<option value="${escapeHtml(String(rd))}">${escapeHtml(label)}</option>`;
        })
        .join("");

    if (prevRound === "ALL" || availableRounds.some((rd) => String(rd) === String(prevRound))) {
      roundSelectEl.value = prevRound;
    } else {
      roundSelectEl.value = "ALL";
    }
  }

  const roundGroupThs = roundsToShow
    .map((rd) => {
      const isNum = !Number.isNaN(Number(rd)) && String(rd).trim() !== "";
      const heading = isNum ? `ROUND-${rd}` : String(rd).toUpperCase();
      return `<th colspan="2">${escapeHtml(heading)}</th>`;
    })
    .join("");

  const roundSubThs = roundsToShow
    .map(() => `<th>Opening Rank</th><th>Closing Rank</th>`)
    .join("");

  headEl.innerHTML = `
    <tr>
      <th rowspan="2" class="left-col">Institute</th>
      <th rowspan="2" class="left-col">Academic Program Name</th>
      <th rowspan="2">Quota</th>
      <th rowspan="2">Seat Type</th>
      <th rowspan="2">Gender</th>
      ${roundGroupThs}
    </tr>
    <tr>
      ${roundSubThs}
    </tr>
  `;

  const list = [...grouped.values()].sort(
    (a, b) =>
      a.program.localeCompare(b.program) ||
      a.seat_type.localeCompare(b.seat_type) ||
      a.gender.localeCompare(b.gender)
  );

  if (noteEl) {
    const roundsTxt = availableRounds.length
      ? availableRounds
          .map((rd) => (!Number.isNaN(Number(rd)) && String(rd).trim() !== "" ? `R${rd}` : String(rd)))
          .join(", ")
      : "कोई नहीं";
    noteEl.textContent = `Institute: ${institute || "All"} | Year: ${year} | Rows: ${list.length} | Rounds Available: ${roundsTxt} | Mode: Exact JSON Values (No Average)`;
  }

  if (!list.length || !roundsToShow.length) {
    bodyEl.innerHTML = `<tr><td colspan="${5 + roundsToShow.length * 2}">इस फ़िल्टर के लिए कोई रिकॉर्ड नहीं मिला।</td></tr>`;
    return;
  }

  bodyEl.innerHTML = list
    .map((item) => {
      const cells = roundsToShow
        .map((rd) => {
          const entry = item.rounds[String(rd)];
          const orTxt = entry?.or != null ? Number(entry.or).toLocaleString() : "-";
          const crTxt = entry?.cr != null ? Number(entry.cr).toLocaleString() : "-";
          return `<td>${escapeHtml(orTxt)}</td><td>${escapeHtml(crTxt)}</td>`;
        })
        .join("");

      return `
        <tr>
          <td class="left-col">${escapeHtml(item.institute)}</td>
          <td class="left-col">${escapeHtml(item.program)}</td>
          <td>${escapeHtml(item.quota)}</td>
          <td>${escapeHtml(item.seat_type)}</td>
          <td>${escapeHtml(item.gender)}</td>
          ${cells}
        </tr>
      `;
    })
    .join("");
}


document.getElementById("matrixInstTypeSelect")?.addEventListener("change", () => {
  populateMatrixFilters(false);
  renderRoundMatrixAnalytics();
});
document.getElementById("matrixInstituteSelect")?.addEventListener("change", () => {
  populateMatrixFilters(true);
  renderRoundMatrixAnalytics();
});
["matrixYearSelect", "matrixQuotaSelect", "matrixSeatTypeSelect", "matrixGenderSelect", "matrixRoundSelect"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", renderRoundMatrixAnalytics);
});

// JSON लोड होने के बाद इसे कॉल करें (init() और adminUploadBtn के अंदर जहाँ rawDataset सेट होता है)
if (Array.isArray(rawDataset) && rawDataset.length) {
  populateMatrixFilters(true);
  renderRoundMatrixAnalytics();
}


const JOSAA_SEAT_MATRIX_URL =
  "https://josaa.admissions.nic.in/applicant/seatmatrix/seatmatrixinfo.aspx";

const SEAT_CATS = [
  "OPEN",
  "OPEN-PwD",
  "GEN-EWS",
  "GEN-EWS-PwD",
  "SC",
  "SC-PwD",
  "ST",
  "ST-PwD",
  "OBC-NCL",
  "OBC-NCL-PwD",
];

let seatMatrixRows = [];

function getSeatMatrixContainer() {
  return (
    document.getElementById("seatMatrixTableWrap") ||
    document.querySelector(".seat-matrix-table-wrap") ||
    document.getElementById("seatMatrixBody")?.closest(".table-responsive, .table-wrap, table") ||
    null
  );
}

function initSeatMatrixToggle() {
  const toggleBtn =
    document.getElementById("toggleLegacySeatTableBtn") ||
    document.getElementById("toggleSeatMatrixBtn");
  const container = getSeatMatrixContainer();
  if (!toggleBtn || !container) return;

  const syncLabel = () => {
    const isHidden = container.classList.contains("hidden") || container.style.display === "none";
    toggleBtn.textContent = isHidden ? "Show Seat Matrix Table" : "Hide Seat Matrix Table";
    toggleBtn.setAttribute("aria-expanded", String(!isHidden));
  };

  if (!toggleBtn.dataset.toggleBound) {
    toggleBtn.dataset.toggleBound = "true";
    toggleBtn.addEventListener("click", () => {
      container.classList.toggle("hidden");
      if (!container.classList.contains("hidden")) {
        container.style.display = "";
      }
      syncLabel();
    });
  }

  syncLabel();
}

async function loadSeatMatrix2026() {
  const statusEl = document.getElementById("seatMatrixStatus");
  const noteEl = document.getElementById("seatMatrixNote");
  try {
    const res = await fetch("./Data/seat_matrix_2026.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    seatMatrixRows = Array.isArray(data) ? data : [];
    const msg = seatMatrixRows.length
      ? `JoSAA 2026 Seat Matrix लोड (${seatMatrixRows.length} rows) • <a href="${JOSAA_SEAT_MATRIX_URL}" target="_blank" rel="noopener">आधिकारिक JoSAA पोर्टल</a>`
      : `Data/seat_matrix_2026.json खाली है • <a href="${JOSAA_SEAT_MATRIX_URL}" target="_blank" rel="noopener">JoSAA 2026 सीट मैट्रिक्स देखें</a>`;
    if (statusEl) statusEl.innerHTML = msg;
    if (noteEl) noteEl.innerHTML = msg;
  } catch (err) {
    seatMatrixRows = [];
    const errMsg = `Data/seat_matrix_2026.json अभी उपलब्ध नहीं है (${err.message}) • <a href="${JOSAA_SEAT_MATRIX_URL}" target="_blank" rel="noopener">JoSAA पोर्टल खोलें</a>`;
    if (statusEl) statusEl.innerHTML = errMsg;
    if (noteEl) noteEl.innerHTML = errMsg;
  }
  renderSeatMatrixTable();
}

function loadSeatMatrix() {
  return loadSeatMatrix2026();
}

function renderSeatMatrixTable() {
  const typeVal = document.getElementById("seatTypeFilter")?.value || "IIT";
  const instVal = document.getElementById("seatInstituteFilter")?.value || "ALL";
  const quotaVal = document.getElementById("seatQuotaFilter")?.value || "ALL";
  const catVal = document.getElementById("seatCategoryFilter")?.value || "ALL";

  const filtered = seatMatrixRows.filter((r) => {
    const okType = typeVal === "ALL" || (r.institute_type || "").toUpperCase() === typeVal.toUpperCase();
    const okInst = instVal === "ALL" || r.institute === instVal;
    const okQuota = quotaVal === "ALL" || (r.quota || "All India") === quotaVal;
    const okCat = catVal === "ALL" || Number(r[catVal] || 0) > 0;
    return okType && okInst && okQuota && okCat;
  });

  const totals = Object.fromEntries(SEAT_CATS.map((c) => [c, 0]));
  let grandTotal = 0;

  const tbody = document.getElementById("seatMatrixBody");
  const tfoot = document.getElementById("seatMatrixFoot");
  const badge = document.getElementById("seatMatrixTotalBadge");

  if (!tbody) return;

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="16" style="text-align:center;">इस फ़िल्टर के लिए Seat Matrix डेटा नहीं मिला।</td></tr>`;
    if (tfoot) tfoot.innerHTML = "";
    if (badge) badge.textContent = "Total Seats: 0";
    return;
  }

  tbody.innerHTML = filtered
    .map((r) => {
      let rowSum = 0;
      const cells = SEAT_CATS.map((cat) => {
        const val = Number(r[cat] || 0);
        totals[cat] += val;
        rowSum += val;
        return `<td>${val}</td>`;
      }).join("");
      const totalVal = Number(r.total_pool ?? rowSum);
      grandTotal += totalVal;

      return `
        <tr>
          <td>${r.institute || ""}</td>
          <td>${r.program || ""}</td>
          <td>${r.quota || "All India"}</td>
          <td>${r.seat_pool || "Gender-Neutral"}</td>
          ${cells}
          <td><strong>${totalVal}</strong></td>
          <td>${r.seat_capacity ?? "-"}</td>
          <td>${r.female_supernumerary ?? "-"}</td>
        </tr>
      `;
    })
    .join("");

  if (badge) badge.textContent = `Total Seats: ${grandTotal.toLocaleString("en-IN")}`;

  if (tfoot) {
    const footCells = SEAT_CATS.map((c) => `<th>${totals[c].toLocaleString("en-IN")}</th>`).join("");
    tfoot.innerHTML = `
      <tr>
        <th colspan="4">Total (चयनित फ़िल्टर)</th>
        ${footCells}
        <th>${grandTotal.toLocaleString("en-IN")}</th>
        <th colspan="2"></th>
      </tr>
    `;
  }
}

function getSeatEl(ids) {
  for (const id of ids) {
    const el = document.getElementById(id);
    if (el) return el;
  }
  return null;
}

function fillSeatSelect(el, values, allLabel = "ALL") {
  if (!el) return;
  const prev = el.value;
  const unique = [...new Set(values.filter(Boolean))].sort((a, b) => a.localeCompare(b));
  el.innerHTML =
    `<option value="ALL">${allLabel}</option>` +
    unique.map((v) => `<option value="${String(v).replace(/"/g, "&quot;")}">${v}</option>`).join("");
  if (prev && [...el.options].some((o) => o.value === prev)) {
    el.value = prev;
  } else {
    el.value = "ALL";
  }
}

function populateSeatMatrixFilters(keepInstitute = true) {
  const typeEl = getSeatEl(["seatTypeFilter", "seatInstTypeSelect"]);
  const instEl = getSeatEl(["seatInstituteFilter", "seatInstituteSelect"]);
  const quotaEl = getSeatEl(["seatQuotaFilter", "seatQuotaSelect"]);
  const catEl = getSeatEl(["seatCategoryFilter", "seatCategorySelect"]);

  const selectedType = (typeEl?.value || "ALL").toUpperCase();
  const typeRows = seatMatrixRows.filter((r) => {
    const t = String(r.institute_type || "").toUpperCase();
    return selectedType === "ALL" || t === selectedType;
  });

  const prevInst = keepInstitute ? instEl?.value : "ALL";
  fillSeatSelect(instEl, typeRows.map((r) => r.institute), "All Institutes");
  if (instEl && keepInstitute && prevInst && [...instEl.options].some((o) => o.value === prevInst)) {
    instEl.value = prevInst;
  }

  const selectedInst = instEl?.value || "ALL";
  const scoped = typeRows.filter((r) => selectedInst === "ALL" || r.institute === selectedInst);

  fillSeatSelect(quotaEl, scoped.map((r) => r.quota || "All India"), "ALL");
  fillSeatSelect(catEl, SEAT_CATS, "ALL");
}

function bindSeatMatrixEvents() {
  const typeEl = getSeatEl(["seatTypeFilter", "seatInstTypeSelect"]);
  const instEl = getSeatEl(["seatInstituteFilter", "seatInstituteSelect"]);
  const quotaEl = getSeatEl(["seatQuotaFilter", "seatQuotaSelect"]);
  const catEl = getSeatEl(["seatCategoryFilter", "seatCategorySelect"]);

  typeEl?.addEventListener("change", () => {
    populateSeatMatrixFilters(false);
    renderSeatMatrixTable();
  });
  instEl?.addEventListener("change", () => {
    populateSeatMatrixFilters(true);
    renderSeatMatrixTable();
  });
  [quotaEl, catEl].forEach((el) => {
    el?.addEventListener("change", renderSeatMatrixTable);
  });
}

(async function initSeatMatrix2026() {
  initSeatMatrixToggle();
  bindSeatMatrixEvents();
  await loadSeatMatrix2026();
  populateSeatMatrixFilters(false);
  renderSeatMatrixTable();
})();

// --- Cutoff Matrix: Search button दबाने पर ही टेबल रेंडर होगी ---
let matrixSearchTriggered = false;

function resetMatrixTableToBlank(message = "कृपया Institute Type और Institute चुनें, फिर Search पर क्लिक करें।") {
  const headEl = document.getElementById("roundMatrixHead");
  const bodyEl = document.getElementById("roundMatrixBody");
  const noteEl = document.getElementById("matrixSummaryNote");

  if (headEl) headEl.innerHTML = "";
  if (bodyEl) {
    bodyEl.innerHTML = `<tr><td colspan="7" style="text-align:center;">${escapeHtml(message)}</td></tr>`;
  }
  if (noteEl) {
    noteEl.textContent = "Mode: Exact JSON Values (No Average) | Search दबाने पर डेटा दिखेगा";
  }
}

document.getElementById("matrixInstTypeSelect")?.addEventListener("change", () => {
  matrixSearchTriggered = false;
  populateMatrixFilters(false);
  resetMatrixTableToBlank("Institute चुनें और Search दबाएँ।");
});

document.getElementById("matrixInstituteSelect")?.addEventListener("change", () => {
  matrixSearchTriggered = false;
  populateMatrixFilters(true);
  resetMatrixTableToBlank("Search बटन दबाकर Cutoff Matrix देखें।");
});

["matrixYearSelect", "matrixQuotaSelect", "matrixSeatTypeSelect", "matrixGenderSelect", "matrixRoundSelect"].forEach((id) => {
  document.getElementById(id)?.addEventListener("change", () => {
    if (matrixSearchTriggered) {
      renderRoundMatrixAnalytics();
    }
  });
});

document.getElementById("matrixSearchBtn")?.addEventListener("click", () => {
  matrixSearchTriggered = true;
  renderRoundMatrixAnalytics();
});

// --- Seat Matrix: Institute Dropdown & DOMContentLoaded ---
function populateSeatInstituteDropdown() {
  const typeEl = document.getElementById("seatTypeFilter");
  const instEl = document.getElementById("seatInstituteFilter");
  if (!instEl) return;

  const selectedType = typeEl?.value || "IIT";
  const names = [
    ...new Set(
      seatMatrixRows
        .filter(
          (r) =>
            selectedType === "ALL" ||
            (r.institute_type || "").toUpperCase() === selectedType.toUpperCase()
        )
        .map((r) => r.institute)
        .filter(Boolean)
    ),
  ].sort((a, b) => a.localeCompare(b));

  instEl.innerHTML =
    `<option value="ALL">All Institutes</option>` +
    names.map((n) => `<option value="${n}">${n}</option>`).join("");
}

document.addEventListener("DOMContentLoaded", () => {
  initSeatMatrixToggle();
  resetMatrixTableToBlank();
  ["seatTypeFilter", "seatInstituteFilter", "seatQuotaFilter", "seatCategoryFilter"].forEach(
    (id) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener("change", () => {
        if (id === "seatTypeFilter") populateSeatInstituteDropdown();
        renderSeatMatrixTable();
      });
    }
  );
  loadSeatMatrix2026().then(populateSeatInstituteDropdown);
  bindFreeModeControlEvents();
  syncFreeModeControlFromFirestore();
});