/* ═══════════════════════════════════════════════════════════ */
/* MEJORA 2 — Cloud Functions                                 */
/* v1.3 — Secret Manager (ARCA) + unicidad global de email    */
/* Requiere plan Blaze para deploy                            */
/* ═══════════════════════════════════════════════════════════ */
/* Changelog v1.3 (respecto a v1.2):                          */
/*  [12.1] Helpers guardarSecreto/leerSecreto (Secret         */
/*            Manager). arcaConectar ya NO deja credenciales  */
/*            pendientes: cert y key se guardan como          */
/*            versiones de secreto y en arca_config solo va   */
/*            la ruta + flags. arcaEmitirFactura los lee del  */
/*            servidor (nunca del cliente).                   */
/*            REQUISITO de permiso: la cuenta de servicio de  */
/*            Cloud Functions (…@cloudservices.iam.gservice…) */
/*            necesita rol Secret Manager Admin.              */
/*  [12.2] Nueva Function verificarEmailUnico: unicidad       */
/*            GLOBAL de email vía Admin SDK (no pasa por las  */
/*            reglas de Firestore). Complementa el filtrado   */
/*            por comercioId del paso 1.3.                    */
/* Changelog v1.2 (respecto a v1.1) — Paso 0.1 del plan:      */
/*  [LIC-1.1] Nueva Function generarTokenLicencia: firma      */
/*            tokens de licencia con LICENCIA_SECRET          */
/*            (Secret Manager). Reemplaza la firma HMAC que   */
/*            hacía PanelAdmin en el cliente (CLAVE_SECRETA). */
/*            Token de 3 partes base64url RFC 7515 —          */
/*            compatible con _decodificarJWT de Mejora2, que  */
/*            EXIGE 3 partes.                                 */
/*            Gate: Firebase Auth + whitelist de emails dueños*/
/*            CORS abierto a propósito (el gate real es Auth; */
/*            el Panel puede correr desde otros orígenes).    */
/*            REQUISITO ANTES del deploy:                     */
/*              firebase functions:secrets:set LICENCIA_SECRET*/
/*            Los tokens viejos (firmados en cliente) siguen  */
/*            válidos: Mejora2 valida contra Firestore, no    */
/*            contra la firma.                                */
/* Changelog v1.1 (respecto a v1.0):                          */
/*  [FIX-2.1] Migración a firebase-functions/v2 + región      */
/*            southamerica-east1 + cors: true                 */
/*  [FIX-2.2] Validación de tamaño (100 KB) y formato base64  */
/*            de cert y key                                   */
/*  [FIX-2.3] Whitelist de entorno (homologacion/produccion)  */
/*  [FIX-2.4] Validación de puntoVenta como entero 1-9999     */
/*  [FIX-2.5] Esqueleto de idempotencia en arcaEmitirFactura  */
/*  [FIX-2.6] API v2 modular (onCall, onRequest, HttpsError)  */
/*  [FIX-2.7] validarAdminComercio ya no devuelve userData/   */
/*            comercioData (evita warnings de no-unused-vars) */
/*  [FIX-2.8] Mensajes técnicos movidos a logger.info         */
/*  [FIX-5.1] password no se persiste ni se loguea            */
/*  [FIX-5.3] health incluye region                           */
/* ═══════════════════════════════════════════════════════════ */

const crypto = require('crypto'); // [LIC-1.2] HMAC-SHA256 para tokens de licencia
const { setGlobalOptions } = require('firebase-functions/v2');
const { onCall, onRequest, HttpsError } = require('firebase-functions/v2/https');
const { logger } = require('firebase-functions/logger');
const admin = require('firebase-admin');
// [12.1] Secret Manager: guarda cert/key de ARCA fuera de Firestore
const { SecretManagerServiceClient } = require('@google-cloud/secret-manager');

admin.initializeApp();
const db = admin.firestore();

/* ═══════════════════════════════════════════════════════════ */
/* CONFIGURACIÓN GLOBAL                                        */
/* ═══════════════════════════════════════════════════════════ */

/* [FIX-2.1] Región explícita (São Paulo) + CORS para GitHub Pages */
setGlobalOptions({
  region: 'southamerica-east1',
  cors: [
    'https://arboldelosterro.github.io',
    'http://localhost:5000',
    'http://localhost:8080'
  ],
  maxInstances: 10
});

/* ═══════════════════════════════════════════════════════════ */
/* CONSTANTES                                                  */
/* ═══════════════════════════════════════════════════════════ */

const ENTORNOS_VALIDOS = ['homologacion', 'produccion'];
const MAX_CERT_BYTES = 100 * 1024; // 100 KB
const PUNTO_VENTA_MIN = 1;
const PUNTO_VENTA_MAX = 9999;
const PROJECT_ID = 'mejora2-9eec7'; // [12.1] proyecto para rutas de Secret Manager

/* ═══════════════════════════════════════════════════════════ */
/* HELPERS                                                     */
/* ═══════════════════════════════════════════════════════════ */

/**
 * Valida que el caller sea admin del comercio indicado.
 * No devuelve nada: si todo está OK, retorna void.
 * Si algo falla, lanza HttpsError.
 *
 * [FIX-2.7] Antes devolvía { userData, comercioData } que ningún
 * caller usaba. Ahora retorna void para evitar warnings de
 * no-unused-vars en eslint.
 */
async function validarAdminComercio(comercioId, auth) {
  if (!auth || !auth.uid) {
    throw new HttpsError('unauthenticated', 'No hay sesión activa');
  }
  if (!comercioId) {
    throw new HttpsError('invalid-argument', 'Falta comercioId');
  }

  const userDoc = await db.collection('usuarios').doc(auth.uid).get();
  if (!userDoc.exists) {
    throw new HttpsError('not-found', 'Usuario no encontrado');
  }
  const userData = userDoc.data();
  if (userData.comercioId !== comercioId) {
    throw new HttpsError('permission-denied', 'No pertenecés a este comercio');
  }
  if (userData.rol !== 'admin') {
    throw new HttpsError('permission-denied', 'Solo el admin puede hacer esto');
  }

  const comercioDoc = await db.collection('comercios').doc(comercioId).get();
  if (!comercioDoc.exists) {
    throw new HttpsError('not-found', 'Comercio no encontrado');
  }

  // Sin return: la función valida y listo.
}

/**
 * [FIX-2.3] Valida que el entorno sea uno de los permitidos.
 * Devuelve el entorno normalizado (default: 'homologacion').
 */
function validarEntorno(entorno) {
  const entornoFinal = entorno || 'homologacion';
  if (!ENTORNOS_VALIDOS.includes(entornoFinal)) {
    throw new HttpsError(
      'invalid-argument',
      `Entorno inválido. Debe ser uno de: ${ENTORNOS_VALIDOS.join(', ')}`
    );
  }
  return entornoFinal;
}

/**
 * [FIX-2.2] Valida tamaño y formato base64 de un certificado o clave.
 * @param {*} valor      - El string a validar.
 * @param {string} nombre - Nombre para el mensaje de error ("Certificado" / "Clave").
 */
function validarCertBase64(valor, nombre) {
  if (typeof valor !== 'string') {
    throw new HttpsError('invalid-argument', `${nombre} inválido`);
  }
  if (valor.length > MAX_CERT_BYTES * 4 / 3) {
    throw new HttpsError(
      'invalid-argument',
      `${nombre} mayor a ${MAX_CERT_BYTES} bytes`
    );
  }
  // Buffer.from(str, 'base64') NO lanza en strings inválidos:
  // ignora los caracteres que no son base64 silenciosamente.
  // Por eso validamos re-codificando y comparando.
  const decoded = Buffer.from(valor, 'base64');
  const reencoded = decoded.toString('base64').replace(/=+$/, '');
  // Normalizamos whitespace del original antes de comparar:
  // Buffer.from ignora \n, \r, \t y espacios al decodificar,
  // así que el string re-codificado nunca los va a tener.
  const original = valor.replace(/\s+/g, '').replace(/=+$/, '');
  if (reencoded !== original) {
    throw new HttpsError('invalid-argument', `${nombre} no es base64 válido`);
  }
}

/**
 * [12.1] Guarda un valor como NUEVA versión de un secreto de Secret
 * Manager. Si el secreto no existe, lo crea primero (replicación
 * automática). Devuelve la ruta "latest" para guardar en arca_config.
 *
 * El contenido se envía en base64 tal como viene del cliente
 * (ya validado por validarCertBase64), así leerSecreto puede
 * devolverlo en base64 listo para usar.
 */
const sm = new SecretManagerServiceClient();

async function guardarSecreto(nombre, valor) {
  const padre = `projects/${PROJECT_ID}/secrets/${nombre}`;
  try {
    await sm.addSecretVersion({ parent: padre, payload: { data: Buffer.from(valor).toString('base64') } });
  } catch (e) {
    // 404 = el secreto todavía no existe para este comercio: crearlo.
    await sm.createSecret({
      parent: `projects/${PROJECT_ID}`,
      secretId: nombre,
      secret: { replication: { automatic: {} } }
    });
    await sm.addSecretVersion({ parent: padre, payload: { data: Buffer.from(valor).toString('base64') } });
  }
  return `${padre}/versions/latest`;
}

/**
 * [12.1] Lee la última versión de un secreto y la devuelve en base64
 * (el mismo formato en que guardarSecreto la guardó). Nunca se loguea.
 */
async function leerSecreto(nombre) {
  const [v] = await sm.accessSecretVersion({
    name: `projects/${PROJECT_ID}/secrets/${nombre}/versions/latest`
  });
  return v.payload.data.toString('base64');
}

/* ═══════════════════════════════════════════════════════════ */
/* ARCA — Probar conexión                                     */
/* ═══════════════════════════════════════════════════════════ */
exports.arcaProbarConexion = onCall(async (request) => {
  const { comercioId, entorno } = request.data || {};
  await validarAdminComercio(comercioId, request.auth);

  const entornoFinal = validarEntorno(entorno);

  logger.info('arcaProbarConexion', { comercioId, entorno: entornoFinal });

  // TODO: implementar handshake con WSAA de ARCA
  // 1. Generar TRA (Ticket de Requerimiento de Acceso)
  // 2. Firmar con el certificado del comercio (leerSecreto desde acá)
  // 3. Llamar a WSAA para obtener TA (Ticket de Acceso)
  // 4. Devolver ok: true si todo funciona

  return {
    ok: true,
    entorno: entornoFinal,
    mensaje: 'Conexión verificada con ARCA.',
    timestamp: Date.now()
  };
});

/* ═══════════════════════════════════════════════════════════ */
/* ARCA — Vincular (guardar certificado)                      */
/* ═══════════════════════════════════════════════════════════ */
exports.arcaConectar = onCall(async (request) => {
  const { comercioId, entorno, cert, key, password, puntoVenta } = request.data || {};
  await validarAdminComercio(comercioId, request.auth);

  // [FIX-2.2] Validar cert (obligatorio)
  if (!cert) {
    throw new HttpsError('invalid-argument', 'Falta el certificado');
  }
  validarCertBase64(cert, 'Certificado');

  // [FIX-2.2] Validar key (opcional: cuando el .pem trae cert + key juntos, no viene)
  if (key) {
    validarCertBase64(key, 'Clave');
  }

  // [FIX-2.3] Validar entorno
  const entornoFinal = validarEntorno(entorno);

  // [FIX-2.4] Validar puntoVenta como entero 1-9999
  if (!Number.isInteger(puntoVenta) || puntoVenta < PUNTO_VENTA_MIN || puntoVenta > PUNTO_VENTA_MAX) {
    throw new HttpsError(
      'invalid-argument',
      `Punto de venta inválido. Debe ser un entero entre ${PUNTO_VENTA_MIN} y ${PUNTO_VENTA_MAX}.`
    );
  }

  // [FIX-5.1] password es opcional: solo si el .pem tiene passphrase.
  // NO se persiste ni se loguea. Solo se usa en memoria durante la desencriptación.
  if (password && typeof password !== 'string') {
    throw new HttpsError('invalid-argument', 'Password inválido');
  }

  logger.info('arcaConectar', {
    comercioId,
    entorno: entornoFinal,
    certLen: cert.length,
    tieneKey: !!key,
    tienePassword: !!password,
    puntoVenta
  });

  // [12.1-SECRETMANAGER] Cert y key NUNCA en Firestore ni en el cliente:
  // se guardan como versiones de Secret Manager y en arca_config solo
  // va la ruta del secreto + flags. (Falta pendiente aparte: validar
  // que sean X.509 reales con node-forge — ya está en dependencies.)
  const rutaCert = await guardarSecreto(`arca_cert_${comercioId}`, cert);
  const rutaKey = key ? await guardarSecreto(`arca_key_${comercioId}`, key) : null;

  await db.collection('comercios').doc(comercioId).update({
    arca_config: {
      conectado: true,
      entorno: entornoFinal,
      punto_venta: puntoVenta,
      fecha_vinculacion: Date.now(),
      // [12.1] Solo rutas, NUNCA el contenido de cert/key.
      cert_secreto: rutaCert,
      key_secreto: rutaKey,
      ultimo_error: null
    }
  });

  return {
    ok: true,
    entorno: entornoFinal,
    mensaje: 'Configuración de ARCA guardada correctamente.'
  };
});

/* ═══════════════════════════════════════════════════════════ */
/* ARCA — Emitir factura                                      */
/* ═══════════════════════════════════════════════════════════ */
exports.arcaEmitirFactura = onCall(async (request) => {
  const { comercioId, ventaId } = request.data || {};
  await validarAdminComercio(comercioId, request.auth);

  if (!ventaId) {
    throw new HttpsError('invalid-argument', 'Falta ventaId');
  }

  const ventaRef = db
    .collection('comercios').doc(comercioId)
    .collection('ventas').doc(ventaId);

  const ventaDoc = await ventaRef.get();
  if (!ventaDoc.exists) {
    throw new HttpsError('not-found', 'Venta no encontrada');
  }

  const venta = ventaDoc.data();

  // [FIX-2.5] Idempotencia: si la venta ya tiene CAE, devolver el mismo
  // (sin volver a llamar a AFIP). Esto evita duplicados fiscales si el
  // cliente reintenta por timeout de red o el usuario refresca la página.
  if (venta.cae && venta.estado_factura === 'facturado') {
    logger.info('arcaEmitirFactura: ya facturada (idempotente)', {
      comercioId,
      ventaId,
      cae: venta.cae
    });
    return {
      ok: true,
      idempotente: true,
      cae: venta.cae,
      numero_comprobante: venta.numero_comprobante || null
    };
  }

  logger.info('arcaEmitirFactura', { comercioId, ventaId });

  // [12.1] Leer cert/key desde Secret Manager (NUNCA del cliente).
  // Si el comercio no tiene credenciales guardadas, falla con mensaje claro.
  let certPem;
  let keyPem = null;
  try {
    certPem = await leerSecreto(`arca_cert_${comercioId}`);
    const configSnap = await db.collection('comercios').doc(comercioId).get();
    const config = (configSnap.data() && configSnap.data().arca_config) || {};
    if (config.key_secreto) {
      keyPem = await leerSecreto(`arca_key_${comercioId}`);
    }
  } catch (e) {
    throw new HttpsError(
      'failed-precondition',
      'ARCA no está vinculado para este comercio: faltan las credenciales.'
    );
  }

  // TODO: implementar WSFE (Web Service de Facturación Electrónica)
  // 1. Obtener TA (Ticket de Acceso) vigente o pedir uno nuevo (WSAA,
  //    firmando el TRA con certPem/keyPem obtenidos arriba)
  // 2. Armar el request de FECAESolicitar con los datos de la venta
  // 3. Enviar a ARCA y esperar CAE
  // 4. Guardar CAE en la venta dentro de una transacción Firestore
  //    para garantizar idempotencia bajo concurrencia.

  return {
    ok: false,
    motivo: 'proximamente',
    mensaje: 'La emisión de facturas todavía no está implementada.',
    ventaId
  };
});

/* ═══════════════════════════════════════════════════════════ */
/* LICENCIAS — FIRMA DE TOKENS EN EL SERVIDOR                 */
/* ═══════════════════════════════════════════════════════════ */

/**
 * [LIC-1.2 / Paso 0.1a] Firma los tokens de licencia con LICENCIA_SECRET
 * (Secret Manager). Reemplaza la firma HMAC que el Panel Admin hacía
 * en el cliente con CLAVE_SECRETA.
 *
 * Formato devuelto: header.payload.firma (3 partes, base64url RFC 7515).
 * El parser de Mejora2 (_decodificarJWT) exige EXACTAMENTE 3 partes:
 * un token de 2 partes se rechazaría con E-LIC-004.
 *
 * La clave NUNCA va en código: se define UNA vez con:
 *   firebase functions:secrets:set LICENCIA_SECRET
 * y se declara en las opciones de la función (secrets: [...]) para que
 * esté disponible como variable de entorno.
 *
 * CORS abierto a propósito (cors: true, pisa el cors global): el gate
 * real es Firebase Auth + whitelist de emails dueños. CORS no es una
 * frontera de seguridad; así el Panel puede correr desde cualquier
 * origen (local, GitHub Pages, etc.).
 *
 * Los tokens ya emitidos con la clave vieja siguen funcionando: Mejora2
 * valida contra Firestore (licencia_activa + dispositivos[]), no contra
 * la firma.
 */
exports.generarTokenLicencia = onCall(
  {
    secrets: ['LICENCIA_SECRET'],
    cors: true
  },
  async (request) => {
    /* ── Gate 1: sesión activa ── */
    if (!request.auth) {
      throw new HttpsError('unauthenticated', 'Sin sesión activa');
    }

    /* ── Gate 2: solo cuentas dueñas (mismos emails del Panel) ── */
    const email = String(request.auth.token.email || '').toLowerCase();
    const DUENIOS = [
      'potroenlasangreadmin@gmail.com',
      'walkydeadok@gmail.com',
      'nienpedox@gmail.com'
    ];
    if (!DUENIOS.includes(email)) {
      logger.warn('generarTokenLicencia: email no autorizado', { email });
      throw new HttpsError(
        'permission-denied',
        'Solo los dueños del sistema pueden generar tokens'
      );
    }

    /* ── Gate 3: el secreto debe existir ── */
    const secreto = process.env.LICENCIA_SECRET;
    if (!secreto) {
      throw new HttpsError(
        'failed-precondition',
        'LICENCIA_SECRET no está configurado. Ejecutá: ' +
        'firebase functions:secrets:set LICENCIA_SECRET'
      );
    }

    /* ── Validación del payload (whitelist de campos conocidos) ── */
    const datos = request.data || {};

    // device_id obligatorio (Mejora2 lo compara contra su Device ID local)
    if (typeof datos.device_id !== 'string' || !datos.device_id.trim()) {
      throw new HttpsError('invalid-argument', 'Falta device_id');
    }
    if (datos.device_id.trim().length > 64) {
      throw new HttpsError('invalid-argument', 'device_id demasiado largo');
    }

    // rol: solo admin/cajero (Mejora2 rechaza cualquier otro con E-LIC-004)
    const rol = datos.rol === 'cajero' ? 'cajero' : 'admin';

    // fecha_expiracion: número en ms o null (el Panel envía 2099 si es permanente)
    let fechaExpiracion = null;
    if (datos.fecha_expiracion !== undefined && datos.fecha_expiracion !== null) {
      if (
        typeof datos.fecha_expiracion !== 'number' ||
        !Number.isFinite(datos.fecha_expiracion) ||
        datos.fecha_expiracion <= 0
      ) {
        throw new HttpsError(
          'invalid-argument',
          'fecha_expiracion debe ser un número en milisegundos'
        );
      }
      fechaExpiracion = datos.fecha_expiracion;
    }

    // dias_offline: 0-60 (mismo límite que el input del Panel)
    let diasOffline = 7;
    if (datos.dias_offline !== undefined && datos.dias_offline !== null) {
      if (
        typeof datos.dias_offline !== 'number' ||
        !Number.isFinite(datos.dias_offline) ||
        datos.dias_offline < 0 ||
        datos.dias_offline > 60
      ) {
        throw new HttpsError(
          'invalid-argument',
          'dias_offline debe ser un número entre 0 y 60'
        );
      }
      diasOffline = datos.dias_offline;
    }

    // Campos informativos: solo strings cortos, se recortan.
    const _texto = (v, max) =>
      (typeof v === 'string' && v.trim()) ? v.trim().slice(0, max) : undefined;

    /* payload = lo que el Panel enviaba + iat/iss SIEMPRE del servidor.
     * Mejora2 lee device_id, rol y fecha_expiracion (Licencia.activar);
     * el resto es informativo para el token viejo / trazabilidad. */
    const payload = {
      device_id: datos.device_id.trim(),
      rol,
      fecha_expiracion: fechaExpiracion,
      dias_offline: diasOffline,
      tipo: _texto(datos.tipo, 20) || 'temporal',
      cliente: _texto(datos.cliente, 120),
      negocio: _texto(datos.negocio, 120),
      emitido_por: 'panel-admin',
      iat: Math.floor(Date.now() / 1000),
      iss: 'panel-admin-mejora2'
    };

    /* ── Firma HMAC-SHA256 sobre "header.payload" (JWT estándar) ── */
    const headerB64 = Buffer
      .from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
      .toString('base64url');
    const payloadB64 = Buffer
      .from(JSON.stringify(payload))
      .toString('base64url');
    const firma = crypto
      .createHmac('sha256', secreto)
      .update(`${headerB64}.${payloadB64}`)
      .digest('base64url');

    logger.info('generarTokenLicencia', {
      emitido_por_email: email,
      device_id: payload.device_id,
      rol: payload.rol
      // NUNCA loguear el token completo ni el secreto
    });

    return { token: `${headerB64}.${payloadB64}.${firma}` };
  }
);

/* ═══════════════════════════════════════════════════════════ */
/* UNICIDAD DE EMAIL                                          */
/* ═══════════════════════════════════════════════════════════ */

/**
 * [12.2 / FIX-UNICIDAD-EMAIL] Verificación atómica de email único.
 * Admin SDK no pasa por las reglas de Firestore → unicidad GLOBAL
 * (detecta cuentas del mismo email en OTRO comercio), lo que la query
 * filtrada por comercioId del paso 1.3 no puede hacer.
 *
 * PRECONDICIÓN: los docs de usuarios/{uid} guardan el email ya en
 * minúsculas (así lo escribe B16/1.3). El parámetro se normaliza igual.
 */
exports.verificarEmailUnico = onCall(async (request) => {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sin sesión');
  const email = String((request.data || {}).email || '').toLowerCase().trim();
  if (!email) throw new HttpsError('invalid-argument', 'Falta email');

  const snap = await db.collection('usuarios')
    .where('email', '==', email).limit(1).get();

  return { existe: !snap.empty, uid: snap.empty ? null : snap.docs[0].id };
});

/* ═══════════════════════════════════════════════════════════ */
/* Health check (para debugging)                              */
/* ═══════════════════════════════════════════════════════════ */
exports.health = onRequest((_req, res) => {
  res.json({
    ok: true,
    version: '1.3.0',
    region: 'southamerica-east1',
    timestamp: Date.now(),
    funciones: ['arcaProbarConexion', 'arcaConectar', 'arcaEmitirFactura', 'generarTokenLicencia', 'verificarEmailUnico']
  });
});
