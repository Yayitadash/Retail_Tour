// ============================================================
// RETAIL TOUR — Carga y fusión de datos
// Combina el histórico base (JSON estático) con los meses nuevos
// que se hayan subido a Firestore, para que la vista sea la misma
// sin importar desde qué dispositivo se abra la app.
//
// IMPORTANTE sobre memoria: nada de esto se carga todo de una vez.
// - Los archivos estáticos grandes (~77MB en total) se traen "por
//   partes" (shards), solo cuando el vendedor navega a esa parte.
// - Los meses subidos por el botón ⇪ se guardan en Firestore UN
//   DOCUMENTO POR CLIENTE (no uno por mes con todas las cuentas), y
//   también se traen solo del cliente que se está viendo. Así, por
//   más meses que se acumulen (agosto, septiembre...), nunca se
//   descarga todo de golpe — ni al abrir la app, ni al navegar.
// ============================================================

const firebaseConfig = {
  apiKey: "AIzaSyAtAGkwFQCvWbdiwG1rQfSPH8Y2-6fAnj8",
  authDomain: "retail-b5af4.firebaseapp.com",
  projectId: "retail-b5af4",
  storageBucket: "retail-b5af4.firebasestorage.app",
  messagingSenderId: "201612595555",
  appId: "1:201612595555:web:04c5ccbf26f2613dd4c356"
};

let fbApp = null, fbDb = null;

// ------------------------------------------------------------
// CUENTAS QUE CAMBIARON DE NOMBRE
// Clave = nombre viejo (o variante que el sistema de origen ya manda),
// en MAYÚSCULAS. Valor = nombre con el que debe verse en la app.
// Se aplica al cargar: el historial guardado bajo el nombre viejo (en los
// archivos estáticos y en Firestore) aparece bajo el nombre nuevo, y lo que
// se cargue después (con cualquiera de estos nombres) se junta en la misma
// cuenta. No hace falta tocar Firebase ni los archivos grandes de historia.
// Para agregar otro cambio de nombre, basta con sumar una línea aquí
// (y su equivalente en CLIENTE_OVERRIDE de upload.js).
// ------------------------------------------------------------
const CLIENTE_RENAME = {
  'ONLY SPORT': 'NOS TIENDA 2010',
  'INVERSIONES ONLY SPORT, C.A.': 'NOS TIENDA 2010',
  'N.O.S. TIENDA 2010, C.A.': 'NOS TIENDA 2010',
  'CALZADO FINO': 'INTL. COMMERCE',
  'CALZADO FINO, S.A.': 'INTL. COMMERCE',
  'INTL. COMMERCE SERVICE GROUP. CORP.': 'INTL. COMMERCE',
  'INTL. COMMERCE SERVICE GROUP CORP.': 'INTL. COMMERCE'
};
// nombre nuevo -> nombres con los que realmente está guardado en los datos
// (se llena solo mientras se renombra; sirve para leer las carpetas viejas de Firestore)
const CLIENTE_ORIGINALES = {};

function nombreRenombrado(name) {
  const nuevo = CLIENTE_RENAME[String(name).toUpperCase()];
  return nuevo && nuevo !== name ? nuevo : null;
}

/** Cambia, dentro de un objeto cuyas claves son clientes, los nombres viejos por los nuevos. */
function renameClienteKeys(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  for (const key of Object.keys(obj)) {
    const nuevo = nombreRenombrado(key);
    if (!nuevo) continue;
    (CLIENTE_ORIGINALES[nuevo] = CLIENTE_ORIGINALES[nuevo] || new Set()).add(key);
    const valor = obj[key];
    delete obj[key];
    if (obj[nuevo] === undefined) obj[nuevo] = valor;
    else if (Array.isArray(valor) && Array.isArray(obj[nuevo])) {
      for (const x of valor) if (!obj[nuevo].includes(x)) obj[nuevo].push(x);
    } else if (valor && valor.hist && obj[nuevo] && obj[nuevo].hist) {
      mergeClientePeriodo(obj, { [nuevo]: valor });
    } else if (valor && typeof valor === 'object' && obj[nuevo] && typeof obj[nuevo] === 'object') {
      for (const k2 in valor) if (obj[nuevo][k2] === undefined) obj[nuevo][k2] = valor[k2];
    }
  }
  return obj;
}

function renameNavClientes(nav) {
  for (const region in nav || {}) for (const pais in nav[region]) renameClienteKeys(nav[region][pais]);
  return nav;
}

async function initFirebase() {
  const { initializeApp } = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js');
  const { getFirestore, collection, getDocs, doc, getDoc, setDoc } = await import('https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js');
  fbApp = initializeApp(firebaseConfig);
  fbDb = getFirestore(fbApp);
  window.__fb = { getFirestore, collection, getDocs, doc, getDoc, setDoc, db: fbDb };
  return window.__fb;
}

async function fetchJSON(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error('No se pudo cargar ' + path);
  return res.json();
}

function clientDocId(cliente) {
  return cliente.replace(/\//g, '_').slice(0, 300);
}

/**
 * Carga solo lo liviano al iniciar: nav.json, cliente_periodo.json, el
 * mapa de qué cliente vive en qué archivo (shard_map.json), y un pequeño
 * "aviso" de si alguna cuenta nueva (que no existía en la base original)
 * fue agregada por el botón ⇪, para que aparezca en la navegación.
 * NO carga los archivos grandes de sucursales ni los meses de Firestore
 * de cada cliente todavía — eso pasa bajo demanda con ensureClienteDataLoaded().
 */
async function loadAllData() {
  const [nav, clientePeriodo, shardMap] = await Promise.all([
    fetchJSON('./data/nav.json'),
    fetchJSON('./data/cliente_periodo.json'),
    fetchJSON('./data/shard_map.json')
  ]);

  renameNavClientes(nav);
  renameClienteKeys(clientePeriodo);
  renameClienteKeys(shardMap);

  try {
    const fb = await initFirebase();
    const navSnap = await fb.getDoc(fb.doc(fb.db, 'monthly_uploads_meta', 'nav_updates'));
    if (navSnap.exists()) mergeNav(nav, renameNavClientes(navSnap.data().nav || {}));
  } catch (err) {
    console.warn('No se pudo traer el aviso de cuentas nuevas (nav_updates):', err);
  }

  return {
    nav, clientePeriodo, shardMap,
    sucursalPeriodo: {},          // se va llenando con ensureClienteDataLoaded()
    loadedShards: new Set(),
    loadedClientUploads: new Set() // clientes cuyos meses de Firestore ya se trajeron
  };
}

/**
 * Se asegura de que estos clientes ya tengan sus datos de sucursales en
 * memoria (state.sucursalPeriodo): trae el archivo estático (shard) que
 * les corresponda si hace falta, y también revisa Firestore por si ese
 * cliente tiene meses subidos por el botón ⇪ — todo por cliente, nunca
 * "todo de todos" de una vez.
 */
async function ensureClienteDataLoaded(state, clienteNames) {
  const shardsNeeded = new Set();
  for (const cliente of clienteNames) {
    const shard = state.shardMap[cliente];
    if (shard && !state.loadedShards.has(shard)) shardsNeeded.add(shard);
  }
  if (shardsNeeded.size) {
    const shardsArr = Array.from(shardsNeeded);
    const parts = await Promise.all(shardsArr.map(s => fetchJSON(`./data/sucursal_periodo_${s}.json`)));
    for (let i = 0; i < shardsArr.length; i++) {
      mergeSucursalPeriodo(state.sucursalPeriodo, renameClienteKeys(parts[i]));
      state.loadedShards.add(shardsArr[i]);
    }
  }

  const clientesFirestore = clienteNames.filter(c => !state.loadedClientUploads.has(c));
  if (clientesFirestore.length) {
    let fb;
    try { fb = window.__fb || await initFirebase(); } catch (err) { console.warn('Firestore no disponible:', err); fb = null; }
    if (fb) {
      await Promise.all(clientesFirestore.map(async cliente => {
        try {
          // Cada cliente tiene su propia "subcolección" con un documento
          // chico por mes (no un solo documento gigante que va creciendo).
          // Si la cuenta cambió de nombre, sus meses viejos siguen guardados en
          // la carpeta del nombre anterior: se leen también y se juntan.
          const carpetas = [cliente].concat(Array.from(CLIENTE_ORIGINALES[cliente] || []));
          for (const carpeta of carpetas) {
            const periodsCol = fb.collection(fb.db, 'monthly_uploads_by_client', clientDocId(carpeta), 'periods');
            const snap = await fb.getDocs(periodsCol);
            snap.forEach(docSnap => {
              const data = docSnap.data();
              mergeClientePeriodo(state.clientePeriodo, renameClienteKeys(data.cliente_periodo || {}));
              mergeSucursalPeriodo(state.sucursalPeriodo, renameClienteKeys(data.sucursal_periodo || {}));
            });
          }
        } catch (err) {
          console.warn('No se pudo traer Firestore para', cliente, err);
        }
        state.loadedClientUploads.add(cliente);
      }));
    }
  }
}

function mergeClientePeriodo(base, delta) {
  for (const cliente in delta) {
    if (!base[cliente]) {
      base[cliente] = { region: delta[cliente].region, pais: delta[cliente].pais, hist: [] };
    }
    for (const row of delta[cliente].hist) {
      const existingIdx = base[cliente].hist.findIndex(r => r.p === row.p);
      if (existingIdx >= 0) base[cliente].hist[existingIdx] = row;
      else base[cliente].hist.push(row);
    }
    base[cliente].hist.sort((a, b) => a.p - b.p);
  }
}

function mergeSeriesByPeriod(baseArr, deltaArr) {
  for (const row of deltaArr) {
    const idx = baseArr.findIndex(r => r.p === row.p);
    if (idx >= 0) baseArr[idx] = row;
    else baseArr.push(row);
  }
  baseArr.sort((a, b) => a.p - b.p);
}

function mergeSucursalPeriodo(base, delta) {
  for (const cliente in delta) {
    if (!base[cliente]) base[cliente] = {};
    for (const sucursal in delta[cliente]) {
      const incoming = delta[cliente][sucursal];
      if (!base[cliente][sucursal]) base[cliente][sucursal] = { periods: [], cube: {} };
      const store = base[cliente][sucursal];

      mergeSeriesByPeriod(store.periods, incoming.periods || []);

      for (const p in (incoming.cube || {})) {
        store.cube[p] = incoming.cube[p]; // el mes nuevo reemplaza por completo el detalle de ese periodo
      }
    }
  }
}

function mergeNav(base, delta) {
  for (const region in delta) {
    if (!base[region]) base[region] = {};
    for (const pais in delta[region]) {
      if (!base[region][pais]) base[region][pais] = {};
      for (const cliente in delta[region][pais]) {
        if (!base[region][pais][cliente]) base[region][pais][cliente] = [];
        for (const suc of delta[region][pais][cliente]) {
          if (!base[region][pais][cliente].includes(suc)) base[region][pais][cliente].push(suc);
        }
      }
    }
  }
}

/**
 * Guarda los meses de UN cliente en Firestore — un documento chico POR MES
 * dentro de una subcolección propia de ese cliente (no uno solo que va
 * acumulando y podría crecer demasiado con los meses). `payload` tiene la
 * forma { cliente, cliente_periodo, sucursal_periodo, nav } y puede traer
 * varios meses a la vez; cada uno se guarda en su propio documento. Además
 * actualiza un pequeño "aviso" de navegación por si esa cuenta o sucursal
 * es nueva, para que aparezca de inmediato en la lista sin cargar todo
 * Firestore.
 */
async function saveClientUpload(payload) {
  const fb = window.__fb || await initFirebase();
  const clienteId = clientDocId(payload.cliente);

  // Separar el payload del cliente en un documento por cada periodo que traiga
  const periodosDelCliente = new Set();
  for (const c in payload.cliente_periodo) for (const h of payload.cliente_periodo[c].hist) periodosDelCliente.add(h.p);
  for (const c in payload.sucursal_periodo) {
    for (const s in payload.sucursal_periodo[c]) {
      for (const p of payload.sucursal_periodo[c][s].periods) periodosDelCliente.add(p.p);
    }
  }

  const writes = Array.from(periodosDelCliente).map(async periodo => {
    const cliente_periodo = {};
    for (const c in payload.cliente_periodo) {
      const rows = payload.cliente_periodo[c].hist.filter(h => h.p === periodo);
      if (rows.length) cliente_periodo[c] = { region: payload.cliente_periodo[c].region, pais: payload.cliente_periodo[c].pais, hist: rows };
    }
    const sucursal_periodo = {};
    for (const c in payload.sucursal_periodo) {
      for (const s in payload.sucursal_periodo[c]) {
        const store = payload.sucursal_periodo[c][s];
        const periods = store.periods.filter(p => p.p === periodo);
        if (!periods.length) continue;
        const cube = {};
        if (store.cube[periodo]) cube[periodo] = store.cube[periodo];
        sucursal_periodo[c] = sucursal_periodo[c] || {};
        sucursal_periodo[c][s] = { periods, cube };
      }
    }
    const docRef = fb.doc(fb.db, 'monthly_uploads_by_client', clienteId, 'periods', String(periodo));
    await fb.setDoc(docRef, { cliente: payload.cliente, periodo, cliente_periodo, sucursal_periodo });
  });
  await Promise.all(writes);

  const navRef = fb.doc(fb.db, 'monthly_uploads_meta', 'nav_updates');
  let existingNav = {};
  try {
    const snap = await fb.getDoc(navRef);
    if (snap.exists()) existingNav = snap.data().nav || {};
  } catch (err) { /* si no existe todavía, se crea */ }
  mergeNav(existingNav, payload.nav || {});
  await fb.setDoc(navRef, { nav: existingNav });
}
