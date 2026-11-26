// =====================================================================
//  Informe programado de estado de camiones · Bitácora de Camiones
//  Transportes La Cabaña
//
//  Cloud Function (Gen 2) que envía por correo el detalle de los camiones
//  con orden de trabajo activa.
//    - Lunes 10:00 (hora de Chile): siempre.
//    - Martes a sábado 10:00: solo si el día anterior hubo movimiento
//      (una orden creada/editada/cerrada, una observación, una bitácora
//      o un checklist con falla).
//  Los destinatarios y el activado/desactivado se configuran en la app
//  (Configuración → Informe por correo), guardados en config/email.
//  Asunto fijo: "Informe estado de Camiones".
// =====================================================================

const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onRequest } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const logger = require("firebase-functions/logger");
const admin = require("firebase-admin");
const nodemailer = require("nodemailer");

admin.initializeApp();
const db = admin.firestore();

const TZ = "America/Santiago";
const ASUNTO = "Informe estado de Camiones";
const LOGO_URL = "https://controlgestionlc.github.io/flotaapp/firma-logo.png";
const FIRMA_HTML =
  '<table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;margin-top:2px">' +
    "<tr>" +
      '<td style="vertical-align:middle;padding-right:16px;border-right:3px solid #7cb342">' +
        '<img src="' + LOGO_URL + '" alt="La Cabaña Forestal" width="118" style="display:block;width:118px;height:auto;border:0">' +
      "</td>" +
      '<td style="vertical-align:middle;padding-left:16px;font-family:Arial,Helvetica,sans-serif">' +
        '<div style="font-size:15px;font-weight:700;color:#2b2b2b;letter-spacing:.5px">RODRIGO BRIONES FRIZ</div>' +
        '<div style="font-size:11px;color:#5a9e3a;letter-spacing:.5px;margin:1px 0 7px">ADMINISTRACIÓN Y CONTROL DE GESTIÓN</div>' +
        '<div style="font-size:12px;color:#555;line-height:1.55">+56 9 6248 2861 / 45-265 6414<br>rbriones@forestallacabana.cl<br>Pedro de Oña 299, Angol</div>' +
      "</td>" +
    "</tr>" +
  "</table>";

// Credenciales SMTP (se definen con: firebase functions:secrets:set NOMBRE)
const SMTP_HOST = defineSecret("SMTP_HOST");
const SMTP_PORT = defineSecret("SMTP_PORT");
const SMTP_USER = defineSecret("SMTP_USER");
const SMTP_PASS = defineSecret("SMTP_PASS");
const SMTP_FROM = defineSecret("SMTP_FROM"); // opcional; por defecto usa SMTP_USER
const TEST_TOKEN = defineSecret("TEST_TOKEN"); // opcional; habilita el envío de prueba

const SECRETS = [SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM, TEST_TOKEN];

// ---------- etiquetas (mismas de la app) ----------
const EST = { pendiente: "Pendiente", agendado: "Agendado", en_taller: "En taller", completado: "Completado" };
const MOV = { repuesto: "Repuesto", manoobra: "Mano de obra", servicio: "Servicio", otro: "Otro" };
const SIS = {
  motor: "Motor", transmision: "Transmisión", frenos: "Frenos", neumaticos: "Neumáticos",
  suspension: "Suspensión", direccion: "Dirección", electrico: "Eléctrico", hidraulico: "Hidráulico",
  refrigeracion: "Refrigeración", estructura: "Estructura / carro", otros: "Otros"
};
const ESTADOS_ACTIVOS = ["pendiente", "agendado", "en_taller"];

// ---------- helpers ----------
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
function clp(n) {
  const v = Math.round(Number(n) || 0);
  return "$" + v.toLocaleString("es-CL");
}
function tzParts(d) {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false
  });
  const p = {};
  f.formatToParts(d).forEach(x => { if (x.type !== "literal") p[x.type] = x.value; });
  if (p.hour === "24") p.hour = "00";
  return p;
}
function tzOffsetMs(d) {
  const p = tzParts(d);
  const asIfUTC = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return asIfUTC - d.getTime();
}
function santiagoTodayStart(instant) {
  const off = tzOffsetMs(instant);
  const p = tzParts(instant);
  return Date.UTC(+p.year, +p.month - 1, +p.day, 0, 0, 0) - off;
}
function weekdayShort(d) {
  return new Intl.DateTimeFormat("en-US", { timeZone: TZ, weekday: "short" }).format(d);
}
function fmtFecha(ts) {
  if (!ts) return "";
  return new Intl.DateTimeFormat("es-CL", { timeZone: TZ, day: "2-digit", month: "short", year: "numeric" }).format(new Date(ts));
}
function fmtFechaHora(ts) {
  if (!ts) return "";
  return new Intl.DateTimeFormat("es-CL", { timeZone: TZ, day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ts));
}

function orderTotal(o) {
  const mov = (o.movimientos || []).reduce((s, m) => s + (Number(m.total) || 0), 0);
  const reps = (o.repuestos || []).reduce((s, r) => s + (Number(r.costo) || 0), 0);
  return mov + reps + (Number(o.manoObra) || 0) + (Number(o.otrosGastos) || 0);
}

// ---------- detección de actividad del día anterior ----------
async function huboActividad(startYesterday, startToday) {
  const dentro = ts => ts != null && ts >= startYesterday && ts < startToday;
  // 1) Órdenes con cualquier cambio (updatedAt estampado en cada guardado).
  try {
    const q = await db.collection("orders")
      .where("updatedAt", ">=", startYesterday).where("updatedAt", "<", startToday).limit(1).get();
    if (!q.empty) return true;
  } catch (e) { logger.warn("Consulta orders.updatedAt falló, uso respaldo", e); }
  // Respaldo: recorre órdenes y revisa createdAt/completedAt/novedades.
  try {
    const all = await db.collection("orders").get();
    for (const doc of all.docs) {
      const o = doc.data();
      if (dentro(o.createdAt) || dentro(o.completedAt) || dentro(o.updatedAt)) return true;
      if ((o.novedades || []).some(n => dentro(n.ts))) return true;
    }
  } catch (e) { logger.warn("Respaldo orders falló", e); }
  // 2) Bitácora (novedades reportadas por choferes/supervisor).
  try {
    const q = await db.collection("bitacora")
      .where("ts", ">=", startYesterday).where("ts", "<", startToday).limit(1).get();
    if (!q.empty) return true;
  } catch (e) { logger.warn("Consulta bitacora.ts falló", e); }
  // 3) Checklists con alguna falla.
  try {
    const q = await db.collection("checklists")
      .where("ts", ">=", startYesterday).where("ts", "<", startToday).get();
    for (const doc of q.docs) {
      const c = doc.data();
      const items = c.items || {};
      if ((c.fails && c.fails.length) || Object.keys(items).some(k => items[k] === "falla")) return true;
    }
  } catch (e) { logger.warn("Consulta checklists.ts falló", e); }
  return false;
}

// ---------- armado del informe (función pura, testeable) ----------
function renderInforme(empresa, trucks, ordersIn) {
  const nombreEmpresa = (empresa && empresa.nombre) || "Transportes La Cabaña";
  const orders = (ordersIn || []).slice().sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));

  const hoyTxt = fmtFecha(Date.now());
  let totalGeneral = 0;

  const bloques = orders.map(o => {
    const t = trucks[o.truckId] || {};
    const camion = [t.num, t.patente].filter(Boolean).join(" · ") || "Camión";
    const marca = [t.marca, t.modelo, t.anio].filter(Boolean).join(" ");
    const sistemas = (o.sistemas && o.sistemas.length ? o.sistemas : (o.sistema ? [o.sistema] : [])).map(s => SIS[s] || s).join(", ");
    const total = orderTotal(o);
    totalGeneral += total;

    // Movimientos (documentos y montos)
    const movs = (o.movimientos || []);
    let movHtml = "";
    if (movs.length) {
      const filas = movs.map(m => {
        const sis = m.sistema ? (SIS[m.sistema] || m.sistema) : "";
        return "<tr>" +
          '<td style="padding:6px 8px;border-bottom:1px solid #eee">' + esc(MOV[m.tipo] || m.tipo || "") + "</td>" +
          '<td style="padding:6px 8px;border-bottom:1px solid #eee">' + esc(m.docto || "-") + "</td>" +
          '<td style="padding:6px 8px;border-bottom:1px solid #eee">' + esc(m.proveedor || "-") + "</td>" +
          '<td style="padding:6px 8px;border-bottom:1px solid #eee">' + esc(m.descripcion || m.detalle || "-") + (sis ? ' <span style="color:#8a5a12">(' + esc(sis) + ")</span>" : "") + "</td>" +
          '<td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap">' + esc(clp(m.total)) + "</td>" +
          "</tr>";
      }).join("");
      movHtml =
        '<table style="width:100%;border-collapse:collapse;font-size:13px;margin:8px 0">' +
          '<thead><tr style="background:#f3f1ec;color:#5c6670;text-align:left">' +
            '<th style="padding:6px 8px">Tipo</th><th style="padding:6px 8px">Documento</th>' +
            '<th style="padding:6px 8px">Proveedor</th><th style="padding:6px 8px">Detalle</th>' +
            '<th style="padding:6px 8px;text-align:right">Monto</th>' +
          "</tr></thead><tbody>" + filas + "</tbody></table>";
    } else {
      movHtml = '<p style="font-size:13px;color:#8a909a;margin:8px 0">Sin documentos / gastos registrados.</p>';
    }

    // Otros costos
    const extras = [];
    if (Number(o.manoObra) > 0) extras.push("Mano de obra: " + clp(o.manoObra));
    if (Number(o.otrosGastos) > 0) extras.push("Otros gastos: " + clp(o.otrosGastos));
    (o.repuestos || []).forEach(r => { if (Number(r.costo) > 0) extras.push(esc(r.desc || "Repuesto") + ": " + clp(r.costo)); });
    const extrasHtml = extras.length ? '<p style="font-size:13px;color:#444;margin:4px 0">' + extras.join(" · ") + "</p>" : "";

    // Observaciones del supervisor (novedades)
    const novs = (o.novedades || []).slice().sort((a, b) => (b.ts || 0) - (a.ts || 0));
    let novHtml = "";
    if (novs.length) {
      novHtml = '<div style="margin-top:8px"><div style="font-size:12px;color:#5c6670;font-weight:600;margin-bottom:4px">Observaciones del supervisor</div>' +
        novs.map(n => '<div style="font-size:13px;color:#333;margin:2px 0;padding-left:10px;border-left:3px solid #E3700B">' +
          esc(n.texto || "") + ' <span style="color:#8a909a">(' + esc(n.por || "") + " · " + esc(fmtFechaHora(n.ts)) + ")</span></div>").join("") + "</div>";
    }

    const datos = [];
    if (o.estado) datos.push("Estado: <b>" + esc(EST[o.estado] || o.estado) + "</b>");
    if (o.taller) datos.push("Taller: " + esc(o.taller));
    if (o.tipoMant) datos.push("Tipo: " + esc(o.tipoMant === "preventiva" ? "Preventiva" : "Correctiva"));
    if (sistemas) datos.push("Sistemas: " + esc(sistemas));
    if (o.odometro) datos.push("Odómetro: " + Number(o.odometro).toLocaleString("es-CL") + " km");
    if (o.fechaAgendada) datos.push("Agendada: " + esc(fmtFecha(o.fechaAgendada)));
    if (o.fechaEntradaTaller) datos.push("Entrada taller: " + esc(fmtFecha(o.fechaEntradaTaller)));

    return (
      '<div style="border:1px solid #e2dfd6;border-radius:10px;padding:14px 16px;margin:0 0 16px;background:#fff">' +
        '<div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;align-items:baseline">' +
          '<div style="font-size:16px;font-weight:700;color:#232a2f">' + esc(camion) +
            (o.otNumero ? ' <span style="font-weight:500;color:#8a909a;font-size:13px">' + esc(o.otNumero) + "</span>" : "") + "</div>" +
          '<div style="font-size:15px;font-weight:700;color:#232a2f">' + esc(clp(total)) + "</div>" +
        "</div>" +
        (marca ? '<div style="font-size:12px;color:#8a909a;margin-top:2px">' + esc(marca) + "</div>" : "") +
        '<div style="font-size:14px;color:#232a2f;font-weight:600;margin:8px 0 2px">' + esc(o.titulo || "Orden de trabajo") + "</div>" +
        (o.detalle ? '<div style="font-size:13px;color:#555;margin-bottom:4px">' + esc(o.detalle) + "</div>" : "") +
        '<div style="font-size:13px;color:#444;margin:6px 0">' + datos.join(" &nbsp;·&nbsp; ") + "</div>" +
        movHtml + extrasHtml + novHtml +
      "</div>"
    );
  });

  const cuerpoOrdenes = orders.length
    ? bloques.join("")
    : '<p style="font-size:14px;color:#444">No hay camiones con orden de trabajo activa en este momento.</p>';

  const resumen = orders.length
    ? '<p style="font-size:14px;color:#232a2f;margin:4px 0 16px"><b>' + orders.length + '</b> ' +
        (orders.length === 1 ? "camión" : "camiones") + " con orden activa &nbsp;·&nbsp; Total acumulado en taller: <b>" + esc(clp(totalGeneral)) + "</b></p>"
    : "";

  const html =
    '<div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;margin:0 auto;color:#232a2f">' +
      '<div style="background:#26333d;color:#fff;padding:18px 20px;border-radius:10px 10px 0 0">' +
        '<div style="font-size:18px;font-weight:700">Informe estado de Camiones</div>' +
        '<div style="font-size:13px;color:#c9d4da;margin-top:2px">' + esc(nombreEmpresa) + " · " + esc(hoyTxt) + "</div>" +
      "</div>" +
      '<div style="padding:18px 20px;background:#f6f5f1;border-radius:0 0 10px 10px">' +
        '<p style="font-size:14px;color:#333;margin:0 0 12px">Estimados,</p>' +
        '<p style="font-size:14px;color:#333;margin:0 0 14px">Junto con saludar, comparto el informe del estado actual de Camiones. A continuación se detallan los equipos que mantienen una orden de trabajo activa, con los datos, documentos asociados y sus montos, además de las observaciones registradas por el Supervisor.</p>' +
        resumen +
        cuerpoOrdenes +
        '<p style="font-size:13px;color:#8a909a;margin:18px 0 0">Este informe se genera de forma automática. Ante cualquier consulta o novedad, quedamos atentos.</p>' +
        '<p style="font-size:13px;color:#555;margin:14px 0 6px">Saludos,</p>' + FIRMA_HTML +
      "</div>" +
    "</div>";

  // Texto plano de respaldo
  const texto = "Informe estado de Camiones - " + nombreEmpresa + " (" + hoyTxt + ")\n\n" +
    (orders.length ? orders.map(o => {
      const t = trucks[o.truckId] || {};
      return "- " + [t.num, t.patente].filter(Boolean).join(" ") + (o.otNumero ? " (" + o.otNumero + ")" : "") +
        ": " + (o.titulo || "") + " | " + (EST[o.estado] || o.estado) + " | Total " + clp(orderTotal(o));
    }).join("\n") : "No hay camiones con orden de trabajo activa.") +
    "\n\nSaludos,\nRodrigo Briones Friz\nAdministración y Control de Gestión\nTransportes La Cabaña";

  return { html, texto, count: orders.length };
}

// ---------- armado del informe (lee Firestore y delega en renderInforme) ----------
async function construirInforme() {
  const empresaDoc = await db.collection("config").doc("empresa").get();
  const empresa = empresaDoc.exists ? empresaDoc.data() : {};

  const trucksSnap = await db.collection("trucks").get();
  const trucks = {};
  trucksSnap.forEach(d => { trucks[d.id] = Object.assign({ id: d.id }, d.data()); });

  let ordersSnap;
  try {
    ordersSnap = await db.collection("orders").where("estado", "in", ESTADOS_ACTIVOS).get();
  } catch (e) {
    ordersSnap = await db.collection("orders").get();
  }
  const orders = [];
  ordersSnap.forEach(d => {
    const o = Object.assign({ id: d.id }, d.data());
    if (ESTADOS_ACTIVOS.includes(o.estado)) orders.push(o);
  });

  return renderInforme(empresa, trucks, orders);
}

module.exports._renderInforme = renderInforme; // para pruebas

// ---------- envío ----------
async function enviarInforme() {
  const cfgDoc = await db.collection("config").doc("email").get();
  const cfg = cfgDoc.exists ? cfgDoc.data() : {};
  const destinatarios = (cfg.destinatarios || []).filter(Boolean);
  if (cfg.activo === false) { logger.info("Informe desactivado en configuración; no se envía."); return { sent: false, reason: "desactivado" }; }
  if (!destinatarios.length) { logger.info("Sin destinatarios configurados; no se envía."); return { sent: false, reason: "sin-destinatarios" }; }

  const { html, texto, count } = await construirInforme();

  const transporter = nodemailer.createTransport({
    host: SMTP_HOST.value(),
    port: Number(SMTP_PORT.value()) || 587,
    secure: Number(SMTP_PORT.value()) === 465,
    auth: { user: SMTP_USER.value(), pass: SMTP_PASS.value() }
  });
  const from = SMTP_FROM.value() || SMTP_USER.value();

  await transporter.sendMail({
    from: '"Bitácora de Camiones" <' + from + ">",
    to: destinatarios.join(", "),
    subject: ASUNTO,
    text: texto,
    html: html
  });
  logger.info("Informe enviado", { destinatarios: destinatarios.length, ordenesActivas: count });
  return { sent: true, count };
}

// =====================================================================
//  Disparador programado: Lun-Sab 10:00 (Chile)
// =====================================================================
exports.informeCamiones = onSchedule(
  { schedule: "0 10 * * 1-6", timeZone: TZ, secrets: SECRETS },
  async (event) => {
    const now = event && event.scheduleTime ? new Date(event.scheduleTime) : new Date();
    const dow = weekdayShort(now); // Mon, Tue, ...
    const startToday = santiagoTodayStart(now);
    const startYesterday = startToday - 24 * 3600 * 1000;

    if (dow !== "Mon") {
      const activo = await huboActividad(startYesterday, startToday);
      if (!activo) { logger.info("Sin actividad el día anterior; no se envía (" + dow + ")."); return; }
    }
    await enviarInforme();
  }
);

// =====================================================================
//  Envío de prueba manual (opcional):
//  GET https://<region>-<proyecto>.cloudfunctions.net/informeCamionesTest?token=XXXX
//  Requiere definir el secreto TEST_TOKEN.
// =====================================================================
exports.informeCamionesTest = onRequest({ secrets: SECRETS }, async (req, res) => {
  let tok = "";
  try { tok = TEST_TOKEN.value(); } catch (e) { tok = ""; }
  if (!tok) { res.status(403).send("Prueba no habilitada (define el secreto TEST_TOKEN)."); return; }
  if ((req.query.token || "") !== tok) { res.status(403).send("Token inválido."); return; }
  try {
    const r = await enviarInforme();
    res.status(200).json(Object.assign({ ok: true }, r));
  } catch (e) {
    logger.error("Error en envío de prueba", e);
    res.status(500).json({ ok: false, error: String(e && e.message || e) });
  }
});
